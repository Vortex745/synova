import { useMemo, useState } from 'react'
import { Paperclip, X } from 'lucide-react'
import { AnimatePresence } from 'motion/react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { ContextMeter } from '@/components/agents/context-meter'
import {
  AttachmentImageViewerContent,
  AttachmentPreviewModal,
  IMAGE_VIEWER_LABELS,
  StagingImageCard,
  StagingPasteCard,
  StagingTextFileCard,
  toStagedLightboxImages,
  type AttachmentPreviewTarget,
} from '@/components/chat/attachment-cards'
import { Composer } from '@/components/chat/composer'
import { StagingPdfCard } from '@/components/chat/pdf-upload-card'
import { SandboxModeControl } from '@/components/chat/sandbox-mode-control'
import { useStreamActivity } from '@/components/chat/stream-text'
import { Button } from '@/components/motion/button/base'
import { ImageViewer } from '@/components/motion/morphing-lightbox'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import {
  classifyClientFile,
  composeTextWithPastes,
  selectSessionAttachmentError,
  selectSessionHasRichAttachments,
  selectSessionRichAttachments,
  useAttachmentStore,
} from '@/stores/attachment-store'
import { useChatStore, selectStreamingActive, type ChatSendRichPayload } from '@/stores/chat-store'
import {
  selectSessionHasUploading,
  selectSessionUploads,
  selectSessionValidationError,
  useKnowledgeUploadStore,
} from '@/stores/knowledge-upload-store'
import { useSkillsStore } from '@/stores/skills-store'
import type { ChatPdfAttachment, ThinkingTier } from '../../../../shared/protocol.ts'

const CONTEXT_LABELS = {
  trigger: '上下文窗口：已用{percent}%，{used} / {limit} tokens',
  collapse: '收起上下文明细',
  tokens: '/ {limit} tokens',
  free: '剩余',
  warning: '接近上限，可压缩释放空间。',
  danger: '即将占满，较早消息可能被丢弃。',
  compact: '压缩',
  compacting: '压缩中',
  warningReached: '上下文已用{percent}%',
}

function cleanIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function toSingleFileList(file: File): FileList {
  const dt = new DataTransfer()
  dt.items.add(file)
  return dt.files
}

// 附件与导入校验错误条（按会话隔离，同时覆盖 PDF 与富附件错误）
function UploadErrorStrip({ sessionId }: { sessionId: string | null }) {
  const knowledgeError = useKnowledgeUploadStore((s) => selectSessionValidationError(s, sessionId))
  const clearKnowledgeError = useKnowledgeUploadStore((s) => s.clearValidationError)
  const attachmentError = useAttachmentStore((s) => selectSessionAttachmentError(s, sessionId))
  const clearAttachmentError = useAttachmentStore((s) => s.clearError)
  const error = knowledgeError ?? attachmentError
  const [lastError, setLastError] = useState<string | null>(null)
  if (error && error !== lastError) setLastError(error)
  const shown = error ?? lastError

  const dismiss = () => {
    clearKnowledgeError(sessionId)
    clearAttachmentError(sessionId)
  }

  return (
    <AgentDisclosure open={Boolean(error)}>
      {shown ? (
        <div
          role={error ? 'alert' : undefined}
          data-test={error ? 'knowledge-upload-error' : undefined}
          className="mx-1.5 mt-0.5 flex items-center gap-2 rounded-2xl bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
          <TruncatedText className="min-w-0 flex-1 text-xs" tooltipText={shown}>
            {shown}
          </TruncatedText>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 text-destructive hover:bg-destructive/15"
            aria-label="关闭导入错误提示"
            onClick={dismiss}
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}
    </AgentDisclosure>
  )
}

// 输入区把草稿交给上层；PDF、图片、文本文件与大段粘贴卡片位于输入框正上方（按会话隔离），发出消息时随消息落入正文。
// hero=空会话首屏：去掉页边距与上下文圆环，直接坐进居中英雄区；档位与上传按钮沿用非首屏规则。
export function ChatInput({
  onSend,
  hero = false,
}: {
  onSend: (text: string, skillIds?: string[], attachments?: ChatPdfAttachment[], rich?: ChatSendRichPayload) => void
  hero?: boolean
}) {
  const [previewTarget, setPreviewTarget] = useState<AttachmentPreviewTarget | null>(null)
  const currentSessionId = useChatStore((s) => s.currentSessionId)
  const awaitingReply = useChatStore((s) => s.awaitingReply)
  const streamingActive = useChatStore(selectStreamingActive)
  const streamActive = useStreamActivity()
  const generating = awaitingReply || streamingActive || streamActive
  const thinkingTier = useChatStore((s) => s.thinkingTier)
  const availableTiers = useChatStore((s) => s.availableTiers)
  const changeThinkingTier = useChatStore((s) => s.changeThinkingTier)
  const sendShortcut = useChatStore((s) => s.sendShortcut)
  const inputCapabilities = useChatStore((s) => s.inputCapabilities)
  const context = useChatStore((s) => s.context)
  const requestCompression = useChatStore((s) => s.requestCompression)
  const stagedUploads = useKnowledgeUploadStore((s) => selectSessionUploads(s, currentSessionId))
  const hasUploadingPdf = useKnowledgeUploadStore((s) => selectSessionHasUploading(s, currentSessionId))
  const registerPickedPdf = useKnowledgeUploadStore((s) => s.registerPickedPdf)
  const dropFiles = useKnowledgeUploadStore((s) => s.dropFiles)
  const removeItem = useKnowledgeUploadStore((s) => s.removeItem)
  const retryItem = useKnowledgeUploadStore((s) => s.retryItem)
  const takeReadyAttachments = useKnowledgeUploadStore((s) => s.takeReadyAttachments)
  const clearKnowledgeError = useKnowledgeUploadStore((s) => s.clearValidationError)

  const richAttachments = useAttachmentStore((s) => selectSessionRichAttachments(s, currentSessionId))
  const hasRichAttachments = useAttachmentStore((s) => selectSessionHasRichAttachments(s, currentSessionId))
  const addImagePreview = useAttachmentStore((s) => s.addImagePreview)
  const addTextFile = useAttachmentStore((s) => s.addTextFile)
  const addLargePaste = useAttachmentStore((s) => s.addLargePaste)
  const stageDroppedImage = useAttachmentStore((s) => s.stageDroppedImage)
  const stagePastedImage = useAttachmentStore((s) => s.stagePastedImage)
  const stageDroppedTextFile = useAttachmentStore((s) => s.stageDroppedTextFile)
  const removeImage = useAttachmentStore((s) => s.removeImage)
  const removeTextFile = useAttachmentStore((s) => s.removeTextFile)
  const removePaste = useAttachmentStore((s) => s.removePaste)
  const setAttachmentError = useAttachmentStore((s) => s.setError)
  const consumeForSend = useAttachmentStore((s) => s.consumeForSend)

  const skills = useSkillsStore((s) => s.skills)
  const loadSkillDetail = useSkillsStore((s) => s.loadDetailCached)
  const draftInjection = useChatStore((s) => s.draftInjection)
  const consumeDraftInjection = useChatStore((s) => s.consumeDraftInjection)

  const supportsImage = inputCapabilities.modalities.includes('image')
  const uploadLabel = supportsImage ? '添加附件（图片、PDF、文本）' : '添加附件（PDF、文本）'

  const handlePickAttachments = () => {
    clearKnowledgeError(currentSessionId)
    void window.api
      .pickChatAttachments(currentSessionId ?? undefined)
      .then((result) => {
        for (const item of result.items) {
          if (item.kind === 'pdf') {
            registerPickedPdf(currentSessionId, item.jobId, item.fileName)
          } else if (item.kind === 'image') {
            addImagePreview(currentSessionId, item.image)
          } else if (item.kind === 'text-file') {
            addTextFile(currentSessionId, item.file, inputCapabilities.maxTextFilesPerMessage)
          }
        }
        if (result.errors && result.errors.length > 0) {
          setAttachmentError(currentSessionId, result.errors.join('；'))
        }
      })
      .catch((err: unknown) => {
        setAttachmentError(currentSessionId, cleanIpcError(err) || '选择附件失败')
      })
  }

  const handleDropFiles = (files: FileList) => {
    const fileArray = Array.from(files)
    if (fileArray.length === 0) return

    clearKnowledgeError(currentSessionId)
    const pdfFiles: File[] = []
    let hasUnsupported = false

    for (const file of fileArray) {
      const kind = classifyClientFile(file)
      if (kind === 'pdf') {
        pdfFiles.push(file)
      } else if (kind === 'image') {
        void stageDroppedImage(currentSessionId, file, inputCapabilities)
      } else if (kind === 'text-file') {
        void stageDroppedTextFile(currentSessionId, file, inputCapabilities)
      } else {
        hasUnsupported = true
      }
    }

    if (pdfFiles.length > 0) {
      if (pdfFiles.length === fileArray.length && pdfFiles.length === 1) {
        dropFiles(currentSessionId, files)
      } else {
        for (const pdf of pdfFiles) {
          dropFiles(currentSessionId, toSingleFileList(pdf))
        }
      }
    }

    if (hasUnsupported) {
      setAttachmentError(currentSessionId, `不支持的文件格式，支持 PDF、文本/代码文件${supportsImage ? '及图片' : ''}`)
    }
  }

  const handlePasteImages = (files: File[]) => {
    clearKnowledgeError(currentSessionId)
    for (const file of files) {
      void stagePastedImage(currentSessionId, file, inputCapabilities)
    }
  }

  const handleLargePaste = (pastedText: string) => {
    clearKnowledgeError(currentSessionId)
    addLargePaste(currentSessionId, pastedText)
  }

  const handleSubmit = (draftText: string, skillIds?: string[]) => {
    if (hasUploadingPdf) return
    const readyPdfs = takeReadyAttachments(currentSessionId)
    const consumed = consumeForSend(currentSessionId)
    const finalText = composeTextWithPastes(draftText, consumed.pastes)
    if (!finalText && consumed.imageIds.length === 0 && consumed.textFiles.length === 0 && readyPdfs.length === 0) {
      return
    }
    const rich: ChatSendRichPayload | undefined =
      consumed.imageIds.length > 0 || consumed.textFiles.length > 0
        ? {
            imageIds: consumed.imageIds,
            images: consumed.images,
            textFiles: consumed.textFiles,
          }
        : undefined
    onSend(finalText, skillIds, readyPdfs.length > 0 ? readyPdfs : undefined, rich)
  }

  const tiers = availableTiers.length > 1 ? availableTiers.map((tier) => ({ value: tier, label: tier })) : []
  const contextMeter =
    !hero && context.window > 0 ? (
      <ContextMeter
        segments={[{ key: 'messages', label: '对话', tokens: context.tokens }]}
        limit={context.window}
        onCompact={context.acpEnabled && !generating ? requestCompression : undefined}
        labels={CONTEXT_LABELS}
        data-test="context-meter"
      />
    ) : undefined

  const uploadButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-8 text-muted-foreground hover:text-foreground"
          aria-label={uploadLabel}
          data-test="chat-upload-pdf"
          onClick={handlePickAttachments}
        >
          <Paperclip className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{uploadLabel}</TooltipContent>
    </Tooltip>
  )

  const leadingAction = (
    <>
      {uploadButton}
      <SandboxModeControl />
    </>
  )

  const hasTrayItems = stagedUploads.length > 0 || hasRichAttachments
  const hasSendableAttachments = hasRichAttachments || stagedUploads.some((item) => item.status === 'done')
  const stagingLightboxImages = useMemo(() => toStagedLightboxImages(richAttachments.images), [richAttachments.images])

  return (
    <div className={hero ? '' : 'px-4 pt-2 pb-4'} data-test="chat-input-form">
      <div className={hero ? 'w-full' : 'mx-auto w-full max-w-3xl'} data-test="chat-input">
        <ImageViewer images={stagingLightboxImages} labels={IMAGE_VIEWER_LABELS}>
          {!hero && hasTrayItems && (
            <div className="mb-2 flex flex-wrap gap-2" data-test="pdf-upload-tray">
              <AnimatePresence initial={false}>
                {stagedUploads.map((item) => (
                  <StagingPdfCard
                    key={item.jobId}
                    item={item}
                    onRemove={(jobId) => removeItem(currentSessionId, jobId)}
                    onRetry={(jobId) => retryItem(currentSessionId, jobId)}
                  />
                ))}
                {richAttachments.images.map((item) => (
                  <StagingImageCard key={item.id} item={item} onRemove={(id) => removeImage(currentSessionId, id)} />
                ))}
                {richAttachments.textFiles.map((item) => (
                  <StagingTextFileCard
                    key={item.id}
                    item={item}
                    onRemove={(id) => removeTextFile(currentSessionId, id)}
                    onPreview={setPreviewTarget}
                  />
                ))}
                {richAttachments.pastes.map((item) => (
                  <StagingPasteCard
                    key={item.id}
                    item={item}
                    onRemove={(id) => removePaste(currentSessionId, id)}
                    onPreview={setPreviewTarget}
                  />
                ))}
              </AnimatePresence>
            </div>
          )}
          <AttachmentImageViewerContent />
        </ImageViewer>
        <Composer
          onSubmit={handleSubmit}
          hasAttachments={hasSendableAttachments}
          onPasteImages={handlePasteImages}
          onLargePaste={handleLargePaste}
          generating={generating}
          sendBlocked={hasUploadingPdf}
          sendBlockedLabel="等待 PDF 解析完成"
          onStop={() => void window.api.stopChat()}
          tiers={tiers}
          tier={thinkingTier}
          onTierChange={(value) => changeThinkingTier(value as ThinkingTier)}
          leadingAction={leadingAction}
          topSlot={<UploadErrorStrip sessionId={currentSessionId} />}
          onDropFiles={handleDropFiles}
          contextMeter={contextMeter}
          skills={skills}
          loadSkillDetail={loadSkillDetail}
          draftInjection={draftInjection}
          onDraftConsumed={consumeDraftInjection}
          sendShortcut={sendShortcut}
          minRows={1}
          maxRows={7}
          id="chat-textarea"
          ariaLabel="消息"
        />
      </div>
      <AttachmentPreviewModal preview={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  )
}
