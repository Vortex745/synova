import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react'
import { CircleAlert, Copy, Play, Puzzle, RefreshCw, Square, Trash2, Undo2, Volume2, X } from 'lucide-react'
import { Message, MessageBubble, MessageBubbleContent, MessageContent } from '@/components/agents/message'
import { StreamingResponse } from '@/components/agents/streaming-response'
import { AgentActivity, type AgentActivityItem } from '@/components/agents/agent-activity'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { TodoList, type TodoItem, type TodoItemStatus } from '@/components/agents/todo-list'
import { AgentProgress } from '@/components/agents/loading-states/agent-progress'
import { useChatStore, timelineKey, type GroupPos, type TaskLine } from '@/stores/chat-store'
import type { TimelineRef } from '@/stores/chat-store'
import { Markdown } from '@/components/chat/markdown'
import { ApprovalCard } from '@/components/chat/approval-card'
import { MessageImageGrid, MessageTextFileCard, type AttachmentPreviewTarget } from '@/components/chat/attachment-cards'
import { MessagePdfCard } from '@/components/chat/pdf-upload-card'
import { RoseFigure } from '@/components/chat/rose-figure'
import { parseUserMessageSegments } from '@/components/chat/skill-slash'
import { useStreamIdle } from '@/components/chat/stream-text'
import { ThinkingBlock } from '@/components/chat/thinking-block'
import { ToolGroup } from '@/components/chat/tool-group'
import { isMenuOpen, openBubbleMenu } from '@/components/chat/chat-menu'
import { toast, updateToast } from '@/components/motion/toast'
import { cn } from '@/lib/utils'
import {
  DOTS_KEY,
  notifyRemoval,
  registerThreadRow,
  scheduleThreadFlip,
  skipNextThreadFlip,
  unregisterThreadRow,
} from '@/lib/chat-flip'
import { playGhostMelt, pressBubble } from '@/lib/cirrus-fx'
import { prefersReducedMotion } from '@/lib/chat-spring'
import { effectiveMs, getMotionTokens } from '@/lib/motion-tokens'
import { notifyContentGrew } from '@/lib/chat-scroll'
import { TEXT_SHIMMER_CLASS_NAME, TEXT_SHIMMER_KEYFRAMES, textShimmerStyle } from '@/lib/text-shimmer'
import { keepPairs } from '@/lib/typography'
import { extractVisibleText } from '../../../../shared/ui-blocks.ts'

const ICON = 'size-3.5 shrink-0'

// 长按节奏（第 6 节）：90ms 压至 0.965，420ms 抬至 1.025 并开菜单
const PRESS_MS = 90
const HOLD_MS = 420
const PRESS_SCALE = 0.965
const LIFT_SCALE = 1.025
const CANCEL_RADIUS_PX = 10

const TASK_STATUS: Record<string, TodoItemStatus> = {
  queued: 'pending',
  running: 'in-progress',
  done: 'completed',
  failed: 'cancelled',
  aborted: 'cancelled',
  interrupted: 'cancelled',
}

// 失败/中止/中断在 TodoList 里同属 cancelled，用尾部文案把语义补回来
const TASK_END_LABEL: Record<string, string> = {
  queued: '排队中',
  failed: '失败',
  aborted: '已中止',
  interrupted: '已中断',
}

function speakText(text: string): void {
  const synth = window.speechSynthesis
  if (!synth) return
  if (synth.speaking) {
    synth.cancel()
    return
  }
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.lang = 'zh-CN'
  synth.speak(utterance)
}

let sharedRowObserver: ResizeObserver | null = null
function getSharedRowObserver(): ResizeObserver {
  if (!sharedRowObserver) {
    sharedRowObserver = new ResizeObserver(() => {
      notifyContentGrew()
      scheduleThreadFlip()
    })
  }
  return sharedRowObserver
}

function ThreadRow({
  rowKey,
  className,
  children,
  animateEnter = true,
  ...rest
}: {
  rowKey: string
  className?: string
  children: ReactNode
  animateEnter?: boolean
} & HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const enterAnimRef = useRef<Animation[]>([])
  const enter = useCallback((delayMs: number) => {
    const el = innerRef.current
    if (!el) return
    for (const animation of enterAnimRef.current) animation.cancel()
    enterAnimRef.current = []
    if (prefersReducedMotion()) {
      const fade = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'ease-out', fill: 'both' })
      enterAnimRef.current = [fade]
      fade.finished.then(() => fade.cancel()).catch(() => {})
      return
    }
    const tokens = getMotionTokens()
    const duration = effectiveMs('list', tokens.list.duration, tokens)
    const opacityMs = effectiveMs('list', tokens.list.duration * 0.5, tokens)
    const transformAnim = el.animate([{ transform: `translateY(${tokens.list.offset}px)` }, { transform: 'none' }], {
      duration,
      delay: delayMs,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'both',
    })
    const opacityAnim = el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: opacityMs,
      delay: delayMs,
      easing: 'ease-out',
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
    const el = ref.current!
    registerThreadRow(rowKey, el, { enter: animateEnter ? enter : undefined })
    notifyContentGrew()
    const ro = getSharedRowObserver()
    ro.observe(el)
    return () => {
      ro.unobserve(el)
      unregisterThreadRow(rowKey)
      for (const animation of enterAnimRef.current) animation.cancel()
      enterAnimRef.current = []
    }
  }, [rowKey, animateEnter, enter])
  return (
    <div ref={ref} className={cn('chat-thread-row', className)} {...rest}>
      <div ref={innerRef}>{children}</div>
    </div>
  )
}

function CheckpointInlineButtons({ compact = false }: { compact?: boolean }) {
  const resumeCheckpoint = useChatStore((s) => s.resumeCheckpoint)
  const rollbackCheckpoint = useChatStore((s) => s.rollbackCheckpoint)
  const btnClass = cn(
    'inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
    !compact && 'border border-border/70 bg-background/70'
  )
  return (
    <span className="inline-flex items-center gap-1" data-test="checkpoint-actions">
      <button type="button" data-test="checkpoint-resume" onClick={() => void resumeCheckpoint()} className={btnClass}>
        <Play className="size-3 fill-current" aria-hidden="true" />
        继续
      </button>
      <button
        type="button"
        data-test="checkpoint-rollback"
        onClick={() => void rollbackCheckpoint()}
        className={btnClass}
      >
        <Undo2 className="size-3" aria-hidden="true" />
        回退
      </button>
    </span>
  )
}

export function CheckpointBar() {
  return (
    <ThreadRow rowKey="checkpoint-bar" animateEnter={false} data-test="checkpoint-bar">
      <div className="flex items-center gap-2 pt-1">
        <CheckpointInlineButtons />
      </div>
    </ThreadRow>
  )
}

function MessageRow({
  id,
  isLastAssistant,
  onPreviewAttachment,
}: {
  id: string
  isLastAssistant: boolean
  onPreviewAttachment?: (target: AttachmentPreviewTarget) => void
}) {
  const message = useChatStore((s) => s.messagesById[id])
  const checkpoint = useChatStore((s) => (isLastAssistant ? s.checkpoint : null))
  const streamIdle = useStreamIdle(id)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const pressPoint = useRef<{ x: number; y: number } | null>(null)
  const pressedRef = useRef(false)
  const pressTimer = useRef(0)
  const liftTimer = useRef(0)

  // 会话重置时外部 store 订阅可能先于父级列表重渲染，消息已被清掉的旧行直接不渲染。
  if (!message) return null

  const isUser = message.role === 'user'
  // 存储流已结束但节拍器仍在排空/收尾时，继续按流式呈现，动作条等真正结束再出现。
  const streaming = !isUser && (message.streaming || (message.content.length > 0 && !streamIdle))
  // 动作只在最后一个 assistant 回合的终态消息出现；历史恢复的消息 stopReason 缺省视为 stop
  const canAct = !isUser && isLastAssistant && message.content.length > 0 && !streaming
  const showCheckpointActions =
    !isUser && isLastAssistant && !streaming && checkpoint !== null && message.stopReason === 'aborted'
  const pressable = !streaming && message.content.length > 0
  const status = message.stopReason === 'error' ? 'error' : streaming ? 'streaming' : 'complete'

  const copyReply = () => {
    void navigator.clipboard
      .writeText(extractVisibleText(message.content))
      .then(() => {
        toast('已复制')
      })
      .catch(() => {
        toast('复制失败', { kind: 'status', tone: 'error', sheen: false })
      })
  }
  // 先 invoke 后回撤：invoke 失败（进行中/无可重生成）时保持现状；新回合 chunk 在 invoke
  // 回执之后到达，懒 upsert 落在回撤后的时间线末尾
  const regenerateReply = () => {
    void window.api
      .regenerateChat()
      .then(() => {
        useChatStore.getState().dropLastAssistantTurn()
      })
      .catch((err: unknown) => {
        const raw = err instanceof Error ? err.message : '重新生成失败'
        const reason = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
        toast(reason || '重新生成失败', { kind: 'status', tone: 'error', durationMs: 4000, sheen: false })
      })
  }

  const endPress = () => {
    clearTimeout(pressTimer.current)
    clearTimeout(liftTimer.current)
    pressPoint.current = null
    if (pressedRef.current) {
      pressedRef.current = false
      bubbleRef.current?.classList.remove('chat-pressed')
      if (!isMenuOpen() && bubbleRef.current) pressBubble(bubbleRef.current, 1)
    }
  }
  const onPointerDown = (e: React.PointerEvent) => {
    if (!pressable || e.button !== 0) return
    if (isMenuOpen()) return
    if ((e.target as HTMLElement).closest('button, input, label, [data-test="ui-block"]')) return
    pressPoint.current = { x: e.clientX, y: e.clientY }
    pressTimer.current = window.setTimeout(() => {
      if (!pressPoint.current || !bubbleRef.current) return
      pressedRef.current = true
      bubbleRef.current.classList.add('chat-pressed')
      pressBubble(bubbleRef.current, PRESS_SCALE)
    }, PRESS_MS)
    liftTimer.current = window.setTimeout(() => {
      if (!pressedRef.current || !bubbleRef.current) return
      pressBubble(bubbleRef.current, LIFT_SCALE)
      openBubbleMenu({
        anchor: bubbleRef.current.getBoundingClientRect(),
        side: isUser ? 'right' : 'left',
        items: menuItems,
        onClosed: endPress,
      })
    }, HOLD_MS)
  }
  const onPointerMove = (e: React.PointerEvent) => {
    const p = pressPoint.current
    if (!p) return
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > CANCEL_RADIUS_PX) endPress()
  }
  const onPointerUp = () => {
    if (isMenuOpen()) return
    endPress()
  }

  // 删除：行即刻移出布局（幽灵克隆接管视觉），上方行等幽灵淡出后合拢空隙，并提供 5 秒撤销气泡
  const removeSelf = () => {
    if (bubbleRef.current) playGhostMelt(bubbleRef.current)
    const refs = useChatStore.getState().timelineRefs
    const idx = refs.findIndex((r) => r.kind === 'message' && r.id === id)
    const prev = idx > 0 ? refs[idx - 1] : null
    notifyRemoval(prev ? timelineKey(prev) : null)
    const snapshot = useChatStore.getState().deleteMessage(id)
    if (!snapshot) return
    let toastId = 0
    toastId = toast('已删除消息', {
      kind: 'action',
      durationMs: 5000,
      action: {
        label: '撤销',
        testId: 'message-delete-undo',
        closeOnClick: false,
        onClick: () => {
          const restored = useChatStore.getState().restoreDeletedMessage(snapshot)
          if (restored) {
            updateToast(toastId, '已恢复消息', {
              kind: 'status',
              tone: 'success',
              durationMs: 1500,
              sheen: true,
            })
          }
        },
      },
    })
  }

  const menuItems = [
    { key: 'copy', icon: Copy, label: '复制', onClick: copyReply },
    ...(canAct ? [{ key: 'replay', icon: RefreshCw, label: '重新生成', onClick: regenerateReply }] : []),
    { key: 'speak', icon: Volume2, label: '朗读', onClick: () => speakText(extractVisibleText(message.content)) },
    { key: 'delete', icon: Trash2, label: '删除', danger: true, onClick: removeSelf },
  ]

  if (message.summary) {
    return (
      <div
        className="text-sm leading-relaxed text-pretty [overflow-wrap:anywhere] whitespace-pre-wrap text-muted-foreground italic"
        data-test="message-assistant"
      >
        {keepPairs(message.content)}
      </div>
    )
  }

  const pressHandlers = pressable
    ? {
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: endPress,
        onPointerLeave: () => {
          if (!isMenuOpen()) endPress()
        },
      }
    : undefined

  if (isUser) {
    const segments = parseUserMessageSegments(message.content, message.skills)
    return (
      <div className="chat-message-row flex w-full flex-col items-end gap-1.5" data-test="message-user">
        {message.images && message.images.length > 0 && (
          <div className="max-w-[min(560px,82%)]">
            <MessageImageGrid images={message.images} />
          </div>
        )}
        {message.textFiles && message.textFiles.length > 0 && (
          <div className="flex max-w-[min(560px,82%)] flex-wrap justify-end gap-2" data-test="message-text-file-list">
            {message.textFiles.map((file, index) => (
              <MessageTextFileCard
                key={`${index}:${file.fileName}:${file.byteSize}`}
                file={file}
                onPreview={(target) => onPreviewAttachment?.(target)}
              />
            ))}
          </div>
        )}
        {message.attachments && message.attachments.length > 0 && (
          <div className="flex max-w-[min(560px,82%)] flex-wrap justify-end gap-2" data-test="message-pdf-list">
            {message.attachments.map((attachment) => (
              <MessagePdfCard key={`${attachment.docId}:${attachment.fileName}`} attachment={attachment} />
            ))}
          </div>
        )}
        {message.content.length > 0 && (
          <Message from="user" className="w-full" labels={{ user: '用户消息', assistant: '助手消息' }}>
            <div ref={bubbleRef} className="flex w-full justify-end" {...pressHandlers}>
              <MessageBubble variant="solid" align="end">
                <MessageBubbleContent className="max-w-[min(560px,82%)] text-pretty [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {segments.map((segment, index) =>
                    segment.kind === 'skill' ? (
                      <span
                        key={`skill-${index}-${segment.name}`}
                        data-skill-chip="true"
                        data-skill-id={`name:${segment.name}`}
                        data-skill-name={segment.name}
                        data-test={`message-skill-chip-${segment.name}`}
                        tabIndex={0}
                        className="skill-chip skill-chip-on-primary"
                      >
                        <Puzzle className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="skill-chip-label">{segment.name}</span>
                      </span>
                    ) : (
                      <span key={`text-${index}`}>{keepPairs(segment.text)}</span>
                    )
                  )}
                </MessageBubbleContent>
              </MessageBubble>
            </div>
          </Message>
        )}
      </div>
    )
  }

  return (
    <div className="chat-message-row flex w-full flex-col items-start" data-test="message-assistant">
      <Message from="assistant" className="w-full" labels={{ user: '用户消息', assistant: '助手消息' }}>
        <MessageContent>
          <div ref={bubbleRef} className="w-full" {...pressHandlers}>
            <StreamingResponse
              status={status}
              copyText={canAct ? extractVisibleText(message.content) : undefined}
              onRetry={canAct ? regenerateReply : undefined}
              showActions={canAct || showCheckpointActions}
              reserveActions={isLastAssistant}
              extraActions={showCheckpointActions ? <CheckpointInlineButtons compact /> : undefined}
              announce={false}
              labels={{
                copy: '复制回答',
                copied: '已复制',
                retry: '重新生成',
                helpful: '有帮助',
                notHelpful: '没帮助',
              }}
            >
              <Markdown
                content={message.content}
                streaming={message.streaming}
                streamId={id}
                replayable={isLastAssistant}
              />
            </StreamingResponse>
          </div>
          {message.stopReason === 'error' && (
            <span role="alert" className="flex items-center gap-1 text-xs text-destructive">
              <CircleAlert className={ICON} aria-hidden="true" />
              调用失败
            </span>
          )}
        </MessageContent>
      </Message>
    </div>
  )
}

// 连续工具调用入口：一组工具共用一条折叠行，FLIP key 取组首工具 key
export const ToolGroupEntry = memo(function ToolGroupEntry({
  toolKeys,
  groupPos,
}: {
  toolKeys: string[]
  groupPos: GroupPos
}) {
  return (
    <ThreadRow rowKey={toolKeys[0]!} data-gpos={groupPos ?? undefined}>
      <ToolGroup toolKeys={toolKeys} />
    </ThreadRow>
  )
})

// 连续任务合成一张清单；有任务在跑时用 AgentProgress 给出进行中的实时状态。
function TaskBlock({ taskIds }: { taskIds: string[] }) {
  const taskLines = useChatStore((s) => s.taskLinesById)
  const resumeTask = useChatStore((s) => s.resumeTask)
  const cancelTask = useChatStore((s) => s.cancelTask)
  const lines = taskIds.map((id) => taskLines[id]).filter((line): line is TaskLine => Boolean(line))
  const running = lines.some((line) => line.status === 'running')
  const active = lines.some((line) => line.status === 'running' || line.status === 'queued')
  const actionButtonClass =
    'inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'
  const items: TodoItem[] = lines.map((line) => ({
    id: line.taskId,
    title: line.report ? (
      <span className="block min-w-0">
        <span className="block truncate">{keepPairs(line.title)}</span>
        <span className="block truncate text-xs text-muted-foreground/70">{line.report}</span>
      </span>
    ) : (
      keepPairs(line.title)
    ),
    status: TASK_STATUS[line.status] ?? 'pending',
    detail: TASK_END_LABEL[line.status] ? `${TASK_END_LABEL[line.status]} · ${line.time}` : line.time,
    action:
      line.status === 'queued' ? (
        <button
          type="button"
          data-test={`task-cancel-${line.taskId}`}
          onClick={() => void cancelTask(line.taskId)}
          className={actionButtonClass}
        >
          <X className="size-3" aria-hidden="true" />
          取消
        </button>
      ) : line.status === 'running' ? (
        <button
          type="button"
          data-test={`task-stop-${line.taskId}`}
          onClick={() => void cancelTask(line.taskId)}
          className={actionButtonClass}
        >
          <Square className="size-3 fill-current" aria-hidden="true" />
          停止
        </button>
      ) : line.resumable && (line.status === 'aborted' || line.status === 'interrupted') ? (
        <button
          type="button"
          data-test={`task-resume-${line.taskId}`}
          onClick={() => void resumeTask(line.taskId)}
          className={actionButtonClass}
        >
          <Play className="size-3 fill-current" aria-hidden="true" />
          继续
        </button>
      ) : undefined,
  }))
  return (
    <div className="flex flex-col gap-1" data-test="task-row">
      {running ? (
        <AgentDisclosure open={active}>
          <AgentProgress label="子任务执行中" running={running} className="px-1 text-xs" />
        </AgentDisclosure>
      ) : null}
      <TodoList
        items={items}
        title="子任务"
        defaultOpen
        collapseOnComplete
        onOpenChange={() => skipNextThreadFlip()}
        labels={{
          title: '子任务',
          label: '子任务列表',
          progress: '{completed} / {total}已完成',
          empty: '暂无子任务',
          pending: '排队中',
          inProgress: '进行中',
          completed: '已完成',
          cancelled: '已终止',
        }}
      />
    </div>
  )
}

// 上下文压缩：一条 trace 活动，进行中展开，终态折叠成摘要。
function CompactionRow({ seq }: { seq: number }) {
  const line = useChatStore((s) => s.compactionsBySeq[seq])
  if (!line) return null
  const running = line.phase === 'start'
  const failed = Boolean(line.error)
  const label = running ? '正在压缩上下文' : failed ? '上下文压缩失败' : '上下文已压缩'
  const detail = running
    ? undefined
    : failed
      ? line.error
      : line.tokensBefore
        ? keepPairs(`此前约${Math.round(line.tokensBefore / 1000)}k tokens`)
        : undefined
  const items: AgentActivityItem[] = [
    { id: `compaction-${seq}`, type: 'trace', kind: 'run', label: '上下文压缩', detail },
  ]
  return (
    <div data-test="compaction-row">
      <AgentActivity
        items={items}
        contentType="trace"
        status={running ? 'working' : 'complete'}
        activeLabel={label}
        summary={label}
        collapseOnComplete={!failed}
        maxHeight={120}
        onOpenChange={() => skipNextThreadFlip()}
      />
    </div>
  )
}

// 等待首个 chunk：300ms 内到包则完全不出现；出现后 280ms 淡入（0.9 缩放），首包到达 200ms 淡出。
export function AwaitingRow({ active }: { active: boolean }) {
  const [visible, setVisible] = useState(false)
  const showTimer = useRef<number | null>(null)
  const leaveTimer = useRef<number | null>(null)

  useEffect(() => {
    if (active) {
      if (leaveTimer.current !== null) {
        window.clearTimeout(leaveTimer.current)
        leaveTimer.current = null
      }
      if (!visible) {
        showTimer.current = window.setTimeout(() => {
          showTimer.current = null
          setVisible(true)
        }, 300)
      }
    } else {
      if (showTimer.current !== null) {
        window.clearTimeout(showTimer.current)
        showTimer.current = null
      }
      if (visible) {
        leaveTimer.current = window.setTimeout(() => {
          leaveTimer.current = null
          setVisible(false)
        }, 200)
      }
    }
    return () => {
      if (showTimer.current !== null) {
        window.clearTimeout(showTimer.current)
        showTimer.current = null
      }
      if (leaveTimer.current !== null) {
        window.clearTimeout(leaveTimer.current)
        leaveTimer.current = null
      }
    }
  }, [active, visible])

  if (!visible) return null
  return (
    <ThreadRow rowKey={DOTS_KEY} animateEnter={false} data-test="reply-dots">
      <style>{TEXT_SHIMMER_KEYFRAMES}</style>
      <div role="status" className={cn('stream-wait', !active && 'stream-wait-leaving')}>
        <RoseFigure />
        <span className={cn('inline-block font-medium', TEXT_SHIMMER_CLASS_NAME)} style={textShimmerStyle(1.6)}>
          正在思考
        </span>
      </div>
    </ThreadRow>
  )
}

function ApprovalRow({ id }: { id: string }) {
  const approval = useChatStore((s) => s.approvalsById[id])
  const resolveApproval = useChatStore((s) => s.resolveApproval)
  if (!approval) return null
  return <ApprovalCard approval={approval} onResolve={resolveApproval} />
}

// 结构分发：props 是 ref 对象 + 结构级标记（都只随 refs 变化 → 每 chunk 几乎全跳过）
export const TimelineEntry = memo(function TimelineEntry({
  entry,
  groupPos,
  isLastAssistant,
  onPreviewAttachment,
}: {
  entry: Exclude<TimelineRef, { kind: 'task' | 'tool' }>
  groupPos: GroupPos
  isLastAssistant: boolean
  onPreviewAttachment?: (target: AttachmentPreviewTarget) => void
}) {
  const key = timelineKey(entry)
  let inner: ReactNode
  if (entry.kind === 'message') {
    inner = <MessageRow id={entry.id} isLastAssistant={isLastAssistant} onPreviewAttachment={onPreviewAttachment} />
  } else if (entry.kind === 'thinking') inner = <ThinkingBlock thinkingKey={entry.key} />
  else if (entry.kind === 'approval') inner = <ApprovalRow id={entry.id} />
  else inner = <CompactionRow seq={entry.seq} />
  return (
    <ThreadRow rowKey={key} data-gpos={groupPos ?? undefined}>
      {inner}
    </ThreadRow>
  )
})

// 任务段入口：一个任务段一张清单，FLIP key 取段首任务 id
export const TaskEntry = memo(function TaskEntry({ taskIds, groupPos }: { taskIds: string[]; groupPos: GroupPos }) {
  return (
    <ThreadRow rowKey={taskIds[0]!} data-gpos={groupPos ?? undefined}>
      <TaskBlock taskIds={taskIds} />
    </ThreadRow>
  )
})
