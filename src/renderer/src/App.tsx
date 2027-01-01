import { SubagentDetailDrawer } from '@/components/chat/subagent-detail'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Alert, AlertClose, AlertContent, AlertDescription, AlertIcon } from '@/components/motion/alert'
import { AutomationsView } from '@/components/automations/automations-view'
import { MessageScroller } from '@/components/agents/message-scroller'
import { AttachmentPreviewModal, type AttachmentPreviewTarget } from '@/components/chat/attachment-cards'
import { ChatInput } from '@/components/chat/chat-input'
import { EmptyHero } from '@/components/chat/empty-hero'
import { AwaitingRow, CheckpointBar, TaskEntry, TimelineEntry, ToolGroupEntry } from '@/components/chat/rows'
import { SkillHoverCard } from '@/components/chat/skill-hover-card'
import { useStreamActivity } from '@/components/chat/stream-text'
import { BubbleMenuHost } from '@/components/chat/chat-menu'
import { AppShell } from '@/components/layout/app-shell'
import { ViewTransition } from '@/components/layout/view-transition'
import { ToastHost } from '@/components/motion/toast'
import { useDirection } from '@/lib/hooks/use-direction'
import { useAutomationsStore } from '@/stores/automations-store'
import { selectSessionHasRichAttachments, useAttachmentStore } from '@/stores/attachment-store'
import { useChatStore, groupPositions, timelineKey, selectStreamingActive, type TimelineRef } from '@/stores/chat-store'
import { selectSessionUploads, useKnowledgeUploadStore } from '@/stores/knowledge-upload-store'
import { useMemoryStore } from '@/stores/memory-store'
import { useSkillsStore } from '@/stores/skills-store'
import { bindThreadContainer, runThreadFlip, suppressNextEntrances } from '@/lib/chat-flip'
import { notifyContentGrew, registerScrollElement } from '@/lib/chat-scroll'

export function App() {
  const refs = useChatStore((s) => s.timelineRefs)
  // 最后一个 assistant 消息的 id：选择器返回原始值，chunk 改写消息内容不会触发重渲染，
  // 仅结构变化（refs 增删）时变化
  const lastAssistantId = useChatStore((s) => {
    for (let i = s.timelineRefs.length - 1; i >= 0; i--) {
      const ref = s.timelineRefs[i]
      if (ref.kind !== 'message') continue
      const message = s.messagesById[ref.id]
      if (message && message.role === 'assistant' && !message.summary) return message.id
    }
    return null
  })
  const awaitingReply = useChatStore((s) => s.awaitingReply)
  const checkpoint = useChatStore((s) => s.checkpoint)
  const lastAssistantAborted = useChatStore((s) => {
    if (!lastAssistantId) return false
    const msg = s.messagesById[lastAssistantId]
    return Boolean(msg && msg.stopReason === 'aborted')
  })
  const currentSessionId = useChatStore((s) => s.currentSessionId)
  const hasStagedUploads = useKnowledgeUploadStore((s) => selectSessionUploads(s, currentSessionId).length > 0)
  const hasStagedRich = useAttachmentStore((s) => selectSessionHasRichAttachments(s, currentSessionId))
  const [timelinePreview, setTimelinePreview] = useState<AttachmentPreviewTarget | null>(null)
  const [activeView, setActiveView] = useState<'chat' | 'automations'>('chat')
  const initAutomations = useAutomationsStore((s) => s.init)
  const unreadAutomationsCount = useAutomationsStore((s) => s.unreadCount)
  const historyLoaded = useChatStore((s) => s.historyLoaded)
  const historyRevision = useChatStore((s) => s.historyRevision)
  const streamingActive = useChatStore(selectStreamingActive)
  const streamActive = useStreamActivity()
  const setupNotice = useChatStore((s) => s.setupNotice)
  const notice = useChatStore((s) => s.notice)
  const dismissNotice = useChatStore((s) => s.dismissNotice)
  const applyChatChunk = useChatStore((s) => s.applyChatChunk)
  const applyChatStream = useChatStore((s) => s.applyChatStream)
  const applyChatSubagentStep = useChatStore((s) => s.applyChatSubagentStep)
  useEffect(() => window.api.onChatSubagentStep(applyChatSubagentStep), [applyChatSubagentStep])
  const applyChatTaskActivity = useChatStore((s) => s.applyChatTaskActivity)
  const applyChatNotice = useChatStore((s) => s.applyChatNotice)
  const applyChatTaskEvent = useChatStore((s) => s.applyChatTaskEvent)
  const applyChatApprovalEvent = useChatStore((s) => s.applyChatApprovalEvent)
  const applyChatCompaction = useChatStore((s) => s.applyChatCompaction)
  const applyChatHistory = useChatStore((s) => s.applyChatHistory)
  const applyChatThinking = useChatStore((s) => s.applyChatThinking)
  const applyChatContext = useChatStore((s) => s.applyChatContext)
  const applyChatUi = useChatStore((s) => s.applyChatUi)
  const applyChatCheckpoint = useChatStore((s) => s.applyChatCheckpoint)
  const hydrateStatus = useChatStore((s) => s.hydrateStatus)

  useEffect(() => window.api.onChatChunk(applyChatChunk), [applyChatChunk])
  useEffect(() => window.api.onChatStream(applyChatStream), [applyChatStream])
  useEffect(() => window.api.onChatTaskActivity(applyChatTaskActivity), [applyChatTaskActivity])
  useEffect(() => window.api.onChatNotice(applyChatNotice), [applyChatNotice])
  useEffect(() => window.api.onChatTaskEvent(applyChatTaskEvent), [applyChatTaskEvent])
  useEffect(() => window.api.onChatApprovalEvent(applyChatApprovalEvent), [applyChatApprovalEvent])
  useEffect(() => window.api.onChatCompaction(applyChatCompaction), [applyChatCompaction])
  useEffect(() => window.api.onChatHistory(applyChatHistory), [applyChatHistory])
  useEffect(() => window.api.onChatThinking(applyChatThinking), [applyChatThinking])
  useEffect(() => window.api.onChatContext(applyChatContext), [applyChatContext])
  useEffect(() => window.api.onChatUi(applyChatUi), [applyChatUi])
  useEffect(() => window.api.onChatCheckpoint(applyChatCheckpoint), [applyChatCheckpoint])
  const initMemory = useMemoryStore((s) => s.init)
  const applyMemoryEvent = useMemoryStore((s) => s.applyEvent)
  const applyKnowledgeImportEvent = useKnowledgeUploadStore((s) => s.applyImportEvent)
  const skills = useSkillsStore((s) => s.skills)
  const loadSkills = useSkillsStore((s) => s.load)
  const loadSkillDetail = useSkillsStore((s) => s.loadDetailCached)
  const timelineViewportRef = useRef<HTMLElement | null>(null)
  // 记忆初始化与事件订阅常驻全局：原入口 MemoryButton 已随记忆迁入设置窗口
  useEffect(() => {
    initMemory()
    return window.api.onMemoryEvent(applyMemoryEvent)
  }, [initMemory, applyMemoryEvent])
  useEffect(() => window.api.onKnowledgeImportEvent(applyKnowledgeImportEvent), [applyKnowledgeImportEvent])
  useEffect(() => initAutomations(), [initAutomations])
  useEffect(() => {
    void loadSkills({ silent: true })
  }, [loadSkills])
  const [statusReady, setStatusReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    let fallbackTimer = 0
    void hydrateStatus()
      .then((status) => {
        if (cancelled) return
        if (status?.sessionId) {
          useKnowledgeUploadStore.getState().bindPendingSession(status.sessionId)
          useAttachmentStore.getState().bindPendingSession(status.sessionId)
        }
      })
      .finally(() => {
        if (cancelled) return
        // 页面重载时主进程 flushToRenderer 幂等跳过，短延迟后兜底放行首屏避免白屏
        fallbackTimer = window.setTimeout(() => setStatusReady(true), 150)
      })
    return () => {
      cancelled = true
      window.clearTimeout(fallbackTimer)
    }
  }, [hydrateStatus])

  // 历史恢复整批到达时抑制入场动画（在 FLIP 之前登记，子行 layout effect 已注册）
  useLayoutEffect(() => {
    if (historyRevision > 0) suppressNextEntrances()
  }, [historyRevision])

  // 结构变更（长度+尾项+等待态）触发线程 FLIP；滚动跟随交给 MessageScroller，
  // 行高度变化由行级 ResizeObserver 经 scheduleThreadFlip 驱动
  const lastRef = refs[refs.length - 1]
  useLayoutEffect(() => {
    runThreadFlip()
  }, [refs.length, lastRef, awaitingReply])
  useEffect(() => {
    notifyContentGrew()
  }, [refs.length, lastRef, awaitingReply])

  const groupPos = groupPositions(refs, useChatStore.getState().messagesById)
  // 稳定引用：内联 ref 回调每次渲染都会被 React 以 null 重挂，会把线程容器打断
  const scrollerRef = useCallback((el: HTMLElement | null) => {
    timelineViewportRef.current = el
    registerScrollElement(el)
    bindThreadContainer(el)
  }, [])

  // 连续 task ref 合成一张任务清单：只在任务段的第一项渲染，后续项跳过
  const taskRunAt = (index: number): string[] | null => {
    const entry = refs[index]
    if (entry?.kind !== 'task') return null
    if (refs[index - 1]?.kind === 'task') return null
    const ids: string[] = []
    for (let i = index; i < refs.length && refs[i]?.kind === 'task'; i++) {
      ids.push((refs[i] as Extract<TimelineRef, { kind: 'task' }>).taskId)
    }
    return ids
  }

  // 连续 tool ref 合成一组工具折叠区：只在工具段第一项渲染，后续项跳过
  const toolRunAt = (index: number): string[] | null => {
    const entry = refs[index]
    if (entry?.kind !== 'tool') return null
    if (refs[index - 1]?.kind === 'tool') return null
    const keys: string[] = []
    for (let i = index; i < refs.length && refs[i]?.kind === 'tool'; i++) {
      keys.push((refs[i] as Extract<TimelineRef, { kind: 'tool' }>).key)
    }
    return keys
  }

  // 历史落定前不抢先挂底部输入框，避免空会话首屏闪现底部输入壳后再跳成居中英雄区；
  // 当前会话一有 PDF 或富附件暂存卡片即立刻切入对话模式，让卡片坐进输入框正上方。
  const hasAnyStaged = hasStagedUploads || hasStagedRich
  const viewReady = historyLoaded || refs.length > 0 || hasAnyStaged || statusReady
  const empty = (historyLoaded || statusReady) && refs.length === 0 && !hasAnyStaged

  // 方向跟随模式：空会话 → 时间线向下。
  const mode = empty ? 'hero' : 'thread'
  const modeDirection = useDirection(mode, (value) => (value === 'thread' ? 1 : 0))

  return (
    <AppShell activeView={activeView} onSelectView={setActiveView} unreadAutomationsCount={unreadAutomationsCount}>
      {activeView === 'automations' ? (
        <AutomationsView onOpenSession={() => setActiveView('chat')} />
      ) : (
        <div className="chat-view relative flex min-h-0 flex-1 flex-col overflow-hidden" data-test="chat-view">
          {(setupNotice || notice) && (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2 px-4 pt-2">
              {setupNotice && (
                <div className="pointer-events-auto" data-test="setup-notice">
                  <Alert variant="warning" className="px-4 py-3 shadow-sm">
                    <AlertIcon />
                    <AlertContent>
                      <AlertDescription>{setupNotice}</AlertDescription>
                    </AlertContent>
                  </Alert>
                </div>
              )}
              {notice && (
                <div className="pointer-events-auto" data-test="notice">
                  <Alert
                    variant={notice.kind === 'router-error' ? 'destructive' : 'warning'}
                    className="px-4 py-3 shadow-sm"
                  >
                    <AlertIcon />
                    <AlertContent>
                      <AlertDescription>{notice.message}</AlertDescription>
                    </AlertContent>
                    <AlertClose onClick={dismissNotice} />
                  </Alert>
                </div>
              )}
            </div>
          )}
          {viewReady ? (
            <ViewTransition viewKey={mode} axis="y" direction={modeDirection}>
              {empty ? (
                <EmptyHero onSend={useChatStore.getState().sendMessage} />
              ) : (
                <>
                  <MessageScroller
                    className="min-h-0 flex-1"
                    label="对话"
                    busy={awaitingReply || streamingActive || streamActive}
                    followOutput
                    smooth={false}
                    viewportRef={scrollerRef}
                    data-test="timeline"
                    viewportClassName="chat-thread-scroll px-6 py-6"
                    contentClassName="chat-thread mx-auto flex w-full flex-col"
                    labels={{ label: '对话', jumpToLatest: '回到最新' }}
                  >
                    {refs.map((entry, i) => {
                      if (entry.kind === 'task') {
                        const taskIds = taskRunAt(i)
                        if (!taskIds) return null
                        return <TaskEntry key={timelineKey(entry)} taskIds={taskIds} groupPos={groupPos[i] ?? null} />
                      }
                      if (entry.kind === 'tool') {
                        const toolKeys = toolRunAt(i)
                        if (!toolKeys) return null
                        return (
                          <ToolGroupEntry key={timelineKey(entry)} toolKeys={toolKeys} groupPos={groupPos[i] ?? null} />
                        )
                      }
                      return (
                        <TimelineEntry
                          key={timelineKey(entry)}
                          entry={entry}
                          groupPos={groupPos[i] ?? null}
                          isLastAssistant={entry.kind === 'message' && entry.id === lastAssistantId}
                          onPreviewAttachment={setTimelinePreview}
                        />
                      )
                    })}
                    {checkpoint !== null &&
                      !awaitingReply &&
                      !streamingActive &&
                      !streamActive &&
                      !lastAssistantAborted && <CheckpointBar />}
                    <AwaitingRow active={awaitingReply} />
                  </MessageScroller>
                  <ChatInput onSend={useChatStore.getState().sendMessage} />
                  <SkillHoverCard
                    containerRef={timelineViewportRef}
                    skills={skills}
                    loadDetailCached={loadSkillDetail}
                    closeSignal={historyRevision}
                  />
                </>
              )}
            </ViewTransition>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col" />
          )}
        </div>
      )}
      <AttachmentPreviewModal preview={timelinePreview} onClose={() => setTimelinePreview(null)} />
      <BubbleMenuHost />
      <ToastHost />
      <SubagentDetailDrawer />
    </AppShell>
  )
}

export default App
