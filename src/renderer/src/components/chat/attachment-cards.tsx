import { createPortal } from 'react-dom'
import { ClipboardPaste, FileCode2, FileText, X, ZoomIn } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { Button } from '@/components/motion/button/base'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { EASE_OUT } from '@/lib/ease'
import { cn } from '@/lib/utils'
import { formatByteSize, type StagedPasteItem } from '@/stores/attachment-store'
import type {
  ChatImageAttachment,
  ChatTextFileAttachment,
  ChatTextFileSummary,
  StagedImagePreview,
} from '../../../../shared/protocol.ts'

export type AttachmentPreviewTarget =
  | { kind: 'image'; key: string; title: string; dataUrl: string }
  | { kind: 'text'; key: string; title: string; subtitle?: string; content: string }

const CODE_FILE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.lua',
  '.r',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.graphql',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.vue',
  '.svelte',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.dockerfile',
])

const CODE_FILE_BASENAMES = new Set(['dockerfile', 'makefile'])

function isCodeFileName(fileName: string): boolean {
  const base = fileName.trim().split(/[/\\]/).pop()?.toLowerCase() ?? ''
  if (CODE_FILE_BASENAMES.has(base)) return true
  const dotIdx = base.lastIndexOf('.')
  const ext = dotIdx > 0 ? base.slice(dotIdx) : ''
  return CODE_FILE_EXTENSIONS.has(ext)
}

export function StagingImageCard({
  item,
  onRemove,
  onPreview,
}: {
  item: StagedImagePreview
  onRemove: (id: string) => void
  onPreview: (target: AttachmentPreviewTarget) => void
}) {
  const reduce = useReducedMotion() ?? false

  return (
    <motion.div
      layout={!reduce}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.96 }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.96 }}
      transition={reduce ? { duration: 0.14 } : { duration: 0.22, ease: EASE_OUT }}
      data-test="staging-image-card"
      data-image-id={item.id}
      className="group relative size-[58px] shrink-0 overflow-hidden rounded-2xl border border-border-strong bg-shell-page shadow-xs"
    >
      <button
        type="button"
        aria-label={`预览图片 ${item.fileName}`}
        onClick={() =>
          onPreview({
            kind: 'image',
            key: `staging-img-${item.id}`,
            title: item.fileName,
            dataUrl: item.thumbnailDataUrl,
          })
        }
        className="block size-full cursor-pointer overflow-hidden rounded-[15px] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <img src={item.thumbnailDataUrl} alt={item.fileName} className="size-full object-cover" />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/0 transition-colors group-hover:bg-foreground/20"
        >
          <ZoomIn className="size-4 text-background opacity-0 transition-opacity group-hover:opacity-100" />
        </span>
      </button>

      <div className="absolute top-1 right-1 z-10 opacity-90 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-5 rounded-full bg-background/85 text-foreground shadow-xs hover:bg-background"
              aria-label={`移除 ${item.fileName}`}
              data-test="image-card-remove"
              onClick={() => onRemove(item.id)}
            >
              <X className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">移除</TooltipContent>
        </Tooltip>
      </div>
    </motion.div>
  )
}

export function StagingTextFileCard({
  item,
  onRemove,
  onPreview,
}: {
  item: ChatTextFileAttachment
  onRemove: (id: string) => void
  onPreview: (target: AttachmentPreviewTarget) => void
}) {
  const reduce = useReducedMotion() ?? false
  const isCode = isCodeFileName(item.fileName)
  const subtitle = `${item.lineCount} 行 · ${formatByteSize(item.byteSize)}`

  return (
    <motion.div
      layout={!reduce}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
      transition={reduce ? { duration: 0.14 } : { duration: 0.22, ease: EASE_OUT }}
      data-test="staging-text-file-card"
      data-file-id={item.id}
      className="relative flex h-[58px] w-[220px] max-w-full items-center gap-1.5 overflow-hidden rounded-2xl border border-border-strong bg-shell-page pr-2 shadow-xs transition-colors hover:border-foreground/30"
    >
      <button
        type="button"
        aria-label={`预览文件 ${item.fileName}`}
        onClick={() =>
          onPreview({
            kind: 'text',
            key: `staging-text-${item.id}`,
            title: item.fileName,
            subtitle,
            content: item.content,
          })
        }
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pl-2.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
      >
        <span
          aria-hidden="true"
          className="grid size-9 shrink-0 place-items-center rounded-xl bg-shell-ground text-foreground/80"
        >
          {isCode ? <FileCode2 className="size-4" /> : <FileText className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <TruncatedText className="text-xs leading-4 font-medium text-foreground" tooltipText={item.fileName}>
            {item.fileName}
          </TruncatedText>
          <div className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground tabular-nums">{subtitle}</div>
        </div>
      </button>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
            aria-label={`移除 ${item.fileName}`}
            data-test="text-file-card-remove"
            onClick={() => onRemove(item.id)}
          >
            <X className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">移除</TooltipContent>
      </Tooltip>
    </motion.div>
  )
}

export function StagingPasteCard({
  item,
  onRemove,
  onPreview,
}: {
  item: StagedPasteItem
  onRemove: (id: string) => void
  onPreview: (target: AttachmentPreviewTarget) => void
}) {
  const reduce = useReducedMotion() ?? false
  const title = `粘贴文本 · ${item.charCount.toLocaleString()} 字`
  const subtitle = item.preview || `${item.lineCount} 行`

  return (
    <motion.div
      layout={!reduce}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
      transition={reduce ? { duration: 0.14 } : { duration: 0.22, ease: EASE_OUT }}
      data-test="staging-paste-card"
      data-paste-id={item.id}
      className="relative flex h-[58px] w-[220px] max-w-full items-center gap-1.5 overflow-hidden rounded-2xl border border-border-strong bg-shell-page pr-2 shadow-xs transition-colors hover:border-foreground/30"
    >
      <button
        type="button"
        aria-label={`预览${title}`}
        onClick={() =>
          onPreview({
            kind: 'text',
            key: `staging-paste-${item.id}`,
            title,
            subtitle: `${item.lineCount} 行 · ${item.charCount.toLocaleString()} 字`,
            content: item.content,
          })
        }
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2.5 pl-2.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
      >
        <span
          aria-hidden="true"
          className="grid size-9 shrink-0 place-items-center rounded-xl bg-shell-ground text-foreground/80"
        >
          <ClipboardPaste className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs leading-4 font-medium text-foreground tabular-nums">{title}</div>
          <TruncatedText className="mt-0.5 text-[11px] leading-4 text-muted-foreground" tooltipText={subtitle}>
            {subtitle}
          </TruncatedText>
        </div>
      </button>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
            aria-label={`移除${title}`}
            data-test="paste-card-remove"
            onClick={() => onRemove(item.id)}
          >
            <X className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">移除</TooltipContent>
      </Tooltip>
    </motion.div>
  )
}

export function MessageImageGrid({
  images,
  onPreview,
}: {
  images: readonly ChatImageAttachment[]
  onPreview: (target: AttachmentPreviewTarget) => void
}) {
  if (images.length === 0) return null
  const isSingle = images.length === 1

  return (
    <div data-test="message-image-grid" className="flex flex-wrap justify-end gap-2">
      {images.map((img, index) => {
        const label = img.fileName?.trim() || `图片 ${index + 1}`
        return (
          <button
            key={`${index}-${label}`}
            type="button"
            data-test="message-image-item"
            aria-label={`查看图片 ${label}`}
            onClick={() =>
              onPreview({
                kind: 'image',
                key: `msg-img-${index}-${label}`,
                title: label,
                dataUrl: img.dataUrl,
              })
            }
            className={cn(
              'cursor-pointer overflow-hidden rounded-2xl border border-border-strong bg-shell-ground transition-opacity hover:opacity-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              !isSingle && 'size-[112px]'
            )}
          >
            <img
              src={img.dataUrl}
              alt={label}
              className={cn(
                'block object-cover',
                isSingle ? 'max-h-[200px] min-h-14 max-w-[240px] min-w-14' : 'size-full'
              )}
            />
          </button>
        )
      })}
    </div>
  )
}

export function MessageTextFileCard({
  file,
  onPreview,
}: {
  file: ChatTextFileSummary
  onPreview: (target: AttachmentPreviewTarget) => void
}) {
  const isCode = isCodeFileName(file.fileName)
  const subtitle = `${file.lineCount} 行 · ${formatByteSize(file.byteSize)}`

  return (
    <button
      type="button"
      data-test="message-text-file-card"
      aria-label={`查看文件 ${file.fileName}`}
      onClick={() =>
        onPreview({
          kind: 'text',
          key: `msg-text-${file.fileName}-${file.byteSize}-${file.lineCount}`,
          title: file.fileName,
          subtitle,
          content: file.content,
        })
      }
      className="flex h-[54px] w-[232px] max-w-full cursor-pointer items-center gap-2.5 rounded-2xl border border-border-strong bg-shell-ground/80 px-2.5 text-left transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-xl bg-shell-page text-foreground/80"
      >
        {isCode ? <FileCode2 className="size-4" /> : <FileText className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <TruncatedText className="text-xs leading-4 font-medium text-foreground" tooltipText={file.fileName}>
          {file.fileName}
        </TruncatedText>
        <div className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground tabular-nums">{subtitle}</div>
      </div>
    </button>
  )
}

export function AttachmentPreviewModal({
  preview,
  onClose,
}: {
  preview: AttachmentPreviewTarget | null
  onClose: () => void
}) {
  const modal = (
    <MorphingModal
      viewId={preview ? preview.key : null}
      onClose={onClose}
      placement="center"
      ariaLabel={preview?.title ?? '附件预览'}
      className={
        preview?.kind === 'image' ? 'max-w-[min(860px,calc(100vw-2rem))]' : 'max-w-[min(760px,calc(100vw-2rem))]'
      }
    >
      {preview ? (
        <div className="flex flex-col gap-3" data-test="attachment-preview-modal">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm leading-5 font-medium text-foreground">{preview.title}</div>
              {preview.kind === 'text' && preview.subtitle ? (
                <div className="mt-0.5 text-xs leading-4 text-muted-foreground tabular-nums">{preview.subtitle}</div>
              ) : null}
            </div>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
              aria-label="关闭预览"
              data-test="attachment-preview-close"
              onClick={onClose}
            >
              <X className="size-4" />
            </Button>
          </div>

          {preview.kind === 'image' ? (
            <div className="flex items-center justify-center overflow-hidden rounded-xl bg-shell-ground p-2">
              <img
                src={preview.dataUrl}
                alt={preview.title}
                className="max-h-[75vh] max-w-full rounded-xl object-contain"
              />
            </div>
          ) : (
            <pre className="max-h-[65vh] overflow-auto rounded-xl bg-shell-ground p-4 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
              {preview.content}
            </pre>
          )}
        </div>
      ) : null}
    </MorphingModal>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
