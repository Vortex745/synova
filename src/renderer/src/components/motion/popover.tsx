import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import { claimOverlay, originFor, Portal, towardOffset, useDismiss, useFloating, type Align, type Side } from './overlay'

// Popover：只保留生产用到的两种触发（hover / click）。悬停预览是记忆按钮的唯一用法，
// 需要「移入面板不关闭」的短宽限期；点击触发保留给未来的可交互浮层。
// 入场同 2f：从触发侧 4px 内移并 scale(0.97)，140ms fast-in，透明度 100ms，无回弹。

interface PopoverContextValue {
  open: boolean
  setOpen: (open: boolean) => void
  anchorRef: React.RefObject<HTMLElement | null>
  setAnchor: (element: HTMLElement | null) => void
  trigger: 'click' | 'hover'
  cancelClose: () => void
  scheduleClose: () => void
}

const PopoverContext = createContext<PopoverContextValue | null>(null)

function usePopover(component: string): PopoverContextValue {
  const context = useContext(PopoverContext)
  if (!context) throw new Error(`${component} 必须包在 <Popover> 内`)
  return context
}

export interface PopoverProps {
  children: ReactNode
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  trigger?: 'click' | 'hover'
  side?: Side
  align?: Align
  sideOffset?: number
  className?: string
}

const CLOSE_DELAY = 140

export function Popover({
  children,
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  trigger = 'click',
  side = 'bottom',
  align = 'center',
  sideOffset = 8,
  className,
}: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen)
  const open = controlled ?? uncontrolled
  const anchorRef = useRef<HTMLElement | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const setOpen = useCallback(
    (next: boolean) => {
      if (next) {
        if (closeTimer.current) clearTimeout(closeTimer.current)
        closeTimer.current = null
      }
      if (controlled === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange]
  )
  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])
  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY)
  }, [cancelClose, setOpen])
  useEffect(() => cancelClose, [cancelClose])
  useEffect(() => (open ? claimOverlay(() => setOpen(false)) : undefined), [open, setOpen])
  return (
    <PopoverContext.Provider
      value={{
        open,
        setOpen,
        anchorRef,
        setAnchor: (element) => {
          anchorRef.current = element
        },
        trigger,
        cancelClose,
        scheduleClose,
      }}
    >
      <PopoverShell side={side} align={align} sideOffset={sideOffset} className={className}>
        {children}
      </PopoverShell>
    </PopoverContext.Provider>
  )
}

// 位置只影响 Content，但把 wrapper 保持为 inline-flex，避免改变触发器布局
function PopoverShell({ children }: { children: ReactNode; side: Side; align: Align; sideOffset: number; className?: string }) {
  return <>{children}</>
}

export interface PopoverTriggerProps {
  children: ReactNode
}

type TriggerProps = Record<string, unknown> & {
  ref?: React.Ref<HTMLElement>
  onClick?: (event: React.MouseEvent) => void
  onPointerEnter?: (event: React.PointerEvent) => void
  onPointerLeave?: (event: React.PointerEvent) => void
}

export function PopoverTrigger({ children }: PopoverTriggerProps) {
  const context = usePopover('PopoverTrigger')
  if (!isValidElement(children)) return <>{children}</>
  const child = children as ReactElement<TriggerProps>
  const hover = context.trigger === 'hover'
  return cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      context.setAnchor(node)
    },
    'aria-expanded': context.open,
    'data-state': context.open ? 'open' : 'closed',
    onClick: (event: React.MouseEvent) => {
      child.props.onClick?.(event)
      if (!hover) context.setOpen(!context.open)
    },
    onPointerEnter: (event: React.PointerEvent) => {
      child.props.onPointerEnter?.(event)
      if (hover) context.setOpen(true)
    },
    onPointerLeave: (event: React.PointerEvent) => {
      child.props.onPointerLeave?.(event)
      if (hover) context.scheduleClose()
    },
  })
}

export interface PopoverContentProps {
  children: ReactNode
  side?: Side
  align?: Align
  sideOffset?: number
  className?: string
}

export function PopoverContent({ children, side = 'bottom', align = 'center', sideOffset = 8, className }: PopoverContentProps) {
  const context = usePopover('PopoverContent')
  const panelRef = useRef<HTMLDivElement | null>(null)
  const floating = useFloating(context.open, context.anchorRef, panelRef, { side, align, sideOffset })
  useDismiss(context.open && context.trigger === 'click', () => context.setOpen(false), context.anchorRef, panelRef)
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const [nonce, setNonce] = useState(0)
  useMotionReplay('tooltip', () => setNonce((value) => value + 1))

  const enterMs = effectiveMs('tooltip', tokens.tooltip.duration, tokens)
  const opacityMs = effectiveMs('tooltip', 100, tokens)
  const exitMs = effectiveMs('tooltip', 120, tokens)
  const offset = towardOffset(floating.placement, tokens.tooltip.offset)
  const origin = originFor(floating.placement)

  return (
    <Portal>
      <AnimatePresence>
        {context.open ? (
          <PresenceGate key="popover">
            {({ gate }) => (
              <motion.div
                key={`popover-${nonce}`}
                {...gate}
                ref={panelRef}
                style={{ ...gate.style, ...floating.style, transformOrigin: origin }}
                onPointerEnter={context.trigger === 'hover' ? context.cancelClose : undefined}
                onPointerLeave={context.trigger === 'hover' ? context.scheduleClose : undefined}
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
                className={`fixed z-50 rounded-2xl border border-border bg-popover/90 p-3 text-sm text-foreground shadow-xl backdrop-blur-xl ${className ?? ''}`}
              >
                {children}
              </motion.div>
            )}
          </PresenceGate>
        ) : null}
      </AnimatePresence>
    </Portal>
  )
}
