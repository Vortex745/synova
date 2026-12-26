import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'

type Axis = 'x' | 'y'

interface EdgeState {
  start: boolean
  end: boolean
}

const FADE = 24

// 滚动容器边缘渐隐：只有该方向还有内容时才渐隐，滚到头即消失；RTL 下按物理左右翻转。
// 返回 ref、滚动容器 style（maskImage）与当前边缘状态，供箭头按钮显示/禁用。
export function useEdgeFade<T extends HTMLElement>(
  axis: Axis,
  deps: (string | number | boolean | null | undefined)[] = []
): {
  ref: RefObject<T | null>
  style: CSSProperties | undefined
  edges: { left: boolean; right: boolean; top: boolean; bottom: boolean; more: boolean }
  measure: () => void
} {
  const ref = useRef<T | null>(null)
  const [edges, setEdges] = useState<EdgeState>({ start: false, end: false })
  const [rtl, setRtl] = useState(false)
  const depKey = deps.join('|')

  const measure = useCallback(() => {
    const el = ref.current
    if (!el) return
    if (axis === 'x') {
      const max = Math.max(0, el.scrollWidth - el.clientWidth)
      const scroll = el.scrollLeft
      const direction = getComputedStyle(el).direction === 'rtl'
      const fromStart = max > 1 && Math.abs(scroll) > 1
      const fromEnd = max > 1 && Math.abs(scroll) < max - 1
      setRtl(direction)
      setEdges((prev) => (prev.start === fromStart && prev.end === fromEnd ? prev : { start: fromStart, end: fromEnd }))
    } else {
      const max = Math.max(0, el.scrollHeight - el.clientHeight)
      const fromStart = max > 1 && el.scrollTop > 1
      const fromEnd = max > 1 && el.scrollTop < max - 1
      setEdges((prev) => (prev.start === fromStart && prev.end === fromEnd ? prev : { start: fromStart, end: fromEnd }))
    }
  }, [axis])

  useLayoutEffect(() => {
    measure()
    // 折叠/展开动画结束后再量一次，避免内容刚展开时高度为 0 而漏掉渐隐。
    const timer = window.setTimeout(measure, 360)
    return () => window.clearTimeout(timer)
  }, [measure, depKey])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => measure()
    el.addEventListener('scroll', onScroll, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    const mutation = typeof MutationObserver === 'undefined' ? null : new MutationObserver(measure)
    mutation?.observe(el, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    measure()
    return () => {
      el.removeEventListener('scroll', onScroll)
      observer?.disconnect()
      mutation?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [measure])

  const left = axis === 'x' ? (rtl ? edges.end : edges.start) : false
  const right = axis === 'x' ? (rtl ? edges.start : edges.end) : false
  const top = axis === 'y' ? edges.start : false
  const bottom = axis === 'y' ? edges.end : false
  const more = left || right || top || bottom

  let style: CSSProperties | undefined
  if (axis === 'x' && (left || right)) {
    const from = left ? `transparent, black ${FADE}px` : 'black, black 0px'
    const to = right ? `black calc(100% - ${FADE}px), transparent` : 'black 100%'
    const mask = `linear-gradient(to right, ${from}, ${to})`
    style = { maskImage: mask, WebkitMaskImage: mask }
  } else if (axis === 'y' && (top || bottom)) {
    const from = top ? `transparent, black ${FADE}px` : 'black, black 0px'
    const to = bottom ? `black calc(100% - ${FADE}px), transparent` : 'black 100%'
    const mask = `linear-gradient(to bottom, ${from}, ${to})`
    style = { maskImage: mask, WebkitMaskImage: mask }
  }

  return { ref, style, edges: { left, right, top, bottom, more }, measure }
}
