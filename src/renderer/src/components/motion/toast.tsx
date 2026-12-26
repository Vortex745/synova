import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { Check, CircleAlert, LoaderCircle, TriangleAlert, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { create } from 'zustand'
import { Portal } from '@/components/motion/overlay'
import { EASE_DRAWER, EASE_STANDARD } from '@/lib/ease'
import { cn } from '@/lib/utils'

const STATUS_MIN_MS = 3000
const STATUS_MAX_MS = 5000
const ACTION_MIN_MS = 5000
const RESULT_DEFAULT_MS = 3200
const REDUCED_FADE_S = 0.15

export type ToastTone = 'success' | 'warning' | 'error'

export interface ToastAction {
  label: string
  onClick: () => void | Promise<void>
  testId?: string
  /** 点击按钮后是否立即关闭气泡；设为 false 可由调用方原地更新为结果态（如撤销→已恢复）。默认 true。 */
  closeOnClick?: boolean
}

export interface ToastOptions {
  kind?: 'status' | 'action' | 'progress' | 'result'
  tone?: ToastTone
  durationMs?: number
  action?: ToastAction
  /** 是否在入场或本次更新时扫光；不传则仅 status/result 扫光，action/progress 不扫光。 */
  sheen?: boolean
}

export type ToastRecord =
  | {
      id: number
      revision: number
      sheenSeq: number
      kind: 'status'
      tone: ToastTone
      message: string
      durationMs: number
    }
  | {
      id: number
      revision: number
      sheenSeq: number
      kind: 'action'
      tone: ToastTone
      message: string
      action: ToastAction
      durationMs: number
    }
  | {
      id: number
      revision: number
      sheenSeq: number
      kind: 'progress'
      message: string
    }
  | {
      id: number
      revision: number
      sheenSeq: number
      kind: 'result'
      tone: ToastTone
      message: string
      action?: ToastAction
      durationMs: number
    }

interface ToastState {
  active: ToastRecord | null
  paused: boolean
  remainingMs: number
  setActive: (record: ToastRecord | null) => void
  setPaused: (paused: boolean) => void
  setRemainingMs: (remainingMs: number) => void
}

let nextToastId = 0
let dismissTimer: number | null = null
let timerStartedAt = 0
let timerRemainingMs = 0

function clearTimer(): void {
  if (dismissTimer !== null && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(dismissTimer)
  }
  dismissTimer = null
}

function defaultStatusDuration(message: string): number {
  const extra = Math.max(0, message.length - 12) * 80
  return Math.min(STATUS_MAX_MS, STATUS_MIN_MS + extra)
}

function scheduleDismiss(id: number, ms: number): void {
  clearTimer()
  timerRemainingMs = ms
  if (ms <= 0 || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return
  if (useToastStore.getState().paused) return
  timerStartedAt = Date.now()
  dismissTimer = window.setTimeout(() => {
    dismissTimer = null
    const current = useToastStore.getState().active
    if (current?.id === id) {
      useToastStore.getState().setActive(null)
    }
  }, ms)
}

function pauseTimer(): void {
  if (dismissTimer === null) return
  const elapsed = Math.max(0, Date.now() - timerStartedAt)
  timerRemainingMs = Math.max(0, timerRemainingMs - elapsed)
  clearTimer()
  useToastStore.getState().setRemainingMs(timerRemainingMs)
}

function resumeTimer(): void {
  const current = useToastStore.getState().active
  if (!current || current.kind === 'progress' || timerRemainingMs <= 0) return
  scheduleDismiss(current.id, timerRemainingMs)
}

export const useToastStore = create<ToastState>((set) => ({
  active: null,
  paused: false,
  remainingMs: 0,
  setActive: (active) => {
    if (!active) {
      clearTimer()
      timerRemainingMs = 0
      set({ active: null, paused: false, remainingMs: 0 })
      return
    }
    const ms = active.kind === 'progress' ? 0 : active.durationMs
    set({ active, remainingMs: ms })
  },
  setPaused: (paused) => set({ paused }),
  setRemainingMs: (remainingMs) => set({ remainingMs }),
}))

function buildRecord(
  id: number,
  revision: number,
  prevSheenSeq: number,
  message: string,
  options?: ToastOptions
): ToastRecord {
  const inferredKind =
    options?.kind ?? (options?.action ? 'action' : 'status')
  const tone = options?.tone ?? 'success'

  if (inferredKind === 'progress') {
    return {
      id,
      revision,
      sheenSeq: prevSheenSeq,
      kind: 'progress',
      message,
    }
  }

  if (inferredKind === 'action' && options?.action) {
    const durationMs =
      options.durationMs === 0 ? 0 : Math.max(ACTION_MIN_MS, options.durationMs ?? ACTION_MIN_MS)
    return {
      id,
      revision,
      sheenSeq: options.sheen ? prevSheenSeq + 1 : prevSheenSeq,
      kind: 'action',
      tone,
      message,
      action: options.action,
      durationMs,
    }
  }

  if (inferredKind === 'result') {
    const durationMs = options?.durationMs ?? Math.max(RESULT_DEFAULT_MS, defaultStatusDuration(message))
    const shouldSheen = options?.sheen ?? tone === 'success'
    return {
      id,
      revision,
      sheenSeq: shouldSheen ? prevSheenSeq + 1 : prevSheenSeq,
      kind: 'result',
      tone,
      message,
      action: options?.action,
      durationMs,
    }
  }

  const durationMs = options?.durationMs ?? defaultStatusDuration(message)
  const shouldSheen = options?.sheen ?? tone === 'success'
  return {
    id,
    revision,
    sheenSeq: shouldSheen ? prevSheenSeq + 1 : prevSheenSeq,
    kind: 'status',
    tone,
    message,
    durationMs,
  }
}

export function dismissToast(id?: number): void {
  const current = useToastStore.getState().active
  if (!current) return
  if (id !== undefined && current.id !== id) return
  useToastStore.getState().setActive(null)
}

export function toast(message: string, options?: ToastOptions): number {
  const id = ++nextToastId
  const record = buildRecord(id, 0, 0, message, options)
  useToastStore.getState().setActive(record)
  if (record.kind !== 'progress' && record.durationMs > 0) {
    scheduleDismiss(id, record.durationMs)
  } else {
    clearTimer()
    timerRemainingMs = 0
  }
  return id
}

export function updateToast(id: number, message: string, options?: ToastOptions): void {
  const current = useToastStore.getState().active
  const sameToast = current?.id === id
  const nextKind = options?.kind ?? (options?.action ? 'action' : sameToast ? current.kind : 'status')
  const kindChanged = !sameToast || current.kind !== nextKind
  // 进度阶段文本刷新不递增 revision（原地直接更新文案，避免高频闪动）；形态切换才触发原地变形
  const nextRevision = sameToast ? (kindChanged ? current.revision + 1 : current.revision) : 0
  const prevSheenSeq = sameToast ? current.sheenSeq : 0
  const record = buildRecord(id, nextRevision, prevSheenSeq, message, { ...options, kind: nextKind })
  useToastStore.getState().setActive(record)
  if (record.kind !== 'progress' && record.durationMs > 0) {
    scheduleDismiss(id, record.durationMs)
  } else {
    clearTimer()
    timerRemainingMs = 0
  }
}

export function resetToastsForTest(): void {
  clearTimer()
  timerRemainingMs = 0
  useToastStore.setState({ active: null, paused: false, remainingMs: 0 })
}

function CountdownRing({
  durationMs,
  paused,
  resetKey,
}: {
  durationMs: number
  paused: boolean
  resetKey: string
}) {
  const [remaining, setRemaining] = useState(durationMs)
  const remainingRef = useRef(durationMs)
  const lastFrameRef = useRef<number | null>(null)

  useEffect(() => {
    remainingRef.current = durationMs
    setRemaining(durationMs)
    lastFrameRef.current = null
  }, [durationMs, resetKey])

  useEffect(() => {
    if (paused || durationMs <= 0) {
      lastFrameRef.current = null
      return
    }
    let rafId = 0
    const tick = (now: number) => {
      if (lastFrameRef.current !== null) {
        const dt = now - lastFrameRef.current
        remainingRef.current = Math.max(0, remainingRef.current - dt)
        setRemaining(remainingRef.current)
      }
      lastFrameRef.current = now
      if (remainingRef.current > 0) {
        rafId = requestAnimationFrame(tick)
      }
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [paused, durationMs, resetKey])

  const r = 9.5
  const circumference = 2 * Math.PI * r
  const ratio = durationMs > 0 ? Math.max(0, Math.min(1, remaining / durationMs)) : 0
  const dashOffset = circumference * (1 - ratio)
  const seconds = Math.max(1, Math.ceil(remaining / 1000))

  return (
    <span className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.05]">
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" className="-rotate-90">
        <circle
          cx="12"
          cy="12"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          className="text-foreground/15"
        />
        <circle
          cx="12"
          cy="12"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className="text-[var(--toast-accent-fg)]"
        />
      </svg>
      <span
        aria-hidden="true"
        className="absolute inset-0 flex items-center justify-center text-[10px] font-semibold text-foreground tabular-nums"
      >
        {seconds}
      </span>
    </span>
  )
}

function ToastIcon({ record, paused, reduce }: { record: ToastRecord; paused: boolean; reduce: boolean }) {
  if (record.kind === 'progress') {
    return (
      <span
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-[var(--toast-accent-bg)] text-[var(--toast-accent-fg)]"
        aria-hidden="true"
      >
        <LoaderCircle className={cn('size-3.5', !reduce && 'animate-spin')} />
      </span>
    )
  }

  if (record.kind === 'action') {
    return (
      <CountdownRing
        durationMs={record.durationMs}
        paused={paused}
        resetKey={`${record.id}-${record.revision}`}
      />
    )
  }

  if (record.tone === 'error') {
    return (
      <span
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-destructive/12 text-destructive"
        aria-hidden="true"
      >
        <CircleAlert className="size-3.5" />
      </span>
    )
  }

  if (record.tone === 'warning') {
    return (
      <span
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-warning/15 text-warning"
        aria-hidden="true"
      >
        <TriangleAlert className="size-3.5" />
      </span>
    )
  }

  return (
    <span
      className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-[var(--toast-accent-bg)] text-[var(--toast-accent-fg)]"
      aria-hidden="true"
    >
      <Check className="size-3.5" strokeWidth={2.5} />
    </span>
  )
}

function ToastCard({
  record,
  paused,
  reduce,
  toastElRef,
  onHoverChange,
  onFocusChange,
}: {
  record: ToastRecord
  paused: boolean
  reduce: boolean
  toastElRef: { current: HTMLDivElement | null }
  onHoverChange: (hovered: boolean) => void
  onFocusChange: (focused: boolean) => void
}) {
  const measureRef = useRef<HTMLDivElement | null>(null)
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null)

  // 量测内容自然宽度，驱动外框 380ms 宽度平滑变形；组件按 record.id 独立挂载，不跨气泡继承旧宽
  useLayoutEffect(() => {
    const el = measureRef.current
    if (!el) return
    const update = () => {
      const natural = Math.ceil(el.scrollWidth)
      if (natural <= 0) return
      const maxW = Math.max(160, window.innerWidth - 24)
      const next = Math.min(maxW, natural + 2)
      setMeasuredWidth((prev) => (prev === next ? prev : next))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [record.message, record.revision, record.kind])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch') return
    swipeStartRef.current = { x: event.clientX, y: event.clientY }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current
    if (!start) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (dy < -24 || Math.abs(dx) > 48) {
      swipeStartRef.current = null
      dismissToast(record.id)
    }
  }

  const onPointerUp = () => {
    swipeStartRef.current = null
  }

  const showClose = record.kind === 'action' || record.kind === 'result'
  const action = record.kind === 'action' || record.kind === 'result' ? record.action : undefined
  const hasTrailingControls = Boolean(action || showClose)

  return (
    <motion.div
      ref={toastElRef}
      role="status"
      data-test="toast"
      data-toast-kind={record.kind}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.96, filter: 'blur(8px)' }}
      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={
        reduce
          ? { opacity: 0, transition: { duration: REDUCED_FADE_S, ease: 'easeOut' } }
          : {
              opacity: 0,
              y: -6,
              filter: 'blur(6px)',
              transition: { duration: 0.22, ease: 'easeIn' },
            }
      }
      transition={
        reduce
          ? { duration: REDUCED_FADE_S, ease: 'easeOut' }
          : {
              duration: 0.5,
              ease: EASE_STANDARD,
              opacity: { duration: 0.34, ease: 'easeOut' },
            }
      }
      style={measuredWidth ? { width: measuredWidth } : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return
        onHoverChange(true)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'touch') return
        onHoverChange(false)
      }}
      onFocusCapture={() => onFocusChange(true)}
      onBlurCapture={(event) => {
        if (toastElRef.current?.contains(event.relatedTarget as Node | null)) return
        onFocusChange(false)
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      className="synova-toast pointer-events-auto relative h-10 max-w-[calc(100vw-24px)] overflow-hidden rounded-2xl text-foreground"
    >
      {record.sheenSeq > 0 && !reduce && (
        <span key={`sheen-${record.id}-${record.sheenSeq}`} className="synova-toast-sheen" aria-hidden="true" />
      )}

      <div
        ref={measureRef}
        className={cn(
          'relative flex h-full w-max max-w-[calc(100vw-26px)] items-center pl-2',
          hasTrailingControls ? 'pr-1.5' : 'pr-3.5'
        )}
      >
        <div className="relative mr-2 flex size-6 shrink-0 items-center justify-center">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={`${record.kind}-${'tone' in record ? record.tone : 'progress'}-${record.revision}`}
              initial={
                reduce
                  ? { opacity: 0 }
                  : record.revision > 0
                    ? { opacity: 0, scale: 0.5, rotate: -40, filter: 'blur(4px)' }
                    : false
              }
              animate={reduce ? { opacity: 1 } : { opacity: 1, scale: 1, rotate: 0, filter: 'blur(0px)' }}
              exit={
                reduce
                  ? { opacity: 0, transition: { duration: REDUCED_FADE_S } }
                  : {
                      opacity: 0,
                      scale: 0.5,
                      filter: 'blur(4px)',
                      transition: { duration: 0.18, ease: 'easeIn' },
                    }
              }
              transition={reduce ? { duration: REDUCED_FADE_S } : { duration: 0.32, ease: EASE_DRAWER }}
              className="inline-flex size-6 items-center justify-center"
            >
              <ToastIcon record={record} paused={paused} reduce={reduce} />
            </motion.div>
          </AnimatePresence>
        </div>

        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={`body-${record.revision}`}
            initial={
              reduce ? { opacity: 0 } : record.revision > 0 ? { opacity: 0, y: 5, filter: 'blur(4px)' } : false
            }
            animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: REDUCED_FADE_S } }
                : {
                    opacity: 0,
                    y: -5,
                    filter: 'blur(4px)',
                    transition: { duration: 0.18, ease: 'easeIn' },
                  }
            }
            transition={
              reduce
                ? { duration: REDUCED_FADE_S }
                : { delay: record.revision > 0 ? 0.1 : 0, duration: 0.3, ease: EASE_STANDARD }
            }
            className="flex min-w-0 items-center"
          >
            <span className="truncate text-sm leading-5 font-normal text-foreground">{record.message}</span>

            {hasTrailingControls && (
              <div className="ml-2 flex shrink-0 items-center gap-0.5">
                {action && (
                  <button
                    type="button"
                    data-test={action.testId ?? 'toast-action'}
                    onClick={() => {
                      const closeOnClick = action.closeOnClick ?? true
                      const handler = action.onClick
                      if (closeOnClick) dismissToast(record.id)
                      void handler()
                    }}
                    className="inline-flex h-7 shrink-0 items-center rounded-[10px] px-2.5 text-sm leading-5 font-medium text-[var(--toast-accent-fg)] transition-colors outline-none hover:bg-[var(--toast-accent-hover)] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {action.label}
                  </button>
                )}
                {showClose && (
                  <button
                    type="button"
                    aria-label="关闭提示"
                    data-test="toast-close"
                    onClick={() => dismissToast(record.id)}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.div>
  )
}

export function ToastHost() {
  const active = useToastStore((state) => state.active)
  const paused = useToastStore((state) => state.paused)
  const reduce = useReducedMotion() ?? false

  const toastElRef = useRef<HTMLDivElement | null>(null)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)

  const syncPause = () => {
    const nextPaused = hoveredRef.current || focusedRef.current
    const prevPaused = useToastStore.getState().paused
    if (nextPaused === prevPaused) return
    useToastStore.getState().setPaused(nextPaused)
    if (nextPaused) pauseTimer()
    else resumeTimer()
  }

  // 清理旧气泡卸载时的悬停/聚焦状态
  useEffect(() => {
    if (!active) {
      hoveredRef.current = false
      focusedRef.current = false
    }
  }, [active])

  // 键盘 Esc 关闭：焦点在气泡内或存在可关闭/可操作气泡时，在 window 捕获阶段关闭（弹窗打开时让位）
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"]')) return
      const insideToast = Boolean(toastElRef.current?.contains(document.activeElement))
      if (!insideToast && active.kind !== 'action' && active.kind !== 'result') return
      event.stopPropagation()
      dismissToast(active.id)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active])

  return (
    <Portal>
      <div
        className="synova-toast-host pointer-events-none fixed inset-x-0 top-[68px] z-[90] flex justify-center px-3 max-md:top-[calc(68px+env(safe-area-inset-top,0px))]"
        aria-live="polite"
        aria-atomic="true"
      >
        <AnimatePresence mode="wait" initial={false}>
          {active && (
            <ToastCard
              key={active.id}
              record={active}
              paused={paused}
              reduce={reduce}
              toastElRef={toastElRef}
              onHoverChange={(hovered) => {
                hoveredRef.current = hovered
                syncPause()
              }}
              onFocusChange={(focused) => {
                focusedRef.current = focused
                syncPause()
              }}
            />
          )}
        </AnimatePresence>
      </div>
    </Portal>
  )
}
