import { useId } from 'react'
import { ChevronDown, CircleCheck, CircleX, LoaderCircle, Search, SquareTerminal, Wrench } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { IconSwap } from '@/components/agents/icon-swap'
import { ThinkingShimmer } from '@/components/agents/loading-states/thinking-shimmer'
import { TruncatedText } from '@/components/motion/truncated-text'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { useStatusOpen } from '@/lib/hooks/use-status-open'
import { effectiveMs, useMotionTokens } from '@/lib/motion-tokens'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useChatStore, type ToolLine } from '@/stores/chat-store'
import { skipNextThreadFlip } from '@/lib/chat-flip'

function formatDurationMs(durationMs: number | undefined): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(1)}s`
}

function ToolKindIcon({ toolName }: { toolName?: string }) {
  if (toolName === 'search_knowledge' || toolName === 'search_transcripts') {
    return <Search className="size-3.5" />
  }
  if (toolName === 'bash') {
    return <SquareTerminal className="size-3.5" />
  }
  return <Wrench className="size-3.5" />
}

function ToolStatusBadge({ line, reduce }: { line: ToolLine; reduce: boolean }) {
  const status = line.phase === 'start' ? 'running' : line.status
  if (status === 'running') {
    return (
      <span aria-label="执行中" className="inline-flex shrink-0 items-center text-blue-600 dark:text-blue-400">
        <LoaderCircle className={cn('size-3.5', !reduce && 'animate-spin')} />
      </span>
    )
  }
  if (status === 'error') {
    return (
      <span
        aria-label="失败"
        className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-destructive"
      >
        <CircleX className="size-3.5" />
        <span>失败</span>
      </span>
    )
  }
  return (
    <span aria-label="已完成" className="inline-flex shrink-0 items-center text-emerald-600 dark:text-emerald-400">
      <CircleCheck className="size-3.5" />
    </span>
  )
}

export function buildToolGroupLabels(lines: readonly ToolLine[]): {
  running: boolean
  activeLabel: string
  summary: string
  failedCount: number
} {
  const runningLines = lines.filter((line) => line.phase === 'start')
  const running = runningLines.length > 0
  const failedCount = lines.filter((line) => line.phase === 'end' && line.status === 'error').length
  const total = lines.length

  if (running) {
    const active = runningLines[runningLines.length - 1]
    const activeTitle = active?.displayTitle ?? active?.toolName
    const activeLabel =
      total === 1 && activeTitle ? `正在${activeTitle}` : `正在调用工具 (${total - runningLines.length}/${total})`
    return { running: true, activeLabel, summary: activeLabel, failedCount }
  }

  if (total === 1) {
    const only = lines[0]!
    const label = only.displayTitle ?? only.toolName ?? '工具'
    const summary = failedCount > 0 ? `${label}失败` : `已调用 ${label}`
    return { running: false, activeLabel: '', summary, failedCount }
  }

  const summary =
    failedCount > 0 ? keepPairs(`已调用 ${total} 个工具 · ${failedCount} 项失败`) : keepPairs(`已调用 ${total} 个工具`)
  return { running: false, activeLabel: '', summary, failedCount }
}

// 连续工具调用折叠组：执行中展开显示实时进度，全部完成后自动折成与「已完成思考」同节奏的单行摘要，点击按需展开。
export function ToolGroup({ toolKeys }: { toolKeys: string[] }) {
  const toolLinesByKey = useChatStore((s) => s.toolLinesByKey)
  const lines = toolKeys.map((key) => toolLinesByKey[key]).filter((line): line is ToolLine => Boolean(line))
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const baseId = useId()
  const triggerId = `${baseId}-trigger`
  const contentId = `${baseId}-content`

  const { running, activeLabel, summary, failedCount } = buildToolGroupLabels(lines)
  const status = running ? 'working' : 'complete'
  const [currentOpen, setOpen] = useStatusOpen({
    status,
    defaultOpen: false,
    onOpenChange: () => skipNextThreadFlip(),
    decide: (previous, next) => (previous === 'working' && next === 'complete' ? false : undefined),
  })

  if (lines.length === 0) return null

  const expanded = running || currentOpen
  const expandMs = effectiveMs('accordion', tokens.accordion.duration, tokens)
  const collapseMs = effectiveMs('accordion', 200, tokens)

  return (
    <div
      data-test="tool-group"
      data-state={running ? 'working' : expanded ? 'open' : 'closed'}
      data-tool-count={lines.length}
      data-failed-count={failedCount}
      aria-busy={running}
      className="w-full text-sm"
    >
      {running ? (
        <div id={triggerId} role="status" className="flex h-7 min-w-0 items-center text-muted-foreground">
          <ThinkingShimmer>{activeLabel}</ThinkingShimmer>
        </div>
      ) : (
        <button
          id={triggerId}
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          data-test="tool-group-trigger"
          onClick={() => setOpen(!currentOpen)}
          className={cn(
            'group flex h-7 min-w-0 items-center gap-1.5 rounded-full text-left font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
            failedCount > 0
              ? 'text-destructive/90 hover:text-destructive'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <TruncatedText className="min-w-0 tabular-nums" tooltipText={summary}>
            {summary}
          </TruncatedText>
          <motion.span
            aria-hidden="true"
            animate={{ rotate: expanded ? 180 : 0 }}
            transition={
              reduce
                ? { duration: 0 }
                : {
                    duration: (expanded ? expandMs : collapseMs) / 1000,
                    ease: expanded ? EASE_ENTER : EASE_EXIT,
                  }
            }
            className="inline-flex shrink-0 text-muted-foreground/70 group-hover:text-foreground"
          >
            <ChevronDown className="size-3.5" />
          </motion.span>
        </button>
      )}

      <AgentDisclosure id={contentId} role="region" aria-labelledby={triggerId} open={expanded}>
        <div className="pt-1.5 pb-0.5">
          <div className="flex flex-col divide-y divide-border/60 rounded-xl border border-border bg-shell-ground/60 px-2.5 py-1">
            {lines.map((line) => {
              const title = line.displayTitle ?? line.toolName ?? '工具'
              const detail = line.detail
              const duration = line.phase === 'end' ? formatDurationMs(line.durationMs) : null
              const rowStatus = line.phase === 'start' ? 'running' : line.status
              const { input, output } = line
              const row = (
                <div
                  data-test="tool-row"
                  data-tool-status={rowStatus}
                  className="flex min-h-8 min-w-0 items-center gap-2 py-1 text-xs"
                >
                  <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted-foreground/80">
                    <ToolKindIcon toolName={line.toolName} />
                  </span>
                  <span className="shrink-0 font-medium text-foreground/90">{title}</span>
                  {detail ? (
                    <TruncatedText className="min-w-0 flex-1 text-muted-foreground" tooltipText={detail}>
                      {detail}
                    </TruncatedText>
                  ) : (
                    <span className="min-w-0 flex-1" />
                  )}
                  {duration && (
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70 tabular-nums">
                      {duration}
                    </span>
                  )}
                  <IconSwap id={rowStatus}>
                    <ToolStatusBadge line={line} reduce={reduce} />
                  </IconSwap>
                </div>
              )
              return input || output ? (
                <details key={line.key} className="group/row">
                  <summary
                    className="flex cursor-pointer list-none items-center gap-1 [&>div]:flex-1"
                    onClick={skipNextThreadFlip}
                  >
                    {row}
                    <ChevronDown
                      className="size-3.5 text-muted-foreground group-open/row:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  {input && <pre className="chat-step-pre max-h-64 overflow-auto">{input}</pre>}
                  {output && <pre className="chat-step-pre max-h-64 overflow-auto">{output}</pre>}
                </details>
              ) : (
                <div key={line.key}>{row}</div>
              )
            })}
          </div>
        </div>
      </AgentDisclosure>
    </div>
  )
}
