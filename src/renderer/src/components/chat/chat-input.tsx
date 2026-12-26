import { useState } from 'react'
import { Paperclip, X } from 'lucide-react'
import { AnimatePresence } from 'motion/react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { ContextMeter } from '@/components/agents/context-meter'
import { Composer } from '@/components/chat/composer'
import { StagingPdfCard } from '@/components/chat/pdf-upload-card'
import { useStreamActivity } from '@/components/chat/stream-text'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { useChatStore, selectStreamingActive } from '@/stores/chat-store'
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

// 非 PDF 拖入等输入级校验错误条（按会话隔离）
function UploadErrorStrip({ sessionId }: { sessionId: string | null }) {
  const error = useKnowledgeUploadStore((s) => selectSessionValidationError(s, sessionId))
  const clearError = useKnowledgeUploadStore((s) => s.clearValidationError)
  const [lastError, setLastError] = useState<string | null>(null)
  if (error && error !== lastError) setLastError(error)
  const shown = error ?? lastError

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
            onClick={() => clearError(sessionId)}
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}
    </AgentDisclosure>
  )
}

// 输入区把草稿交给上层；PDF 暂存卡片位于输入框正上方（按会话隔离），发出消息时随消息落入正文。
// hero=空会话首屏：去掉页边距与上下文圆环，直接坐进居中英雄区；档位与上传按钮沿用非首屏规则。
export function ChatInput({
  onSend,
  hero = false,
}: {
  onSend: (text: string, skillIds?: string[], attachments?: ChatPdfAttachment[]) => void
  hero?: boolean
}) {
  const currentSessionId = useChatStore((s) => s.currentSessionId)
  const awaitingReply = useChatStore((s) => s.awaitingReply)
  const streamingActive = useChatStore(selectStreamingActive)
  const streamActive = useStreamActivity()
  const loading = awaitingReply || streamingActive || streamActive
  const thinkingTier = useChatStore((s) => s.thinkingTier)
  const availableTiers = useChatStore((s) => s.availableTiers)
  const changeThinkingTier = useChatStore((s) => s.changeThinkingTier)
  const sendShortcut = useChatStore((s) => s.sendShortcut)
  const context = useChatStore((s) => s.context)
  const requestCompression = useChatStore((s) => s.requestCompression)
  const stagedUploads = useKnowledgeUploadStore((s) => selectSessionUploads(s, currentSessionId))
  const hasUploadingPdf = useKnowledgeUploadStore((s) => selectSessionHasUploading(s, currentSessionId))
  const pickPdf = useKnowledgeUploadStore((s) => s.pickPdf)
  const dropFiles = useKnowledgeUploadStore((s) => s.dropFiles)
  const removeItem = useKnowledgeUploadStore((s) => s.removeItem)
  const retryItem = useKnowledgeUploadStore((s) => s.retryItem)
  const takeReadyAttachments = useKnowledgeUploadStore((s) => s.takeReadyAttachments)
  const skills = useSkillsStore((s) => s.skills)
  const loadSkillDetail = useSkillsStore((s) => s.loadDetailCached)
  const draftInjection = useChatStore((s) => s.draftInjection)
  const consumeDraftInjection = useChatStore((s) => s.consumeDraftInjection)

  const handleSubmit = (text: string, skillIds?: string[]) => {
    if (hasUploadingPdf) return
    const readyAttachments = takeReadyAttachments(currentSessionId)
    onSend(text, skillIds, readyAttachments.length > 0 ? readyAttachments : undefined)
  }

  const tiers = availableTiers.length > 1 ? availableTiers.map((tier) => ({ value: tier, label: tier })) : []
  const contextMeter =
    !hero && context.window > 0 ? (
      <ContextMeter
        segments={[{ key: 'messages', label: '对话', tokens: context.tokens }]}
        limit={context.window}
        onCompact={context.acpEnabled && !loading ? requestCompression : undefined}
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
          aria-label="上传 PDF 到知识库"
          data-test="chat-upload-pdf"
          onClick={() => pickPdf(currentSessionId)}
        >
          <Paperclip className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">上传 PDF 到知识库</TooltipContent>
    </Tooltip>
  )

  return (
    <div className={hero ? '' : 'px-4 pt-2 pb-4'} data-test="chat-input-form">
      <div className={hero ? 'w-full' : 'mx-auto w-full max-w-3xl'} data-test="chat-input">
        {!hero && stagedUploads.length > 0 && (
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
            </AnimatePresence>
          </div>
        )}
        <Composer
          onSubmit={handleSubmit}
          loading={loading}
          sendBlocked={hasUploadingPdf}
          sendBlockedLabel="等待 PDF 解析完成"
          onStop={() => void window.api.stopChat()}
          tiers={tiers}
          tier={thinkingTier}
          onTierChange={(value) => changeThinkingTier(value as ThinkingTier)}
          leadingAction={uploadButton}
          topSlot={<UploadErrorStrip sessionId={currentSessionId} />}
          onDropFiles={(files) => dropFiles(currentSessionId, files)}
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
    </div>
  )
}
