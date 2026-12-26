import { CircleAlert, FileText, RotateCcw, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { EASE_OUT } from '@/lib/ease'
import { cn } from '@/lib/utils'
import { formatUploadStageLabel, type SessionUploadItem } from '@/stores/knowledge-upload-store'
import type { ChatPdfAttachment } from '../../../../shared/protocol.ts'

// 会话输入区上方的待发送 PDF 卡片：上传中以 GPU 合成的蒙版从暗推进到全亮展示进度，所有状态均可移除。
export function StagingPdfCard({
  item,
  onRemove,
  onRetry,
}: {
  item: SessionUploadItem
  onRemove: (jobId: string) => void
  onRetry: (jobId: string) => void
}) {
  const reduce = useReducedMotion() ?? false
  const uploading = item.status === 'uploading'
  const failed = item.status === 'failed'
  const needsReview = item.status === 'done' && item.docStatus === 'needs-review'
  const stageLabel = formatUploadStageLabel(item)
  const remaining = Math.max(0, Math.min(1, 1 - item.progress))
  const percent = Math.round(Math.max(0, Math.min(1, item.progress)) * 100)

  return (
    <motion.div
      layout={!reduce}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.98 }}
      transition={reduce ? { duration: 0.14 } : { duration: 0.22, ease: EASE_OUT }}
      data-test="pdf-upload-card"
      data-upload-status={item.status}
      data-job-id={item.jobId}
      role={uploading ? 'progressbar' : undefined}
      aria-valuemin={uploading ? 0 : undefined}
      aria-valuemax={uploading ? 100 : undefined}
      aria-valuenow={uploading ? percent : undefined}
      aria-label={uploading ? `正在解析 ${item.fileName}，进度 ${percent}%` : item.fileName}
      className={cn(
        'relative isolate flex h-[58px] w-[240px] max-w-full items-center gap-2.5 overflow-hidden rounded-2xl border px-2.5 transition-colors',
        failed ? 'border-destructive/35 bg-destructive/[0.06]' : 'border-border-strong bg-shell-page shadow-xs'
      )}
    >
      {/* 底层正常亮度卡片内容 */}
      <span
        aria-hidden="true"
        className={cn(
          'grid size-9 shrink-0 place-items-center rounded-xl',
          failed ? 'bg-destructive/12 text-destructive' : 'bg-shell-ground text-foreground/80'
        )}
      >
        {failed ? <CircleAlert className="size-4" /> : <FileText className="size-4" />}
      </span>

      <div className="min-w-0 flex-1">
        <TruncatedText className="text-xs leading-4 font-medium text-foreground" tooltipText={item.fileName}>
          {item.fileName}
        </TruncatedText>
        <div className="mt-0.5 flex items-center gap-1.5">
          {needsReview && <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />}
          <TruncatedText
            className={cn(
              'min-w-0 flex-1 text-[11px] leading-4 tabular-nums',
              failed ? 'text-destructive' : 'text-muted-foreground'
            )}
            tooltipText={stageLabel}
          >
            {stageLabel}
          </TruncatedText>
        </div>
      </div>

      {/* 蒙版渐亮层：仅在上传解析中覆盖右侧未完成区域，随 progress→1 收缩至 0 直至卡片全亮（只动 transform/opacity） */}
      {uploading && (
        <motion.span
          aria-hidden="true"
          data-test="pdf-upload-mask"
          initial={reduce ? { opacity: remaining } : { scaleX: remaining }}
          animate={reduce ? { opacity: remaining } : { scaleX: remaining }}
          transition={reduce ? { duration: 0.16 } : { duration: 0.32, ease: EASE_OUT }}
          className={cn(
            'pointer-events-none absolute inset-0 z-10 origin-right',
            'bg-foreground/[0.16] dark:bg-black/55',
            !reduce && 'border-l border-foreground/15 dark:border-white/15'
          )}
        />
      )}

      {/* 操作按钮始终位于蒙版之上，保证解析中、完成态、失败态均可立即移除或重试 */}
      <div className="relative z-20 flex shrink-0 items-center gap-0.5">
        {failed && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 rounded-full text-destructive hover:bg-destructive/12"
                aria-label={`重试上传 ${item.fileName}`}
                data-test="pdf-card-retry"
                onClick={() => onRetry(item.jobId)}
              >
                <RotateCcw className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">重试</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
              aria-label={`移除 ${item.fileName}`}
              data-test="pdf-card-remove"
              onClick={() => onRemove(item.jobId)}
            >
              <X className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">移除</TooltipContent>
        </Tooltip>
      </div>
    </motion.div>
  )
}

// 正文内已随消息发送的 PDF 卡片：纯静态展示，不带交互操作，重启与切回会话时原位保留。
export function MessagePdfCard({ attachment }: { attachment: ChatPdfAttachment }) {
  const pages = attachment.pageCount > 0 ? `${attachment.pageCount} 页` : 'PDF 文档'
  const subtitle = attachment.status === 'needs-review' ? `${pages} · 需复核` : pages

  return (
    <div
      data-test="message-pdf-card"
      data-doc-id={attachment.docId}
      className="flex h-[54px] w-[232px] max-w-full items-center gap-2.5 rounded-2xl border border-border-strong bg-shell-ground/80 px-2.5"
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-xl bg-shell-page text-foreground/80"
      >
        <FileText className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <TruncatedText className="text-xs leading-4 font-medium text-foreground" tooltipText={attachment.fileName}>
          {attachment.fileName}
        </TruncatedText>
        <div className="mt-0.5 flex items-center gap-1.5">
          {attachment.status === 'needs-review' && (
            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
          )}
          <span className="truncate text-[11px] leading-4 text-muted-foreground tabular-nums">{subtitle}</span>
        </div>
      </div>
    </div>
  )
}
