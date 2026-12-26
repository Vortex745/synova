import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { ClipboardPaste, FileCode2, FileText, X, ZoomIn } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { Button } from '@/components/motion/button/base'
import {
  ImageViewer,
  ImageViewerCaption,
  ImageViewerClose,
  ImageViewerContent,
  ImageViewerCounter,
  ImageViewerNext,
  ImageViewerPrevious,
  ImageViewerThumbnail,
  type ImageViewerMessages,
  type LightboxImage,
  useImageViewer,
} from '@/components/motion/morphing-lightbox'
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
  | { kind: 'image'; key: string; title: string; dataUrl: string; width?: number; height?: number }
  | { kind: 'text'; key: string; title: string; subtitle?: string; content: string }

const DEFAULT_LIGHTBOX_WIDTH = 1200
const DEFAULT_LIGHTBOX_HEIGHT = 900

export const IMAGE_VIEWER_LABELS: Partial<ImageViewerMessages> = {
  label: '图片预览',
  open: '查看图片 {alt}',
  counter: '{current} / {total}',
  close: '关闭预览',
  previous: '上一张',
  next: '下一张',
  loadError: '无法加载该图片',
  zoomIn: '放大',
  zoomOut: '还原大小',
  panHelp: '放大后可拖拽平移图片，或保持此按钮聚焦并使用方向键移动。',
}

export function AttachmentImageViewerContent() {
  const { images, image } = useImageViewer()
  const single = images.length <= 1
  const title = image?.caption ?? image?.alt ?? ''

  return (
    <ImageViewerContent
      dialogTestId="attachment-preview-modal"
      closeTestId="attachment-preview-close"
      header={
        single ? (
          <>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-white/90">{title}</span>
            <ImageViewerClose data-test="attachment-preview-close" />
          </>
        ) : (
          <>
            <ImageViewerCounter />
            <ImageViewerClose data-test="attachment-preview-close" />
          </>
        )
      }
    >
      {single ? null : (
        <>
          <ImageViewerPrevious />
          <ImageViewerCaption className="min-w-0 flex-1 truncate px-2 text-white/90" />
          <ImageViewerNext />
        </>
      )}
    </ImageViewerContent>
  )
}

export function toStagedLightboxImages(items: readonly StagedImagePreview[]): LightboxImage[] {
  return items.map((item) => ({
    id: item.id,
    src: item.dataUrl ?? item.thumbnailDataUrl,
    thumbnailSrc: item.thumbnailDataUrl,
    alt: item.fileName,
    caption: item.fileName,
    width: item.width > 0 ? item.width : DEFAULT_LIGHTBOX_WIDTH,
    height: item.height > 0 ? item.height : DEFAULT_LIGHTBOX_HEIGHT,
  }))
}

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

export function StagingImageCard({ item, onRemove }: { item: StagedImagePreview; onRemove: (id: string) => void }) {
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
      <ImageViewerThumbnail
        imageId={item.id}
        aria-label={`预览图片 ${item.fileName}`}
        className="block size-full rounded-[15px] bg-transparent focus-visible:ring-offset-0"
        imageClassName="size-full object-cover"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 grid place-items-center bg-foreground/0 transition-colors group-hover:bg-foreground/20"
        >
          <ZoomIn className="size-4 text-background opacity-0 transition-opacity group-hover:opacity-100" />
        </span>
      </ImageViewerThumbnail>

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

export function MessageImageGrid({ images }: { images: readonly ChatImageAttachment[] }) {
  const [measuredSizes, setMeasuredSizes] = useState<Record<string, { width: number; height: number }>>({})

  const lightboxImages = useMemo<LightboxImage[]>(
    () =>
      images.map((img, index) => {
        const label = img.fileName?.trim() || `图片 ${index + 1}`
        const id = `msg-img-${index}-${label}`
        const measured = measuredSizes[id]
        const width = img.width && img.width > 0 ? img.width : measured ? measured.width : DEFAULT_LIGHTBOX_WIDTH
        const height = img.height && img.height > 0 ? img.height : measured ? measured.height : DEFAULT_LIGHTBOX_HEIGHT
        return {
          id,
          src: img.dataUrl,
          alt: label,
          caption: label,
          width,
          height,
        }
      }),
    [images, measuredSizes]
  )

  if (images.length === 0) return null
  const isSingle = images.length === 1

  return (
    <ImageViewer images={lightboxImages} labels={IMAGE_VIEWER_LABELS}>
      <div data-test="message-image-grid" className="flex flex-wrap justify-end gap-2">
        {lightboxImages.map((item) => (
          <ImageViewerThumbnail
            key={item.id}
            imageId={item.id}
            data-test="message-image-item"
            aria-label={`查看图片 ${item.alt}`}
            onImageLoad={(width, height) => {
              setMeasuredSizes((prev) => {
                const existing = prev[item.id]
                if (existing && existing.width === width && existing.height === height) return prev
                return { ...prev, [item.id]: { width, height } }
              })
            }}
            className={cn(
              'rounded-2xl border border-border-strong bg-shell-ground transition-opacity hover:opacity-95 focus-visible:ring-offset-0',
              !isSingle && 'size-[112px]'
            )}
            imageClassName={cn(
              'object-cover',
              isSingle ? 'max-h-[200px] min-h-14 w-auto max-w-[240px] min-w-14' : 'size-full'
            )}
          />
        ))}
      </div>
      <AttachmentImageViewerContent />
    </ImageViewer>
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
  const imageItems = useMemo<LightboxImage[]>(
    () =>
      preview?.kind === 'image'
        ? [
            {
              id: preview.key,
              src: preview.dataUrl,
              alt: preview.title,
              caption: preview.title,
              width: preview.width && preview.width > 0 ? preview.width : DEFAULT_LIGHTBOX_WIDTH,
              height: preview.height && preview.height > 0 ? preview.height : DEFAULT_LIGHTBOX_HEIGHT,
            },
          ]
        : [],
    [preview]
  )

  const textPreview = preview?.kind === 'text' ? preview : null
  const textModal = (
    <MorphingModal
      viewId={textPreview ? textPreview.key : null}
      onClose={onClose}
      placement="center"
      ariaLabel={textPreview?.title ?? '附件预览'}
      className="max-w-[min(760px,calc(100vw-2rem))]"
    >
      {textPreview ? (
        <div className="flex flex-col gap-3" data-test="attachment-preview-modal">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm leading-5 font-medium text-foreground">{textPreview.title}</div>
              {textPreview.subtitle ? (
                <div className="mt-0.5 text-xs leading-4 text-muted-foreground tabular-nums">
                  {textPreview.subtitle}
                </div>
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

          <pre className="max-h-[65vh] overflow-auto rounded-xl bg-shell-ground p-4 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
            {textPreview.content}
          </pre>
        </div>
      ) : null}
    </MorphingModal>
  )

  return (
    <>
      <ImageViewer
        images={imageItems}
        value={preview?.kind === 'image' ? preview.key : null}
        onValueChange={(id) => {
          if (id === null) onClose()
        }}
        labels={IMAGE_VIEWER_LABELS}
      >
        <AttachmentImageViewerContent />
      </ImageViewer>
      {typeof document !== 'undefined' ? createPortal(textModal, document.body) : textModal}
    </>
  )
}
