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
import { Check } from 'lucide-react'
import { EASE_EXIT, EASE_STANDARD } from '@/lib/ease'
import { useEdgeFade } from '@/lib/hooks/use-edge-fade'
import { effectiveMs, menuEase, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { PresenceGate } from '@/lib/presence-gate'
import { cn } from '@/lib/utils'
import { claimOverlay, menuStart, originFor, Portal, useDismiss, useFloating, type Align, type Side } from './overlay'
import { Tooltip } from './tooltip'

// DropdownMenu：保持既有导出面（Trigger/Content/Item/RadioGroup/RadioItem），
// 支持受控 open、side/align/sideOffset、键盘上下移动与 Home/End、Esc/外部点击关闭、
// menuitemradio 的 aria-checked 与 closeOnSelect。去掉未使用的 Sub/Checkbox/Label 分支。
// 入场 2a：原点在最近触发角的角点，从触发侧 6px、沿展开轴 squash 到 0.86，360ms 回弹曲线。

interface MenuContextValue {
  open: boolean
  setOpen: (open: boolean) => void
  anchorRef: React.RefObject<HTMLElement | null>
  setAnchor: (element: HTMLElement | null) => void
}

const MenuContext = createContext<MenuContextValue | null>(null)
const RadioGroupContext = createContext<{ value: string; onValueChange?: (value: string) => void } | null>(null)

function useMenu(component: string): MenuContextValue {
  const context = useContext(MenuContext)
  if (!context) throw new Error(`${component} 必须包在 <DropdownMenu> 内`)
  return context
}

export interface DropdownMenuProps {
  children: ReactNode
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
}

export function DropdownMenu({ children, open: controlled, defaultOpen = false, onOpenChange }: DropdownMenuProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen)
  const open = controlled ?? uncontrolled
  const anchorRef = useRef<HTMLElement | null>(null)
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlled === undefined) setUncontrolled(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange]
  )
  useEffect(() => (open ? claimOverlay(() => setOpen(false)) : undefined), [open, setOpen])
  return (
    <MenuContext.Provider
      value={{
        open,
        setOpen,
        anchorRef,
        setAnchor: (element) => {
          anchorRef.current = element
        },
      }}
    >
      {children}
    </MenuContext.Provider>
  )
}

export interface DropdownMenuTriggerProps {
  children: ReactNode
  disabled?: boolean
}

type TriggerProps = Record<string, unknown> & {
  ref?: React.Ref<HTMLElement>
  onClick?: (event: React.MouseEvent) => void
  onKeyDown?: (event: React.KeyboardEvent) => void
}

export function DropdownMenuTrigger({ children, disabled }: DropdownMenuTriggerProps) {
  const context = useMenu('DropdownMenuTrigger')
  if (!isValidElement(children)) return <>{children}</>
  const child = children as ReactElement<TriggerProps>
  return cloneElement(child, {
    ref: (node: HTMLElement | null) => {
      context.setAnchor(node)
    },
    'aria-haspopup': 'menu',
    'aria-expanded': context.open,
    'data-state': context.open ? 'open' : 'closed',
    onClick: (event: React.MouseEvent) => {
      child.props.onClick?.(event)
      if (disabled) return
      context.setOpen(!context.open)
    },
    onKeyDown: (event: React.KeyboardEvent) => {
      child.props.onKeyDown?.(event)
      if (disabled) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        context.setOpen(true)
      }
    },
  })
}

export interface DropdownMenuContentProps {
  children: ReactNode
  side?: Side
  align?: Align
  sideOffset?: number
  className?: string
}

export function DropdownMenuContent({ children, side = 'bottom', align = 'center', sideOffset = 6, className }: DropdownMenuContentProps) {
  const context = useMenu('DropdownMenuContent')
  const panelRef = useRef<HTMLDivElement | null>(null)
  const floating = useFloating(context.open, context.anchorRef, panelRef, { side, align, sideOffset })
  useDismiss(context.open, () => context.setOpen(false), context.anchorRef, panelRef)
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const [nonce, setNonce] = useState(0)
  useMotionReplay('menu', () => setNonce((value) => value + 1))

  useEffect(() => {
    if (!context.open) return
    const panel = panelRef.current
    const selected = panel?.querySelector<HTMLElement>(
      '[role="menuitemradio"][aria-checked="true"]:not([aria-disabled="true"])',
    )
    const first = panel?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')
    ;(selected ?? first)?.focus()
  }, [context.open])

  // overlay 的 useDismiss 在 document 捕获阶段拦下 Esc 并 stopPropagation，
  // 菜单项卸载前先把焦点还给触发器，避免焦点掉到 body。window 捕获更早触发。
  useEffect(() => {
    if (!context.open) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') context.anchorRef.current?.focus()
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [context.open, context.anchorRef])

  const enterMs = effectiveMs('menu', tokens.menu.duration, tokens)
  const opacityMs = effectiveMs('menu', 170, tokens)
  const exitMs = effectiveMs('menu', 150, tokens)
  const start = menuStart(floating.placement, tokens.menu.offset, tokens.menu.squash, 0.96)
  const origin = originFor(floating.placement)
  const enterEase = menuEase('menu', tokens)

  return (
    <Portal>
      <AnimatePresence>
        {context.open ? (
          <PresenceGate key="menu">
            {({ gate }) => (
              <motion.div
                key={`menu-${nonce}`}
                {...gate}
                ref={panelRef}
                role="menu"
                data-state="open"
                style={{ ...gate.style, ...floating.style, transformOrigin: origin }}
                initial={
                  reduce
                    ? { opacity: 0 }
                    : { opacity: 0, x: start.x, y: start.y, scaleX: start.scaleX, scaleY: start.scaleY }
                }
                animate={reduce ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scaleX: 1, scaleY: 1 }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: exitMs / 1000, ease: 'easeIn' } }
                    : {
                        opacity: 0,
                        x: start.x * 0.5,
                        y: start.y * 0.5,
                        scaleX: 0.98,
                        scaleY: 0.98,
                        transition: { duration: exitMs / 1000, ease: EASE_EXIT },
                      }
                }
                transition={{
                  x: { duration: enterMs / 1000, ease: enterEase },
                  y: { duration: enterMs / 1000, ease: enterEase },
                  scaleX: { duration: enterMs / 1000, ease: enterEase },
                  scaleY: { duration: enterMs / 1000, ease: enterEase },
                  opacity: { duration: opacityMs / 1000, ease: EASE_STANDARD },
                }}
                onKeyDown={(event) => {
                  const panel = panelRef.current
                  if (!panel) return
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    context.setOpen(false)
                    context.anchorRef.current?.focus()
                    return
                  }
                  if (event.key === 'Tab') {
                    context.setOpen(false)
                    return
                  }
                  const items = Array.from(panel.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])'))
                  if (items.length === 0) return
                  const index = items.indexOf(document.activeElement as HTMLElement)
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    items[(index + 1 + items.length) % items.length]?.focus()
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    items[(index - 1 + items.length) % items.length]?.focus()
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    items[0]?.focus()
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    items[items.length - 1]?.focus()
                  }
                }}
                className={cn(
                  'scrollbar-hide fixed z-50 max-h-[min(24rem,calc(100dvh-2rem))] min-w-40 overflow-y-auto rounded-xl border border-border bg-card p-1 text-sm text-foreground shadow-lg',
                  className,
                )}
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

export interface DropdownMenuItemProps {
  children: ReactNode
  onSelect?: () => void
  disabled?: boolean
  className?: string
  textValue?: string
  closeOnSelect?: boolean
  'data-test'?: string
}

export function DropdownMenuItem({
  children,
  onSelect,
  disabled,
  className,
  textValue,
  closeOnSelect = true,
  'data-test': dataTest,
}: DropdownMenuItemProps) {
  const context = useMenu('DropdownMenuItem')
  return (
    <MenuRow
      role="menuitem"
      disabled={disabled}
      className={className}
      textValue={textValue}
      dataTest={dataTest}
      onActivate={() => {
        if (disabled) return
        onSelect?.()
        if (closeOnSelect) {
          context.setOpen(false)
          context.anchorRef.current?.focus()
        }
      }}
    >
      {children}
    </MenuRow>
  )
}

export interface DropdownMenuRadioGroupProps {
  children: ReactNode
  value: string
  onValueChange?: (value: string) => void
}

export function DropdownMenuRadioGroup({ children, value, onValueChange }: DropdownMenuRadioGroupProps) {
  return <RadioGroupContext.Provider value={{ value, onValueChange }}>{children}</RadioGroupContext.Provider>
}

export interface DropdownMenuRadioItemProps {
  children: ReactNode
  value: string
  disabled?: boolean
  className?: string
  textValue?: string
  closeOnSelect?: boolean
  'data-test'?: string
}

export function DropdownMenuRadioItem({
  children,
  value,
  disabled,
  className,
  textValue,
  closeOnSelect = false,
  'data-test': dataTest,
}: DropdownMenuRadioItemProps) {
  const context = useMenu('DropdownMenuRadioItem')
  const group = useContext(RadioGroupContext)
  const checked = group?.value === value
  return (
    <MenuRow
      role="menuitemradio"
      ariaChecked={checked}
      disabled={disabled}
      className={className}
      textValue={textValue}
      dataTest={dataTest}
      onActivate={() => {
        if (disabled) return
        group?.onValueChange?.(value)
        if (closeOnSelect) {
          context.setOpen(false)
          context.anchorRef.current?.focus()
        }
      }}
    >
      {children}
    </MenuRow>
  )
}

function MenuRow({
  children,
  role,
  disabled,
  className,
  ariaChecked,
  textValue,
  dataTest,
  onActivate,
}: {
  children: ReactNode
  role: 'menuitem' | 'menuitemradio'
  disabled?: boolean
  className?: string
  ariaChecked?: boolean
  textValue?: string
  dataTest?: string
  onActivate: () => void
}) {
  const text = textValue ?? (typeof children === 'string' ? children : '')
  const fade = useEdgeFade<HTMLSpanElement>('x', [text])
  // 只在文字真的被裁时启用全文 Tooltip；始终包裹并传 disabled，避免条件包裹重挂 DOM。
  return (
    <Tooltip content={text} side="top" align="start" claim={false} disabled={!fade.edges.more || !text}>
      <button
        type="button"
        role={role}
        aria-checked={ariaChecked}
        aria-disabled={disabled || undefined}
        data-test={dataTest}
        tabIndex={disabled ? -1 : 0}
        onClick={onActivate}
        className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm outline-none transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring ${disabled ? 'pointer-events-none opacity-40' : ''} ${className ?? ''}`}
      >
        <span ref={fade.ref} style={fade.style} className="block min-w-0 flex-1 overflow-hidden whitespace-nowrap">
          {children}
        </span>
        {role === 'menuitemradio' && (
          <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
            {ariaChecked ? <Check className="size-3.5" /> : null}
          </span>
        )}
      </button>
    </Tooltip>
  )
}
