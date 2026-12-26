import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { ThinkingShimmer } from '@/components/agents/loading-states/thinking-shimmer'
import { StreamingPlainText, useStreamIdle } from '@/components/chat/stream-text'
import { TruncatedText } from '@/components/motion/truncated-text'
import { skipNextThreadFlip } from '@/lib/chat-flip'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, useMotionTokens } from '@/lib/motion-tokens'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useChatStore } from '@/stores/chat-store'

const MAX_CONTENT_HEIGHT = 200

export function formatThinkingSummary(durationMs: number | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return '已完成思考'
  }
  const seconds = Math.round(durationMs / 1000)
  if (seconds < 1) return '已完成思考'
  if (seconds < 60) return keepPairs(`已思考 ${seconds} 秒`)
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder === 0 ? keepPairs(`已思考 ${minutes} 分`) : keepPairs(`已思考 ${minutes} 分 ${remainder} 秒`)
}

// 思考过程：流式与终态均默认折叠为单行，点击随时展开或收起；展开态用左细竖线与 12px 次级字号区分正式回答。
export function ThinkingBlock({ thinkingKey }: { thinkingKey: string }) {
  const line = useChatStore((s) => s.thinkingByKey[thinkingKey])
  const streamId = `thinking:${thinkingKey}`
  const idle = useStreamIdle(streamId)
  const [open, setOpen] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const baseId = useId()
  const triggerId = `${baseId}-trigger`
  const contentId = `${baseId}-content`
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const working = line?.phase === 'start'
  const text = line ? keepPairs(line.text) : ''
  const expandable = working || text.length > 0

  useLayoutEffect(() => {
    const node = contentRef.current
    if (!node) return
    const measure = () => setOverflowing(node.scrollHeight > MAX_CONTENT_HEIGHT)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [expandable, text])

  useLayoutEffect(() => {
    if (!open || !working) return
    const viewport = viewportRef.current
    if (viewport) viewport.scrollTop = viewport.scrollHeight
  }, [open, working, text])

  if (!line) return null

  const summary = formatThinkingSummary(line.durationMs)
  const useAnimatedStream = open && (working || !idle)
  const expandMs = effectiveMs('accordion', tokens.accordion.duration, tokens)
  const collapseMs = effectiveMs('accordion', 200, tokens)
  const maskImage = overflowing
    ? working
      ? 'linear-gradient(to bottom, transparent, black 12px)'
      : 'linear-gradient(to bottom, transparent, black 12px, black calc(100% - 12px), transparent)'
    : undefined

  const toggle = () => {
    skipNextThreadFlip()
    const next = !open
    setOpen(next)
    if (next && !working) {
      requestAnimationFrame(() => viewportRef.current?.scrollTo({ top: 0 }))
    }
  }

  return (
    <div
      className="chat-thinking-row w-full text-sm"
      data-test="thinking-row"
      data-state={working ? 'working' : open ? 'open' : 'closed'}
      aria-busy={working}
    >
      {expandable ? (
        <button
          id={triggerId}
          type="button"
          aria-expanded={open}
          aria-controls={contentId}
          data-test="thinking-trigger"
          onClick={toggle}
          className="group flex h-7 min-w-0 items-center gap-1.5 rounded-full text-left font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {working ? (
            <ThinkingShimmer>正在思考</ThinkingShimmer>
          ) : (
            <TruncatedText className="min-w-0 tabular-nums" tooltipText={summary}>
              {summary}
            </TruncatedText>
          )}
          <motion.span
            aria-hidden="true"
            animate={{ rotate: open ? 180 : 0 }}
            transition={
              reduce
                ? { duration: 0 }
                : {
                    duration: (open ? expandMs : collapseMs) / 1000,
                    ease: open ? EASE_ENTER : EASE_EXIT,
                  }
            }
            className="inline-flex shrink-0 text-muted-foreground/70 group-hover:text-foreground"
          >
            <ChevronDown className="size-3.5" />
          </motion.span>
        </button>
      ) : (
        <div id={triggerId} className="flex h-7 min-w-0 items-center font-medium text-muted-foreground">
          <span>{summary}</span>
        </div>
      )}

      {expandable && (
        <AgentDisclosure id={contentId} role="region" aria-labelledby={triggerId} open={open}>
          <div className="pt-1 pb-0.5">
            <div className="ml-0.5 border-l-2 border-border-strong pl-3">
              <div
                ref={viewportRef}
                className={cn(
                  'scrollbar-hide max-h-[200px]',
                  overflowing && open ? 'overflow-y-auto' : 'overflow-y-hidden'
                )}
                style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
              >
                <div
                  ref={contentRef}
                  data-test="thinking-content"
                  className="py-0.5 text-xs leading-5 text-pretty [overflow-wrap:anywhere] whitespace-pre-wrap text-muted-foreground"
                >
                  {text ? (
                    useAnimatedStream ? (
                      <StreamingPlainText text={text} streamId={streamId} streaming={working} />
                    ) : (
                      text
                    )
                  ) : working ? (
                    '正在整理思路…'
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </AgentDisclosure>
      )}
    </div>
  )
}
