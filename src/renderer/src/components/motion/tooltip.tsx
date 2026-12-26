import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import { claimOverlay, originFor, Portal, sideOf, towardOffset, useDismiss, useFloating, type Align, type Side } from './overlay'

// Tooltip：兼容两种既有用法。
// 1) 复合：<Tooltip><TooltipTrigger asChild><Button/></TooltipTrigger><TooltipContent side="bottom">…</TooltipContent></Tooltip>
// 2) 简写：<Tooltip content="复制" side="top"><button/></Tooltip>
// 行为：悬停 350ms 后显示，键盘聚焦立即显示；同一列表里已显示过一个后，移到下一个立即显示；
// 触屏长按 450ms 显示。Esc 与外部点击关闭，同一时刻只开一个。箭头指向触发元素，浮层贴近文本并保持视口内。
// 入场 2f：从触发侧 4px 内移并 scale(0.97)，140ms fast-in，透明度 100ms，无回弹；退场更快。

interface TooltipContextValue {
  open: boolean
  setOpen: (open: boolean) => void
  show: (immediate?: boolean) => void
  hide: () => void
  anchorRef: React.RefObject<HTMLElement | null>
  setAnchor: (element: HTMLElement | null) => void
  describedBy: string
}

const TooltipContext = createContext<TooltipContextValue | null>(null)

function useTooltip(component: string): TooltipContextValue {
  const context = useContext(TooltipContext)
  if (!context) throw new Error(`${component} 必须包在 <Tooltip> 内`)
  return context
}

export interface TooltipProps {
  children: ReactNode
  content?: ReactNode
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  side?: Side
  align?: Align
  disabled?: boolean
  /** False for tooltips inside menus so showing one never closes its parent overlay. Default: true */
  claim?: boolean
  className?: string
}

const SHOW_DELAY = 350
const HIDE_DELAY = 90
const WARM_MS = 700
const LONG_PRESS_MS = 450
const TOUCH_MOVE_TOLERANCE = 10

// 最近一次真正显示过 tooltip 的时刻：列表内连续查看时，下一个直接显示。
let lastShownAt = 0

type TriggerProps = Record<string, unknown> & {
  ref?: React.Ref<HTMLElement>
  onPointerEnter?: (event: React.PointerEvent) => void
  onPointerLeave?: (event: React.PointerEvent) => void
  onFocus?: (event: React.FocusEvent<HTMLElement>) => void
  onBlur?: (event: React.FocusEvent<HTMLElement>) => void
  onTouchStart?: (event: React.TouchEvent<HTMLElement>) => void
  onTouchMove?: (event: React.TouchEvent<HTMLElement>) => void
  onTouchEnd?: (event: React.TouchEvent<HTMLElement>) => void
  onTouchCancel?: (event: React.TouchEvent<HTMLElement>) => void
  onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void
}

function isFocusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

export function Tooltip({ children, content, open: controlled, defaultOpen = false, onOpenChange, side = 'top', align = 'center', disabled, claim = true, className }: TooltipProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen)
  const open = controlled ?? uncontrolled
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlled === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange]
  )
  const anchorRef = useRef<HTMLElement | null>(null)
  const describedBy = useId()
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  const longPressed = useRef(false)

  const clearTimers = useCallback(() => {
    if (showTimer.current) clearTimeout(showTimer.current)
    if (hideTimer.current) clearTimeout(hideTimer.current)
    if (touchTimer.current) clearTimeout(touchTimer.current)
    showTimer.current = null
    hideTimer.current = null
    touchTimer.current = null
  }, [])

  const reveal = useCallback(() => {
    lastShownAt = Date.now()
    setOpen(true)
  }, [setOpen])

  const show = useCallback(
    (immediate = false) => {
      if (disabled) return
      clearTimers()
      if (immediate || Date.now() - lastShownAt < WARM_MS) {
        reveal()
        return
      }
      showTimer.current = setTimeout(reveal, SHOW_DELAY)
    },
    [disabled, clearTimers, reveal]
  )

  const hide = useCallback(() => {
    if (touchTimer.current) clearTimeout(touchTimer.current)
    touchTimer.current = null
    if (showTimer.current) clearTimeout(showTimer.current)
    showTimer.current = null
    if (hideTimer.current) clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setOpen(false), HIDE_DELAY)
  }, [setOpen])

  useEffect(() => clearTimers, [clearTimers])
  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open, setOpen])
  // 截断文本常嵌在整行按钮/链接里：键盘聚焦整行时也让它的 tooltip 立即出现。
  useEffect(() => {
    if (content === undefined) return
    const anchor = anchorRef.current
    const host = anchor?.closest<HTMLElement>('button,a,[role="button"],[role="tab"]')
    if (!host || host === anchor) return
    const onFocus = () => {
      // 一行里可能有多段截断文本（标题 + 工具名）：整行聚焦时只弹最靠前的那一个。
      const first = host.querySelector<HTMLElement>('[data-tooltip-trigger="on"]')
      if (first && first !== anchor) return
      show(true)
    }
    const onBlur = () => hide()
    host.addEventListener('focus', onFocus)
    host.addEventListener('blur', onBlur)
    return () => {
      host.removeEventListener('focus', onFocus)
      host.removeEventListener('blur', onBlur)
    }
  }, [content, show, hide])
  useEffect(() => (open && claim ? claimOverlay(() => setOpen(false)) : undefined), [open, claim, setOpen])
  useDismiss(open, () => setOpen(false), anchorRef, useRef<HTMLElement | null>(null))

  const context: TooltipContextValue = {
    open,
    setOpen,
    show,
    hide,
    anchorRef,
    setAnchor: (element) => {
      anchorRef.current = element
    },
    describedBy,
  }

  const touchHandlers = {
    onTouchStart: (event: React.TouchEvent<HTMLElement>) => {
      if (disabled) return
      const touch = event.touches[0]
      if (!touch) return
      touchStart.current = { x: touch.clientX, y: touch.clientY }
      longPressed.current = false
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = setTimeout(() => {
        touchTimer.current = null
        longPressed.current = true
        reveal()
      }, LONG_PRESS_MS)
    },
    onTouchMove: (event: React.TouchEvent<HTMLElement>) => {
      const start = touchStart.current
      const touch = event.touches[0]
      if (!start || !touch || longPressed.current) return
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TOUCH_MOVE_TOLERANCE) {
        if (touchTimer.current) clearTimeout(touchTimer.current)
        touchTimer.current = null
      }
    },
    onTouchEnd: () => {
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = null
      touchStart.current = null
      if (longPressed.current) {
        longPressed.current = false
        if (hideTimer.current) clearTimeout(hideTimer.current)
        hideTimer.current = setTimeout(() => setOpen(false), 1400)
      }
    },
    onTouchCancel: () => {
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = null
      touchStart.current = null
      if (longPressed.current) {
        longPressed.current = false
        setOpen(false)
      }
    },
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      if (longPressed.current) event.preventDefault()
    },
  }

  if (content !== undefined) {
    const child = children as ReactElement<TriggerProps> | null
    const trigger = isValidElement(children) && child
      ? cloneElement(child, {
          ref: (node: HTMLElement | null) => {
            anchorRef.current = node
          },
          onPointerEnter: (event: React.PointerEvent) => {
            child.props.onPointerEnter?.(event)
            show(false)
          },
          onPointerLeave: (event: React.PointerEvent) => {
            child.props.onPointerLeave?.(event)
            hide()
          },
          onFocus: (event: React.FocusEvent<HTMLElement>) => {
            child.props.onFocus?.(event)
            show(isFocusVisible(event.currentTarget))
          },
          onBlur: (event: React.FocusEvent<HTMLElement>) => {
            child.props.onBlur?.(event)
            hide()
          },
          ...touchHandlers,
          'data-tooltip-trigger': disabled ? 'off' : 'on',
          'aria-describedby': open ? describedBy : undefined,
        })
      : children
    return (
      <TooltipContext.Provider value={context}>
        {trigger}
        <TooltipPanel open={open} side={side} align={align} className={className} describedBy={describedBy} onEnter={clearTimers} onLeave={hide}>
          {content}
        </TooltipPanel>
      </TooltipContext.Provider>
    )
  }

  return <TooltipContext.Provider value={context}>{children}</TooltipContext.Provider>
}

export interface TooltipTriggerProps {
  children: ReactNode
  asChild?: boolean
}

export function TooltipTrigger({ children }: TooltipTriggerProps) {
  const context = useTooltip('TooltipTrigger')
  if (!isValidElement(children)) return <>{children}</>
  const child = children as ReactElement<TriggerProps>
  const touchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  const longPressed = useRef(false)
  const touchHandlers = {
    onTouchStart: (event: React.TouchEvent<HTMLElement>) => {
      child.props.onTouchStart?.(event)
      const touch = event.touches[0]
      if (!touch) return
      touchStart.current = { x: touch.clientX, y: touch.clientY }
      longPressed.current = false
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = setTimeout(() => {
        touchTimer.current = null
        longPressed.current = true
        context.setOpen(true)
      }, LONG_PRESS_MS)
    },
    onTouchMove: (event: React.TouchEvent<HTMLElement>) => {
      child.props.onTouchMove?.(event)
      const start = touchStart.current
      const touch = event.touches[0]
      if (!start || !touch || longPressed.current) return
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TOUCH_MOVE_TOLERANCE) {
        if (touchTimer.current) clearTimeout(touchTimer.current)
        touchTimer.current = null
      }
    },
    onTouchEnd: (event: React.TouchEvent<HTMLElement>) => {
      child.props.onTouchEnd?.(event)
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = null
      touchStart.current = null
      if (longPressed.current) {
        longPressed.current = false
        window.setTimeout(() => context.setOpen(false), 1400)
      }
    },
    onTouchCancel: (event: React.TouchEvent<HTMLElement>) => {
      child.props.onTouchCancel?.(event)
      if (touchTimer.current) clearTimeout(touchTimer.current)
      touchTimer.current = null
      touchStart.current = null
      if (longPressed.current) {
        longPressed.current = false
        context.setOpen(false)
      }
    },
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      child.props.onContextMenu?.(event)
      if (longPressed.current) event.preventDefault()
    },
  }
  return cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      context.setAnchor(node)
    },
    onPointerEnter: (event: React.PointerEvent) => {
      child.props.onPointerEnter?.(event)
      context.show()
    },
    onPointerLeave: (event: React.PointerEvent) => {
      child.props.onPointerLeave?.(event)
      context.hide()
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      child.props.onFocus?.(event)
      context.show(isFocusVisible(event.currentTarget))
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      child.props.onBlur?.(event)
      context.hide()
    },
    ...touchHandlers,
    'aria-describedby': context.open ? context.describedBy : undefined,
  })
}

export interface TooltipContentProps {
  children: ReactNode
  side?: Side
  align?: Align
  sideOffset?: number
  className?: string
}

export function TooltipContent({ children, side = 'top', align = 'center', sideOffset = 6, className }: TooltipContentProps) {
  const context = useTooltip('TooltipContent')
  return (
    <TooltipPanel open={context.open} side={side} align={align} sideOffset={sideOffset} className={className} describedBy={context.describedBy}>
      {children}
    </TooltipPanel>
  )
}

function TooltipPanel({
  open,
  children,
  side,
  align,
  sideOffset = 6,
  className,
  describedBy,
  onEnter,
  onLeave,
}: {
  open: boolean
  children: ReactNode
  side: Side
  align: Align
  sideOffset?: number
  className?: string
  describedBy?: string
  onEnter?: () => void
  onLeave?: () => void
}) {
  const context = useTooltip('TooltipPanel')
  const panelRef = useRef<HTMLDivElement | null>(null)
  const floating = useFloating(open, context.anchorRef, panelRef, { side, align, sideOffset })
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const [nonce, setNonce] = useState(0)
  useMotionReplay('tooltip', () => setNonce((value) => value + 1))
  const [arrow, setArrow] = useState<{ left?: number; top?: number }>({})

  useLayoutEffect(() => {
    if (!open) return
    const panel = panelRef.current
    const anchorRect = floating.anchorRect
    if (!panel || !anchorRect || !floating.placement) return
    const panelRect = panel.getBoundingClientRect()
    const placed = sideOf(floating.placement)
    if (placed === 'top' || placed === 'bottom') {
      const center = anchorRect.left + anchorRect.width / 2 - panelRect.left
      setArrow({ left: Math.max(10, Math.min(panelRect.width - 10, center)) })
    } else {
      const center = anchorRect.top + anchorRect.height / 2 - panelRect.top
      setArrow({ top: Math.max(10, Math.min(panelRect.height - 10, center)) })
    }
  }, [open, floating.placement, floating.anchorRect, floating.style])

  const enterMs = effectiveMs('tooltip', tokens.tooltip.duration, tokens)
  const opacityMs = effectiveMs('tooltip', 100, tokens)
  const exitMs = effectiveMs('tooltip', 120, tokens)
  const offset = towardOffset(floating.placement, tokens.tooltip.offset)
  const origin = originFor(floating.placement)
  const placed = sideOf(floating.placement)
  const arrowSideClass =
    placed === 'top'
      ? 'bottom-[-4px] border-r border-b'
      : placed === 'bottom'
        ? 'top-[-4px] border-l border-t'
        : placed === 'left'
          ? 'right-[-4px] border-t border-r'
          : 'left-[-4px] border-b border-l'

  return (
    <Portal>
      <AnimatePresence>
        {open ? (
          <PresenceGate key="tooltip">
            {({ gate, isPresent }) => (
              <motion.div
                key={`tooltip-${nonce}`}
                {...gate}
                ref={panelRef}
                id={describedBy}
                role="tooltip"
                style={{ ...gate.style, ...floating.style, transformOrigin: origin }}
                onPointerEnter={onEnter}
                onPointerLeave={onLeave}
                data-state={isPresent ? 'open' : 'closed'}
                data-placement={floating.placement ?? undefined}
                initial={reduce ? { opacity: 0 } : { opacity: 0, x: offset.x, y: offset.y, scale: 0.97 }}
                animate={reduce ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scale: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: exitMs / 1000, ease: 'easeIn' } }
                    : {
                        opacity: 0,
                        x: offset.x * 0.5,
                        y: offset.y * 0.5,
                        scale: 0.98,
                        transition: { duration: exitMs / 1000, ease: EASE_EXIT },
                      }
                }
                transition={{
                  x: { duration: enterMs / 1000, ease: EASE_ENTER },
                  y: { duration: enterMs / 1000, ease: EASE_ENTER },
                  scale: { duration: enterMs / 1000, ease: EASE_ENTER },
                  opacity: { duration: opacityMs / 1000, ease: 'easeOut' },
                }}
                className={`fixed z-50 max-w-64 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-foreground shadow-md [overflow-wrap:anywhere] ${className ?? ''}`}
              >
                {children}
                {(arrow.left !== undefined || arrow.top !== undefined) && (
                  <span
                    aria-hidden="true"
                    data-tooltip-arrow=""
                    className={`pointer-events-none absolute size-2 rotate-45 border-border bg-card ${arrowSideClass}`}
                    style={arrow.left !== undefined ? { left: arrow.left - 4 } : { top: (arrow.top ?? 8) - 4 }}
                  />
                )}
              </motion.div>
            )}
          </PresenceGate>
        ) : null}
      </AnimatePresence>
    </Portal>
  )
}
