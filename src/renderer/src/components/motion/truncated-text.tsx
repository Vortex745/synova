import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Tooltip } from '@/components/motion/tooltip'
import type { Align, Side } from '@/components/motion/overlay'
import { hasHan } from '@/lib/budoux'
import { cutGroups, cutMiddle, graphemes, type TextMeasure } from '@/lib/text-cut'
import { cn } from '@/lib/utils'

type CutMode = 'end' | 'middle' | 'groups'

interface TruncatedTextProps {
  as?: 'span' | 'h3' | 'p' | 'div'
  children: ReactNode
  className?: string
  /** 悬停提示的完整文本；缺省时仅在 children 是纯文本时使用它 */
  tooltipText?: string
  side?: Side
  align?: Align
  lang?: string
  'data-budoux'?: string
  /** end=尾部省略（标题）；middle=保首尾（文件名/路径）；groups=整组丢中间（编号/密钥） */
  mode?: CutMode
  /** 允许两行换行再省略，用于搜索结果标题等可让位的行 */
  lines?: 1 | 2
}

let canvasCtx: CanvasRenderingContext2D | null | undefined

function measurerFor(element: HTMLElement): TextMeasure {
  const style = getComputedStyle(element)
  const letterSpacing = style.letterSpacing === 'normal' ? 0 : Number.parseFloat(style.letterSpacing) || 0
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  if (canvasCtx === undefined) {
    canvasCtx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
  }
  const ctx = canvasCtx
  return (text: string) => {
    if (!ctx) return graphemes(text).length * 8
    ctx.font = font
    return ctx.measureText(text).width + Math.max(0, graphemes(text).length - 1) * letterSpacing
  }
}

// 单行截断：外层 flex item 必须能收缩（min-width: 0），内层文本负责 ellipsis。
// 只有实际被裁掉（scrollWidth > clientWidth）时才挂 Tooltip，未裁切不产生浮层。
// middle/groups 用隐藏的完整文本撑住布局，再按元素自身字体一次性量宽切字，宽度变化由 ResizeObserver 触发。
export function TruncatedText({
  as: Tag = 'span',
  children,
  className,
  tooltipText,
  side = 'top',
  align = 'start',
  lang,
  'data-budoux': dataBudoux,
  mode = 'end',
  lines = 1,
}: TruncatedTextProps) {
  const nodeRef = useRef<HTMLElement | null>(null)
  const [nodeEl, setNodeEl] = useState<HTMLElement | null>(null)
  const [cut, setCut] = useState(false)
  const [display, setDisplay] = useState<string | null>(null)
  const [inInteractive, setInInteractive] = useState(false)
  const text = tooltipText ?? (typeof children === 'string' ? children : undefined)
  const raw = typeof children === 'string' ? children : null
  const canSlice = lines === 1 && mode !== 'end' && raw !== null

  const measure = useCallback(() => {
    const el = nodeRef.current
    if (!el) return
    if (lines > 1) {
      setCut(el.scrollHeight > el.clientHeight + 1)
      return
    }
    if (mode === 'end' || !canSlice || raw === null) {
      setCut(el.scrollWidth > el.clientWidth + 1)
      setDisplay(null)
      return
    }
    const width = el.clientWidth
    if (width <= 0) return
    const measureText = measurerFor(el)
    if (measureText(raw) <= width) {
      setCut(false)
      setDisplay(null)
      return
    }
    const next = mode === 'groups' ? cutGroups(raw, width, measureText) : cutMiddle(raw, width, measureText)
    setCut(true)
    setDisplay(next)
  }, [mode, lines, canSlice, raw])

  const setNode = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node
    setNodeEl(node)
    if (node) {
      setInInteractive(node.closest('button,a,[role="button"],[role="tab"]') !== null)
    }
  }, [])

  useLayoutEffect(() => {
    measure()
  }, [children, measure, nodeEl])

  useEffect(() => {
    const el = nodeRef.current
    if (!el) return
    let cancelled = false
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    if (document.fonts && document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (!cancelled) measure()
      })
    }
    return () => {
      cancelled = true
      observer?.disconnect()
    }
  }, [measure, nodeEl])

  const resolvedLang = lang ?? (text ? (hasHan(text) ? 'zh-CN' : 'en') : undefined)
  const focusable = cut && Boolean(text) && !inInteractive
  const focusClass = focusable ? 'rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring' : undefined

  let content: ReactNode
  if (lines > 1) {
    content = (
      <Tag
        tabIndex={focusable ? 0 : undefined}
        className={cn('block min-w-0', focusClass, className)}
        lang={resolvedLang}
        data-budoux={dataBudoux}
      >
        <span ref={setNode as (node: never) => void} className="block line-clamp-2">
          {children}
        </span>
      </Tag>
    )
  } else if (canSlice) {
    const sliced = cut && display !== null && display !== raw
    content = (
      <Tag
        tabIndex={focusable ? 0 : undefined}
        className={cn('grid min-w-0 max-w-full', focusClass, className)}
        lang={resolvedLang}
        data-budoux={dataBudoux}
      >
        <span
          ref={setNode as (node: never) => void}
          aria-hidden="true"
          className="pointer-events-none col-start-1 row-start-1 block min-w-0 select-none overflow-hidden whitespace-nowrap opacity-0"
        >
          {raw}
        </span>
        <span
          aria-hidden={sliced || undefined}
          className={cn(
            'col-start-1 row-start-1 block min-w-0 overflow-hidden whitespace-nowrap',
            sliced && 'select-none'
          )}
        >
          {sliced ? display : raw}
        </span>
        {sliced && text ? <span className="sr-only">{text}</span> : null}
      </Tag>
    )
  } else {
    content = (
      <Tag
        tabIndex={focusable ? 0 : undefined}
        className={cn('block min-w-0 truncate', focusClass, className)}
        lang={resolvedLang}
        data-budoux={dataBudoux}
      >
        <span ref={setNode as (node: never) => void} className="block truncate">
          {children}
        </span>
      </Tag>
    )
  }

  // 始终保留 Tooltip 包装，避免截断状态切换时重挂文本节点导致焦点丢失与观察器失效。
  return (
    <Tooltip content={text ?? ''} side={side} align={align} disabled={!cut || !text}>
      {content}
    </Tooltip>
  )
}
