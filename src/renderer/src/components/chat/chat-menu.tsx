// 长按菜单：在气泡下方、发送者一侧弹出。浮层用 beUI 唯一投影 + 圆角 16px + p-2，
// 进入 180ms ease-out（transform/opacity），离开 120ms。经 App 级单例 host 挂 body portal——
// 删除时气泡行整体卸载，菜单的离场动画不受影响（openBubbleMenu/closeBubbleMenu 是模块级开关）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import { prefersReducedMotion } from '@/lib/chat-spring'
import { EASE_ENTER_CSS, EASE_EXIT_CSS } from '@/lib/ease'
import { effectiveMs, getMotionTokens, menuEaseCss, useMotionReplay } from '@/lib/motion-tokens'
import { cn } from '@/lib/utils'

export interface BubbleMenuItem {
  key: string
  icon: LucideIcon
  label: string
  danger?: boolean
  onClick: () => void
}

interface ActiveMenu {
  anchor: DOMRect
  side: 'left' | 'right'
  items: BubbleMenuItem[]
  onClosed?: () => void
}

let active: ActiveMenu | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const l of listeners) l()
}

export function openBubbleMenu(menu: ActiveMenu): void {
  active?.onClosed?.()
  active = menu
  notify()
}

export function closeBubbleMenu(): void {
  if (!active) return
  const { onClosed } = active
  active = null
  notify()
  onClosed?.()
}

export function isMenuOpen(): boolean {
  return active !== null
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// App 树里挂一次；菜单开着时整线程变暗，按住的气泡带 chat-pressed 豁免
export function BubbleMenuHost() {
  const menu = useSyncExternalStore(subscribe, () => active)
  useEffect(() => {
    if (!menu) return
    const thread = document.querySelector('.chat-thread')
    thread?.classList.add('chat-dimming')
    return () => {
      thread?.classList.remove('chat-dimming')
    }
  }, [menu])
  if (!menu) return null
  return <BubbleMenu anchor={menu.anchor} side={menu.side} items={menu.items} onClosed={closeBubbleMenu} />
}

function BubbleMenu({
  anchor,
  side,
  items,
  onClosed,
}: {
  anchor: DOMRect
  side: 'left' | 'right'
  items: BubbleMenuItem[]
  onClosed: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const finishedRef = useRef(false)
  const enterAnimRef = useRef<Animation[]>([])
  const exitAnimRef = useRef<Animation | null>(null)
  const onClosedRef = useRef(onClosed)
  useEffect(() => {
    onClosedRef.current = onClosed
  })

  const finish = useCallback(() => {
    if (finishedRef.current) return
    finishedRef.current = true
    onClosedRef.current()
  }, [])

  // Preset 2a: origin is the bubble-side top corner; from translateY(-6px)
  // scale(0.96, 0.86) on the bounce curve, opacity finishing in half the time.
  const playEnter = useCallback(() => {
    const el = ref.current
    if (!el) return
    exitAnimRef.current?.cancel()
    exitAnimRef.current = null
    for (const animation of enterAnimRef.current) animation.cancel()
    enterAnimRef.current = []
    if (prefersReducedMotion()) {
      const fade = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: EASE_ENTER_CSS, fill: 'both' })
      enterAnimRef.current = [fade]
      fade.finished.then(() => fade.cancel()).catch(() => {})
      return
    }
    const tokens = getMotionTokens()
    const duration = effectiveMs('menu', tokens.menu.duration, tokens)
    const opacityMs = effectiveMs('menu', 170, tokens)
    const transform = `translateY(${-tokens.menu.offset}px) scale(0.96, ${tokens.menu.squash})`
    const transformAnim = el.animate([{ transform }, { transform: 'translateY(0px) scale(1, 1)' }], {
      duration,
      easing: menuEaseCss('menu', tokens),
      fill: 'both',
    })
    const opacityAnim = el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: opacityMs,
      easing: 'ease',
      fill: 'both',
    })
    enterAnimRef.current = [transformAnim, opacityAnim]
    Promise.all([transformAnim.finished, opacityAnim.finished])
      .then(() => {
        transformAnim.cancel()
        opacityAnim.cancel()
      })
      .catch(() => {})
  }, [])

  useLayoutEffect(() => {
    playEnter()
    return () => {
      for (const animation of enterAnimRef.current) animation.cancel()
      exitAnimRef.current?.cancel()
    }
  }, [playEnter])

  useMotionReplay('menu', () => {
    if (!closingRef.current) playEnter()
  })

  const close = () => {
    if (closingRef.current) return
    closingRef.current = true
    setClosing(true)
    const el = ref.current
    if (!el) {
      finish()
      return
    }
    const computed = getComputedStyle(el)
    const fromTransform = computed.transform === 'none' ? 'translateY(0px) scale(1, 1)' : computed.transform
    const fromOpacity = Number(computed.opacity)
    for (const animation of enterAnimRef.current) animation.cancel()
    enterAnimRef.current = []
    const reduce = prefersReducedMotion()
    const tokens = getMotionTokens()
    const duration = reduce ? 120 : effectiveMs('menu', 150, tokens)
    const target = reduce
      ? { opacity: 0, transform: fromTransform }
      : { opacity: 0, transform: `translateY(${-tokens.menu.offset * 0.5}px) scale(0.98, 0.98)` }
    const animation = el.animate([{ opacity: fromOpacity, transform: fromTransform }, target], {
      duration,
      easing: reduce ? EASE_ENTER_CSS : EASE_EXIT_CSS,
      fill: 'both',
    })
    exitAnimRef.current = animation
    animation.finished.then(finish).catch(finish)
  }

  useEffect(() => {
    if (closing) return
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    const onScroll = () => close()
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
    }
    // oxlint-disable-next-line react/exhaustive-deps
  }, [closing])

  return createPortal(
    <div
      ref={ref}
      role="menu"
      className={cn(
        'fixed z-[100] flex min-w-[148px] flex-col gap-0.5 rounded-2xl border border-border bg-background p-2 text-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.16)]',
        side === 'left' ? 'origin-top-left' : 'origin-top-right',
        closing && 'pointer-events-none'
      )}
      style={{
        top: anchor.bottom + 8,
        ...(side === 'left' ? { left: anchor.left } : { right: Math.max(0, window.innerWidth - anchor.right) }),
      }}
    >
      {items.map((item) => {
        const Icon = item.icon
        return (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            className={cn(
              'flex h-8 items-center gap-2 rounded-lg px-3 text-sm transition-colors',
              item.danger ? 'text-destructive hover:bg-destructive/10' : 'text-foreground hover:bg-foreground/[0.07]'
            )}
            onClick={() => {
              close()
              item.onClick()
            }}
          >
            <Icon className="size-3.5 shrink-0" />
            <span className="shrink-0">{item.label}</span>
          </button>
        )
      })}
    </div>,
    document.body
  )
}
