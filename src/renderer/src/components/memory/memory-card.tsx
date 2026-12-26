import { ArrowLeft, ChevronRight, FileText, RefreshCw } from 'lucide-react'
import { Markdown } from '@/components/chat/markdown'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { formatDateTime } from '@/lib/date-format'
import { cn } from '@/lib/utils'
import { useMemoryStore } from '@/stores/memory-store'

// 长期记忆正文视图：内嵌在设置窗口的「长期记忆」页中，滚动交给设置内容区。
// 无专题文件时只展示总览；存在专题文件时在正文下方展示极简只读列表，支持切换查看全文并返回。
export function MemoryCard() {
  const status = useMemoryStore((s) => s.status)
  const content = useMemoryStore((s) => s.content)
  const updatedAt = useMemoryStore((s) => s.updatedAt)
  const topics = useMemoryStore((s) => s.topics)
  const activeTopic = useMemoryStore((s) => s.activeTopic)
  const activeTopicName = useMemoryStore((s) => s.activeTopicName)
  const topicLoading = useMemoryStore((s) => s.topicLoading)
  const topicError = useMemoryStore((s) => s.topicError)
  const error = useMemoryStore((s) => s.error)
  const openTopic = useMemoryStore((s) => s.openTopic)
  const closeTopic = useMemoryStore((s) => s.closeTopic)
  const run = useMemoryStore((s) => s.run)
  const summarizing = status === 'summarizing'
  const stamp = updatedAt ? formatDateTime(updatedAt) : null
  const viewingTopic = activeTopic !== null || topicLoading || topicError !== null

  if (viewingTopic) {
    const title = activeTopic?.name ?? activeTopicName ?? ''
    return (
      <div data-test="memory-card" className="flex min-w-0 flex-col gap-4">
        <div className="flex min-h-8 min-w-0 items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2 shrink-0 gap-1.5"
            data-test="memory-topic-back"
            onClick={closeTopic}
          >
            <ArrowLeft className="size-3.5" />
            返回长期记忆
          </Button>
          {title && (
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={title}>
              {title}
            </span>
          )}
        </div>

        {topicLoading && !activeTopic ? (
          <p className="text-sm text-muted-foreground">加载中…</p>
        ) : topicError ? (
          <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
            <span className="min-w-0 flex-1">{topicError}</span>
            {activeTopicName && (
              <button
                type="button"
                onClick={() => openTopic(activeTopicName)}
                className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
              >
                重试
              </button>
            )}
          </div>
        ) : activeTopic ? (
          <div data-test="memory-topic-content" className="min-w-0">
            <Markdown content={activeTopic.content} />
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div data-test="memory-card" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 items-center justify-between gap-3">
        {stamp && updatedAt ? (
          <Tooltip>
            <TooltipTrigger>
              <time
                dateTime={new Date(updatedAt).toISOString()}
                className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                更新于 {stamp.short}
              </time>
            </TooltipTrigger>
            <TooltipContent side="bottom">{stamp.full}</TooltipContent>
          </Tooltip>
        ) : (
          <span />
        )}
        <Button
          size="sm"
          variant="secondary"
          className="shrink-0 gap-1.5"
          aria-label={summarizing ? '正在整理记忆' : '重新整理记忆'}
          data-test="memory-rerun"
          busy={summarizing}
          onClick={run}
        >
          <RefreshCw className="size-3.5" />
          重新整理
        </Button>
      </div>

      {content ? (
        <div
          aria-busy={summarizing || undefined}
          className={cn('min-w-0 transition-opacity duration-200', summarizing && 'opacity-50')}
        >
          <Markdown content={content} />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {summarizing ? '正在整理记忆…' : '暂无记忆，开始对话后自动生成'}
        </p>
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            disabled={summarizing}
            onClick={run}
            className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
          >
            重试
          </button>
        </div>
      )}

      {topics.length > 0 && (
        <div data-test="memory-topics" className="flex min-w-0 flex-col gap-1 border-t border-shell-line pt-4">
          {topics.map((topic) => (
            <button
              key={topic.name}
              type="button"
              data-test={`memory-topic-${topic.name}`}
              onClick={() => openTopic(topic.name)}
              className="flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-shell-ground/70 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <FileText className="size-4 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden text-left">
                <span className="truncate text-sm font-medium text-foreground">{topic.name}</span>
                {topic.summary && <span className="truncate text-xs text-muted-foreground">{topic.summary}</span>}
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
