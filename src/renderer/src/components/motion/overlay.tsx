import { autoUpdate, computePosition, flip, offset as offsetMiddleware, shift, type Placement } from '@floating-ui/dom'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

// 极简浮层基建：floating-ui 定位 + portal + 外部点击/Esc 关闭 + 焦点归位。
// 只服务 tooltip / popover / dropdown 三个原语，替代原先各自 700+ 行的实现。

export type Side = 'top' | 'bottom' | 'left' | 'right'
export type Align = 'start' | 'center' | 'end'

export interface FloatingStyle {
  position: 'fixed'
  left: number
  top: number
}

export interface FloatingState {
  style?: FloatingStyle
  /** Placement after flip, so entrances can come from the side the panel actually landed on. */
  placement: Placement | null
  anchorRect: DOMRect | null
}

function placementOf(side: Side, align: Align): Placement {
  if (align === 'center') return side
  return `${side}-${align}` as Placement
}

export function useFloating(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  options: { side?: Side; align?: Align; sideOffset?: number }
): FloatingState {
  const [state, setState] = useState<FloatingState>({ style: undefined, placement: null, anchorRect: null })
  const { side = 'top', align = 'center', sideOffset = 6 } = options
  useEffect(() => {
    const anchor = anchorRef.current
    const panel = panelRef.current
    if (!open || !anchor || !panel) return
    let alive = true
    const update = (): void => {
      void computePosition(anchor, panel, {
        strategy: 'fixed',
        placement: placementOf(side, align),
        middleware: [offsetMiddleware(sideOffset), flip({ padding: 8 }), shift({ padding: 8 })],
      }).then(({ x, y, placement }) => {
        if (!alive) return
        setState({
          style: { position: 'fixed', left: x, top: y },
          placement,
          anchorRect: anchor.getBoundingClientRect(),
        })
      })
    }
    update()
    const stop = autoUpdate(anchor, panel, update)
    return () => {
      alive = false
      stop()
    }
  }, [open, anchorRef, panelRef, side, align, sideOffset])
  // Keep the last position while an exit animation plays: open is already false then.
  return state
}

export function sideOf(placement: Placement | null): Side {
  if (!placement) return 'bottom'
  return placement.split('-')[0] as Side
}

export function alignOf(placement: Placement | null): Align {
  const part = placement?.split('-')[1]
  return part === 'start' || part === 'end' ? part : 'center'
}

/** Transform origin on the trigger's side: the corner or edge nearest the trigger. */
export function originFor(placement: Placement | null): string {
  const side = sideOf(placement)
  const align = alignOf(placement)
  const horizontal = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center'
  const vertical = align === 'start' ? 'top' : align === 'end' ? 'bottom' : 'center'
  if (side === 'bottom') return `${horizontal} top`
  if (side === 'top') return `${horizontal} bottom`
  if (side === 'right') return `left ${vertical}`
  return `right ${vertical}`
}

/** Start offset pointing back toward the trigger. */
export function towardOffset(placement: Placement | null, distance: number): { x: number; y: number } {
  const side = sideOf(placement)
  if (side === 'bottom') return { x: 0, y: -distance }
  if (side === 'top') return { x: 0, y: distance }
  if (side === 'right') return { x: -distance, y: 0 }
  return { x: distance, y: 0 }
}

/** Menu squash and offset turn with the opening axis. */
export function menuStart(
  placement: Placement | null,
  offset: number,
  squash: number,
  across: number
): { x: number; y: number; scaleX: number; scaleY: number } {
  const side = sideOf(placement)
  if (side === 'bottom') return { x: 0, y: -offset, scaleX: across, scaleY: squash }
  if (side === 'top') return { x: 0, y: offset, scaleX: across, scaleY: squash }
  if (side === 'right') return { x: -offset, y: 0, scaleX: squash, scaleY: across }
  return { x: offset, y: 0, scaleX: squash, scaleY: across }
}

// 外部点击与 Esc 关闭；anchor 与 panel 内部的点击不算外部
export function useDismiss(
  open: boolean,
  onClose: () => void,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>
): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (anchorRef.current?.contains(target) || panelRef.current?.contains(target)) return
      closeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeRef.current()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, anchorRef, panelRef])
}

export function Portal({ children }: { children: ReactNode }) {
  return createPortal(children, document.body)
}

// 同层打开：同一时刻只保留一个 tooltip / popover / menu（与旧实现一致）
type Closer = () => void
let activeCloser: Closer | null = null

export function claimOverlay(close: Closer): () => void {
  if (activeCloser && activeCloser !== close) activeCloser()
  activeCloser = close
  return () => {
    if (activeCloser === close) activeCloser = null
  }
}
