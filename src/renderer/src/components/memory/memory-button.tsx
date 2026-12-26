import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Brain, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/motion/button/base'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/motion/popover'
import type { Side } from '@/components/motion/overlay'
import { useMemoryStore } from '@/stores/memory-store'
import { cn } from '@/lib/utils'
import { SIDEBAR_ROW, SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_IDLE } from '@/components/layout/row'
import { formatDateTime } from '@/lib/date-format'
import { keepPairs } from '@/lib/typography'

// 悬停预览只显示前 6 行；确实被裁掉时给“查看全文”，点击打开右侧记忆栏看完整内容。
function MemoryPreview({
  content,
  updatedAt,
  onOpenAll,
}: {
  content: string
  updatedAt: string | null
  onOpenAll: () => void
}) {
  const ref = useRef<HTMLParagraphElement | null>(null)
  const [clamped, setClamped] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (el) setClamped(el.scrollHeight > el.clientHeight + 1)
  }, [content])
  const stamp = updatedAt ? formatDateTime(updatedAt) : null
  return (
    <div>
      <p className="mb-1 text-xs text-muted-foreground tabular-nums">更新于{stamp ? stamp.short : '—'}</p>
      <p ref={ref} className="line-clamp-6 text-xs leading-5 wrap-anywhere whitespace-pre-wrap">
        {keepPairs(content)}
      </p>
      {clamped ? (
        <button
          type="button"
          onClick={onOpenAll}
          className="mt-2 text-xs font-medium text-foreground underline underline-offset-2"
        >
          查看全文
        </button>
      ) : null}
    </div>
  )
}

// 长期记忆入口：侧边栏底部行。整理中 LoaderCircle 旋转，完成后同槽换成 Brain。
// 悬停出预览（beUI Popover），点击打开第二栏卡片；初始化与事件订阅挂在这里（组件常驻）。
export function MemoryButton({ popoverSide = 'bottom', onOpen }: { popoverSide?: Side; onOpen?: () => void }) {
  const status = useMemoryStore((s) => s.status)
  const content = useMemoryStore((s) => s.content)
  const updatedAt = useMemoryStore((s) => s.updatedAt)
  const pinned = useMemoryStore((s) => s.pinned)
  const cardOpen = useMemoryStore((s) => s.cardOpen)
  const init = useMemoryStore((s) => s.init)
  const applyEvent = useMemoryStore((s) => s.applyEvent)
  const setCardOpen = useMemoryStore((s) => s.setCardOpen)

  useEffect(() => {
    init()
    return window.api.onMemoryEvent(applyEvent)
  }, [init, applyEvent])

  const summarizing = status === 'summarizing'
  const active = cardOpen || pinned

  const button = (
    <Button
      size="md"
      variant="ghost"
      className={cn(SIDEBAR_ROW, 'justify-start', active ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_IDLE)}
      aria-label="长期记忆"
      aria-expanded={active}
      aria-controls="memory-pane"
      data-test="memory-button"
      data-state={active ? 'open' : 'closed'}
      onClick={() => {
        const next = !cardOpen
        setCardOpen(next)
        if (next) onOpen?.()
      }}
    >
      {summarizing ? (
        <LoaderCircle className="size-[18px] shrink-0 animate-spin" />
      ) : (
        <Brain className="size-[18px] shrink-0" />
      )}
      <span className="min-w-0 flex-1 truncate">长期记忆</span>
    </Button>
  )

  return (
    <>
      {/* 第二栏打开或钉住时整块卸掉悬停预览：浮层会盖住卡片标题栏 */}
      {cardOpen || pinned ? (
        button
      ) : (
        <Popover trigger="hover" side={popoverSide} align="end" sideOffset={10}>
          <PopoverTrigger>{button}</PopoverTrigger>
          <PopoverContent className="w-72 p-3">
            {summarizing || !content ? (
              <p className="text-xs text-muted-foreground">
                {summarizing ? '正在整理记忆…' : '暂无记忆，开始对话后自动生成'}
              </p>
            ) : (
              <MemoryPreview
                content={content}
                updatedAt={updatedAt}
                onOpenAll={() => {
                  setCardOpen(true)
                  onOpen?.()
                }}
              />
            )}
          </PopoverContent>
        </Popover>
      )}
    </>
  )
}
