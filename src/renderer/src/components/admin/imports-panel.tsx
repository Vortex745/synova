import { useState } from 'react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { Loader } from '@/components/motion/loader'
import { TruncatedText } from '@/components/motion/truncated-text'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useRagStore } from '@/stores/rag-store'
import type { RagImportRecord } from '../../../../shared/protocol'

const STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  parsing: '解析中',
  extracting: '识别中',
  chunking: '切分中',
  indexing: '索引中',
  judging: '审查中',
  done: '已完成',
  failed: '失败',
}

const IMPORT_STATUS: Record<RagImportRecord['status'], { label: string; dot: string }> = {
  queued: { label: '排队中', dot: 'bg-muted-foreground/50' },
  running: { label: '导入中', dot: 'bg-warning' },
  done: { label: '完成', dot: 'bg-success' },
  failed: { label: '失败', dot: 'bg-destructive' },
}

function formatTime(iso: string | null): string {
  if (!iso) return '-'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}:${ss}`
}

export function ImportsPanel() {
  const imports = useRagStore((s) => s.imports)
  const lastEvent = useRagStore((s) => s.lastEvent)

  const activeEvent = lastEvent && lastEvent.stage !== 'done' && lastEvent.stage !== 'failed' ? lastEvent : null
  const [lastActive, setLastActive] = useState<typeof activeEvent>(null)
  if (activeEvent && activeEvent !== lastActive) setLastActive(activeEvent)
  const shownEvent = activeEvent ?? lastActive
  const activeStage = shownEvent ? (STAGE_LABELS[shownEvent.stage] ?? shownEvent.stage) : null
  const activeProgress =
    shownEvent &&
    shownEvent.stage === 'extracting' &&
    typeof shownEvent.pageCount === 'number' &&
    shownEvent.pageCount > 0
      ? { done: shownEvent.pageDone ?? 0, total: shownEvent.pageCount }
      : null

  return (
    <div className="flex flex-col gap-4" data-test="imports-panel">
      <AgentDisclosure open={Boolean(activeEvent)}>
        {shownEvent ? (
          <div
            className="flex items-center gap-3 rounded-2xl border border-shell-line bg-shell-ground/70 px-4 py-3"
            data-test={activeEvent ? 'import-live-banner' : undefined}
          >
            <Loader variant="spinner" size={14} label={activeStage ?? '导入中'} />
            <span className="text-sm font-medium text-foreground">{activeStage}</span>
            {activeProgress ? (
              <div className="ml-auto flex items-center gap-2" data-test="import-progress">
                <div
                  className="h-1.5 w-28 overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-label="导入进度"
                  aria-valuemin={0}
                  aria-valuemax={activeProgress.total}
                  aria-valuenow={activeProgress.done}
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300"
                    style={{ width: `${Math.round((activeProgress.done / activeProgress.total) * 100)}%` }}
                  />
                </div>
                <span className="min-w-[5ch] text-right text-xs text-muted-foreground tabular-nums">
                  {activeProgress.done}/{activeProgress.total}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </AgentDisclosure>

      {imports.length === 0 ? (
        <div
          className="flex min-h-64 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60 px-6 text-center text-sm text-muted-foreground"
          data-test="imports-empty"
        >
          暂无导入记录
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border" data-test="imports-list">
          {imports.map((item) => {
            const status = IMPORT_STATUS[item.status]
            const stageLabel = STAGE_LABELS[item.stage] ?? item.stage
            return (
              <div
                key={item.id}
                className="flex flex-col gap-1.5 border-b border-border px-4 py-3 last:border-b-0"
                data-test="import-row"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <TruncatedText
                    mode="middle"
                    className="min-w-0 flex-1 text-sm font-medium text-foreground"
                    tooltipText={item.filePath}
                  >
                    {item.fileName}
                  </TruncatedText>
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span className={cn('size-1.5 rounded-full', status.dot)} />
                    {item.status === 'running' ? stageLabel : status.label}
                  </span>
                  <time dateTime={item.createdAt} className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {formatTime(item.createdAt)}
                  </time>
                </div>
                {item.message ? (
                  <TruncatedText lines={2} className="text-xs text-destructive" tooltipText={item.message}>
                    {keepPairs(item.message)}
                  </TruncatedText>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
