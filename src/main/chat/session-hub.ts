import type { ImageContent } from '@earendil-works/pi-ai'
import type { SessionManager } from '@earendil-works/pi-coding-agent'
import type {
  ApprovalSource,
  ChatCheckpointEvent,
  ChatChunkEvent,
  ChatCompactionEvent,
  ChatContextStatus,
  ChatNoticeEvent,
  ChatStopReason,
  ChatStreamEvent,
  ChatThinkingEvent,
  ImChannel,
} from '../../shared/protocol.ts'
import type { McpRuntimeStatus } from '../mcp/service.ts'
import { readActivePauseCheckpoint } from './checkpoint.ts'
import { createRouter, type PendingInputInfo, type Router, type RouterOptions } from './router.ts'
import {
  isProactiveAssistantMessage,
  PROACTIVE_MESSAGE_PROVIDER,
  TASK_REPORT_PREFIX,
  toHistoryMessages,
} from './pi-shared.ts'
import { createLogger } from '../logger.ts'

const hubLog = createLogger('session-hub')

export const DEFAULT_MAX_ACTIVE_IM_ROUTERS = 4
export const DEFAULT_IM_IDLE_TTL_MS = 15 * 60 * 1000

export interface SessionReplyResult {
  sessionId: string
  messageId: string
  text: string
  stopReason: ChatStopReason
}

export type SessionReplyListener = (reply: SessionReplyResult) => void

export interface DesktopSessionCallbacks {
  onChunk: (event: ChatChunkEvent) => void
  onNotice: (event: ChatNoticeEvent) => void
  onStreamEvent: (event: ChatStreamEvent) => void
  onThinking: (event: ChatThinkingEvent) => void
  onCompaction: (event: ChatCompactionEvent) => void
  onContext: (status: ChatContextStatus) => void
  onCheckpoint: (event: ChatCheckpointEvent) => void
}

export interface SessionHubOptions {
  buildRouterOptions: (params: {
    source: ApprovalSource
    sessionId?: string
    newSession?: boolean
    cwd?: string
    uiBlocksEnabled: boolean
    callbacks: DesktopSessionCallbacks & { onTurnSettled?: () => void }
    getBoundSessionId: () => string | undefined
  }) => Omit<RouterOptions, 'onChunk' | 'onNotice'> & Pick<RouterOptions, 'onChunk' | 'onNotice'>
  desktopCallbacks: DesktopSessionCallbacks
  onTurnSettled?: () => void
  onSessionEnded?: (sessionId: string, ms: number) => void
  onSessionPaused?: (sessionId: string) => void
  hasActiveTasks?: (sessionId: string) => boolean
  hasDiskPauseCheckpoint?: (sessionId: string) => boolean
  getConfigRevision?: () => number
  maxActiveImRouters?: number
  imIdleTtlMs?: number
  now?: () => number
}

interface PendingTurnCollector {
  chunks: string[]
  resolve: (reply: SessionReplyResult) => void
}

interface EarlyTurnBuffer {
  chunks: string[]
  done: boolean
  stopReason: ChatStopReason
}

type SessionHolder = 'desktop' | 'im' | 'automation'

interface ManagedSession {
  sessionId: string
  router: Router
  source: ApprovalSource
  holders: Set<SessionHolder>
  configRevision: number
  lastActiveAt: number
  awaitingSendIds: number
  earlyTurns: Map<string, EarlyTurnBuffer>
  pendingTurns: Map<string, PendingTurnCollector>
  unsolicitedChunks: Map<string, string[]>
  replyListeners: Set<SessionReplyListener>
}

export interface SessionHub {
  /** 获取或创建桌面当前会话 Router（若目标会话已被 IM 池持有，直接复用同一实例避免双写 .jsonl） */
  acquireDesktopRouter: (params: {
    target?: { new: true } | { resumeId: string } | null
    defaultResumeSessionId?: string
    uiBlocksEnabled: boolean
    configRevision: number
  }) => Promise<Router>
  /** 获取桌面当前已加载的 Router（未加载返回 null） */
  getDesktopRouter: () => Router | null
  /** 仅释放桌面端对当前会话的占有权；若同时无 IM 引用则立即 dispose */
  releaseDesktopRouter: (expected?: Router) => void
  /** 空闲重建桌面 Router（配置/UI 开关/系统提示词变更） */
  rebuildIdleDesktopRouter: (params: { uiBlocksEnabled: boolean; configRevision: number }) => Promise<Router | null>
  /** 获取或懒创建 IM 通道独立会话 Router（uiBlocksEnabled=false，受并发上限与空闲 LRU 管控） */
  acquireImSession: (params: {
    channel: ImChannel
    sessionId?: string
    newSession?: boolean
    configRevision: number
  }) => Promise<{ sessionId: string; router: Router }>
  /** 向 IM 绑定会话发送消息并收集该回合完整文本回复 */
  sendImMessage: (params: {
    channel: ImChannel
    sessionId?: string
    newSession?: boolean
    text: string
    images?: ImageContent[]
    configRevision: number
  }) => Promise<SessionReplyResult>
  /** 执行一次自动化回合（优先复用既有绑定会话，未在运行期间被桌面或 IM 占用则完成后释放） */
  runAutomationTurn: (params: {
    prompt: string
    sessionId?: string
    configRevision: number
    onSessionCreated?: (sessionId: string) => void
  }) => Promise<SessionReplyResult>
  /** 按 sessionId 定位活跃 Router（供已知 IM 定向回注；未加载的 IM 会话按需恢复） */
  resolveRouterForSession: (sessionId: string) => Promise<Router | null>
  /** 桌面按来源会话暂存待转述任务，空闲且无排队用户输入时合并转述；IM 定向回注；无目标禁止向桌面兜底 */
  notifyTaskReport: (info: { taskId: string; sessionId?: string; text: string }) => void
  getPendingDesktopInputCount: (sessionId: string) => number
  /** 仅移除该会话桌面来源的缓冲追问（保留其它来源与当前回答），原文按序写入内存草稿 */
  cancelDesktopPendingInputs: (sessionId: string) => PendingInputInfo[]
  /** 单次消费会话内存草稿 */
  consumeSessionDraft: (sessionId: string) => string | undefined
  /** 订阅某会话的异步助手回复（例如后台 Worker 完成后回注触发的转述回复） */
  subscribeSessionReplies: (sessionId: string, listener: SessionReplyListener) => () => void
  /** 停止并清理某会话（删除会话前调用） */
  disposeSession: (sessionId: string) => Promise<void>
  /** 淘汰超过空闲 TTL 的 IM Router，释放内存与 MCP stdio 子进程 */
  evictIdleImSessions: (currentNow?: number) => string[]
  /** 当前活跃 IM 会话数（测试与可观测性） */
  getActiveImSessionCount: () => number
  /** 查询指定会话的运行/暂停/任务活动状态（含未加载会话的磁盘暂停检查） */
  getSessionActivityState: (sessionId: string) => {
    exists: boolean
    loaded: boolean
    busy: boolean
    paused: boolean
    hasActiveTasks: boolean
  }
  /** 向指定会话独立追加主动消息（已加载走 Router，未加载直接按精确 SessionManager 落盘） */
  appendProactiveMessage: (params: {
    sessionId: string
    deliveryId: string
    eventId?: string
    text: string
    createdAt?: string
    openSessionManager?: (sessionId: string) => SessionManager | null
  }) => Promise<{ appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }>
  /** 读取指定会话最近若干条普通对话文本（跳过内部注入并剥离元数据块） */
  getRecentDialogueTexts: (
    sessionId: string,
    limit?: number,
    openSessionManager?: (sessionId: string) => SessionManager | null
  ) => Array<{ role: 'user' | 'assistant'; text: string }>
  /** 当前桌面会话 MCP 运行态快照 */
  getDesktopMcpRuntimeStatus: () => McpRuntimeStatus
  /** 进程退出时释放全部会话 */
  disposeAll: () => void
}

export function createSessionHub(options: SessionHubOptions): SessionHub {
  const maxActiveImRouters = Math.max(1, options.maxActiveImRouters ?? DEFAULT_MAX_ACTIVE_IM_ROUTERS)
  const imIdleTtlMs = Math.max(1000, options.imIdleTtlMs ?? DEFAULT_IM_IDLE_TTL_MS)
  const now = options.now ?? Date.now

  const sessions = new Map<string, ManagedSession>()
  const creatingBySessionId = new Map<string, Promise<ManagedSession>>()
  const sessionReplyListeners = new Map<string, Set<SessionReplyListener>>()
  const knownImChannels = new Map<string, ImChannel>()
  const pendingDesktopReports = new Map<string, Map<string, string>>()
  const reportFlushScheduled = new Set<string>()
  const desktopDrafts = new Map<string, string>()
  let desktopSessionId: string | null = null
  let desktopCreationPromise: Promise<Router> | null = null

  const sweepTimer = setInterval(
    () => {
      evictIdleImSessions()
    },
    Math.min(imIdleTtlMs, 60_000)
  )
  sweepTimer.unref?.()

  function getOrCreateReplyListenerSet(sessionId: string): Set<SessionReplyListener> {
    let set = sessionReplyListeners.get(sessionId)
    if (!set) {
      set = new Set()
      sessionReplyListeners.set(sessionId, set)
    }
    return set
  }

  function handleChunk(entry: ManagedSession, event: ChatChunkEvent): void {
    entry.lastActiveAt = now()
    if (entry.holders.has('desktop') && desktopSessionId === entry.sessionId) {
      options.desktopCallbacks.onChunk(event)
    }
    const pending = entry.pendingTurns.get(event.messageId)
    if (pending) {
      if (event.delta) pending.chunks.push(event.delta)
      if (event.done) {
        entry.pendingTurns.delete(event.messageId)
        pending.resolve({
          sessionId: entry.sessionId,
          messageId: event.messageId,
          text: pending.chunks.join(''),
          stopReason: event.stopReason ?? 'stop',
        })
      }
      return
    }
    if (entry.awaitingSendIds > 0) {
      let early = entry.earlyTurns.get(event.messageId)
      if (!early) {
        early = { chunks: [], done: false, stopReason: 'stop' }
        entry.earlyTurns.set(event.messageId, early)
      }
      if (event.delta) early.chunks.push(event.delta)
      if (event.done) {
        early.done = true
        early.stopReason = event.stopReason ?? 'stop'
      }
      return
    }
    // 非 sendImMessage 主动发起的回合（例如后台 Worker 完成后回注给 IM Router 的转述回复）
    const listeners = sessionReplyListeners.get(entry.sessionId)
    if (!listeners || listeners.size === 0) return
    let buf = entry.unsolicitedChunks.get(event.messageId)
    if (!buf) {
      buf = []
      entry.unsolicitedChunks.set(event.messageId, buf)
    }
    if (event.delta) buf.push(event.delta)
    if (event.done) {
      entry.unsolicitedChunks.delete(event.messageId)
      const reply: SessionReplyResult = {
        sessionId: entry.sessionId,
        messageId: event.messageId,
        text: buf.join(''),
        stopReason: event.stopReason ?? 'stop',
      }
      for (const listener of listeners) {
        listener(reply)
      }
    }
  }

  function isImOriginSession(sessionId: string, entry: ManagedSession | undefined): boolean {
    if (knownImChannels.has(sessionId)) return true
    return entry?.source === 'wechat' || entry?.source === 'qq'
  }

  function scheduleReportFlush(sessionId: string): void {
    if (reportFlushScheduled.has(sessionId)) return
    reportFlushScheduled.add(sessionId)
    setImmediate(() => {
      reportFlushScheduled.delete(sessionId)
      flushDesktopReports(sessionId)
    })
  }

  function flushDesktopReports(sessionId: string): void {
    const map = pendingDesktopReports.get(sessionId)
    if (!map || map.size === 0) return
    const entry = sessions.get(sessionId)
    if (!entry || desktopSessionId !== sessionId || !entry.holders.has('desktop')) {
      pendingDesktopReports.delete(sessionId)
      return
    }
    if (!entry.router.isIdle()) return
    const texts = [...map.values()]
    pendingDesktopReports.delete(sessionId)
    const body = texts
      .map((t) => (t.startsWith(TASK_REPORT_PREFIX) ? t.slice(TASK_REPORT_PREFIX.length).trim() : t.trim()))
      .join('\n')
    const combined = `${TASK_REPORT_PREFIX} ${body}`
    void entry.router.send(combined, undefined, { source: 'desktop' }).catch((err: unknown) => {
      hubLog.warn('desktop task report summary send failed:', err)
    })
  }

  function notifyTaskReport(info: { taskId: string; sessionId?: string; text: string }): void {
    const sessionId = info.sessionId
    if (!sessionId) return
    const entry = sessions.get(sessionId)
    if (isImOriginSession(sessionId, entry)) {
      void resolveRouterForSession(sessionId)
        .then((target) => (target ? target.send(info.text) : undefined))
        .catch((err: unknown) => {
          hubLog.warn('IM task report targeted injection failed:', err)
        })
      return
    }
    if (!entry || !entry.holders.has('desktop') || desktopSessionId !== sessionId) return
    let map = pendingDesktopReports.get(sessionId)
    if (!map) {
      map = new Map()
      pendingDesktopReports.set(sessionId, map)
    }
    map.set(info.taskId, info.text)
    scheduleReportFlush(sessionId)
  }

  function getPendingDesktopInputCount(sessionId: string): number {
    return sessions.get(sessionId)?.router.getPendingInputs({ source: 'desktop' }).length ?? 0
  }

  function cancelDesktopPendingInputs(sessionId: string): PendingInputInfo[] {
    const entry = sessions.get(sessionId)
    if (!entry) return []
    const cancelled = entry.router.cancelPendingInputs({ source: 'desktop' })
    if (cancelled.length === 0) return cancelled
    for (const item of cancelled) {
      entry.earlyTurns.delete(item.id)
      const pendingTurn = entry.pendingTurns.get(item.id)
      if (pendingTurn) {
        entry.pendingTurns.delete(item.id)
        pendingTurn.resolve({
          sessionId,
          messageId: item.id,
          text: pendingTurn.chunks.join(''),
          stopReason: 'aborted',
        })
      }
    }
    const joined = cancelled.map((item) => item.text).join('\n\n')
    const prevDraft = desktopDrafts.get(sessionId)
    desktopDrafts.set(sessionId, prevDraft ? `${prevDraft}\n\n${joined}` : joined)
    return cancelled
  }

  function consumeSessionDraft(sessionId: string): string | undefined {
    const draft = desktopDrafts.get(sessionId)
    if (draft !== undefined) desktopDrafts.delete(sessionId)
    return draft
  }

  function releaseHolder(entry: ManagedSession, holder: SessionHolder): void {
    if (holder === 'desktop') pendingDesktopReports.delete(entry.sessionId)
    entry.holders.delete(holder)
    if (entry.holders.size === 0 && entry.pendingTurns.size === 0 && entry.awaitingSendIds === 0) {
      if (sessions.get(entry.sessionId) === entry) {
        sessions.delete(entry.sessionId)
      }
      entry.router.dispose()
    }
  }

  function evictOneIdleImSession(excludeSessionId?: string): boolean {
    let oldest: ManagedSession | null = null
    for (const entry of sessions.values()) {
      if (!entry.holders.has('im') || entry.holders.has('desktop') || entry.holders.has('automation')) continue
      if (entry.sessionId === excludeSessionId) continue
      if (!entry.router.isIdle() || entry.pendingTurns.size > 0) continue
      if (!oldest || entry.lastActiveAt < oldest.lastActiveAt) {
        oldest = entry
      }
    }
    if (!oldest) return false
    sessions.delete(oldest.sessionId)
    oldest.router.dispose()
    return true
  }

  function countImOnlySessions(): number {
    let count = 0
    for (const entry of sessions.values()) {
      if (entry.holders.has('im')) count += 1
    }
    return count
  }

  function evictIdleImSessions(currentNow = now()): string[] {
    const evicted: string[] = []
    for (const entry of [...sessions.values()]) {
      if (!entry.holders.has('im') || entry.holders.has('desktop') || entry.holders.has('automation')) continue
      if (!entry.router.isIdle() || entry.pendingTurns.size > 0) continue
      if (currentNow - entry.lastActiveAt < imIdleTtlMs) continue
      sessions.delete(entry.sessionId)
      entry.router.dispose()
      evicted.push(entry.sessionId)
    }
    return evicted
  }

  async function spawnManagedSession(params: {
    source: ApprovalSource
    holders: SessionHolder[]
    resumeSessionId?: string
    newSession?: boolean
    cwd?: string
    uiBlocksEnabled: boolean
    configRevision: number
  }): Promise<ManagedSession> {
    const isDesktop = params.holders.includes('desktop')
    const isIm = params.holders.includes('im')
    if (isIm) {
      while (countImOnlySessions() >= maxActiveImRouters) {
        if (!evictOneIdleImSession(params.resumeSessionId)) break
      }
    }
    let entryRef: ManagedSession | null = null
    let boundSessionId: string | undefined = params.resumeSessionId
    const isCurrentDesktop = (): boolean =>
      entryRef ? entryRef.holders.has('desktop') && desktopSessionId === entryRef.sessionId : isDesktop
    const callbacks: DesktopSessionCallbacks & { onTurnSettled?: () => void } = {
      onChunk: (event) => {
        if (entryRef) handleChunk(entryRef, event)
        else if (isDesktop) options.desktopCallbacks.onChunk(event)
      },
      onNotice: (event) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onNotice(event)
      },
      onStreamEvent: (event) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onStreamEvent(event)
      },
      onThinking: (event) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onThinking(event)
      },
      onCompaction: (event) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onCompaction(event)
      },
      onContext: (status) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onContext(status)
      },
      onCheckpoint: (event) => {
        if (isCurrentDesktop()) options.desktopCallbacks.onCheckpoint(event)
      },
      onTurnSettled: () => {
        if (entryRef) {
          entryRef.lastActiveAt = now()
          if (entryRef.router.getCheckpoint() !== null) {
            options.onSessionPaused?.(entryRef.sessionId)
          } else {
            options.onSessionEnded?.(entryRef.sessionId, now())
          }
          scheduleReportFlush(entryRef.sessionId)
        }
        options.onTurnSettled?.()
      },
    }

    const routerOptions = options.buildRouterOptions({
      source: params.source,
      sessionId: params.resumeSessionId,
      newSession: params.newSession,
      cwd: params.cwd,
      uiBlocksEnabled: params.uiBlocksEnabled,
      callbacks,
      getBoundSessionId: () => boundSessionId,
    })
    const router = await createRouter(routerOptions)
    const actualSessionId = router.getSessionId()
    boundSessionId = actualSessionId
    const entry: ManagedSession = {
      sessionId: actualSessionId,
      router,
      source: params.source,
      holders: new Set(params.holders),
      configRevision: params.configRevision,
      lastActiveAt: now(),
      awaitingSendIds: 0,
      earlyTurns: new Map(),
      pendingTurns: new Map(),
      unsolicitedChunks: new Map(),
      replyListeners: getOrCreateReplyListenerSet(actualSessionId),
    }
    entryRef = entry
    sessions.set(actualSessionId, entry)
    if (isIm && params.source !== 'desktop' && params.source !== 'automation') {
      knownImChannels.set(actualSessionId, params.source)
    }
    return entry
  }

  function detachPreviousDesktop(nextSessionId: string | null): void {
    if (!desktopSessionId || desktopSessionId === nextSessionId) return
    const prev = sessions.get(desktopSessionId)
    desktopSessionId = nextSessionId
    if (!prev) return
    releaseHolder(prev, 'desktop')
  }

  async function acquireDesktopRouter(params: {
    target?: { new: true } | { resumeId: string } | null
    defaultResumeSessionId?: string
    uiBlocksEnabled: boolean
    configRevision: number
  }): Promise<Router> {
    if (!params.target && desktopSessionId) {
      const existing = sessions.get(desktopSessionId)
      if (existing) {
        existing.lastActiveAt = now()
        return existing.router
      }
    }
    if (!params.target && desktopCreationPromise) {
      return desktopCreationPromise
    }

    const run = (async (): Promise<Router> => {
      const isNew = params.target !== null && params.target !== undefined && 'new' in params.target
      const resumeId =
        params.target && 'resumeId' in params.target
          ? params.target.resumeId
          : isNew
            ? undefined
            : params.defaultResumeSessionId

      // 共享同一会话时直接复用既有活跃 Router，防止同一 .jsonl 被双写
      if (resumeId && sessions.has(resumeId)) {
        const shared = sessions.get(resumeId)!
        detachPreviousDesktop(shared.sessionId)
        shared.holders.add('desktop')
        shared.lastActiveAt = now()
        desktopSessionId = shared.sessionId
        return shared.router
      }

      if (resumeId && creatingBySessionId.has(resumeId)) {
        const shared = await creatingBySessionId.get(resumeId)!
        detachPreviousDesktop(shared.sessionId)
        shared.holders.add('desktop')
        shared.lastActiveAt = now()
        desktopSessionId = shared.sessionId
        return shared.router
      }

      detachPreviousDesktop(null)
      const entry = await spawnManagedSession({
        source: 'desktop',
        holders: ['desktop'],
        resumeSessionId: resumeId,
        newSession: isNew,
        uiBlocksEnabled: params.uiBlocksEnabled,
        configRevision: params.configRevision,
      })
      desktopSessionId = entry.sessionId
      return entry.router
    })()

    desktopCreationPromise = run
    try {
      return await run
    } finally {
      if (desktopCreationPromise === run) desktopCreationPromise = null
    }
  }

  function getDesktopRouter(): Router | null {
    if (!desktopSessionId) return null
    return sessions.get(desktopSessionId)?.router ?? null
  }

  function releaseDesktopRouter(expected?: Router): void {
    if (!desktopSessionId) return
    const entry = sessions.get(desktopSessionId)
    if (!entry) {
      desktopSessionId = null
      return
    }
    if (expected && entry.router !== expected) return
    desktopSessionId = null
    releaseHolder(entry, 'desktop')
  }

  async function rebuildIdleDesktopRouter(params: {
    uiBlocksEnabled: boolean
    configRevision: number
  }): Promise<Router | null> {
    if (!desktopSessionId) return null
    const current = sessions.get(desktopSessionId)
    if (!current || !current.router.isIdle() || current.pendingTurns.size > 0) return null
    const sessionId = current.sessionId
    const nextHolders = [...current.holders]
    const source = current.source
    sessions.delete(sessionId)
    current.router.dispose()
    const rebuilt = await spawnManagedSession({
      source,
      holders: nextHolders,
      resumeSessionId: sessionId,
      newSession: false,
      uiBlocksEnabled: params.uiBlocksEnabled,
      configRevision: params.configRevision,
    })
    desktopSessionId = rebuilt.sessionId
    return rebuilt.router
  }

  async function acquireImSession(params: {
    channel: ImChannel
    sessionId?: string
    newSession?: boolean
    configRevision: number
  }): Promise<{ sessionId: string; router: Router }> {
    const resumeId = params.newSession ? undefined : params.sessionId
    if (resumeId) {
      knownImChannels.set(resumeId, params.channel)
      const existing = sessions.get(resumeId)
      if (existing) {
        // 若配置更新且 IM Router 处于空闲态（且不是桌面或自动化占用态），热重建以应用最新模型/技能/MCP
        if (
          existing.configRevision !== params.configRevision &&
          !existing.holders.has('desktop') &&
          !existing.holders.has('automation') &&
          existing.router.isIdle() &&
          existing.pendingTurns.size === 0
        ) {
          sessions.delete(resumeId)
          existing.router.dispose()
        } else {
          existing.holders.add('im')
          existing.lastActiveAt = now()
          return { sessionId: existing.sessionId, router: existing.router }
        }
      }
      const inflight = creatingBySessionId.get(resumeId)
      if (inflight) {
        const created = await inflight
        created.holders.add('im')
        created.lastActiveAt = now()
        return { sessionId: created.sessionId, router: created.router }
      }
    }

    const promise = spawnManagedSession({
      source: params.channel,
      holders: ['im'],
      resumeSessionId: resumeId,
      newSession: params.newSession || !resumeId,
      uiBlocksEnabled: false,
      configRevision: params.configRevision,
    })
    if (resumeId) creatingBySessionId.set(resumeId, promise)
    try {
      const entry = await promise
      return { sessionId: entry.sessionId, router: entry.router }
    } finally {
      if (resumeId && creatingBySessionId.get(resumeId) === promise) {
        creatingBySessionId.delete(resumeId)
      }
    }
  }

  function collectRouterTurn(
    entry: ManagedSession,
    text: string,
    source: ApprovalSource,
    images?: ImageContent[]
  ): Promise<SessionReplyResult> {
    entry.lastActiveAt = now()
    entry.awaitingSendIds += 1
    return new Promise<SessionReplyResult>((resolve, reject) => {
      const collector: PendingTurnCollector = { chunks: [], resolve }
      entry.router
        .send(text, images, { source })
        .then((id) => {
          entry.awaitingSendIds = Math.max(0, entry.awaitingSendIds - 1)
          const early = entry.earlyTurns.get(id)
          if (early) {
            entry.earlyTurns.delete(id)
            if (early.done) {
              resolve({
                sessionId: entry.sessionId,
                messageId: id,
                text: early.chunks.join(''),
                stopReason: early.stopReason,
              })
              return
            }
            collector.chunks.push(...early.chunks)
          }
          entry.pendingTurns.set(id, collector)
        })
        .catch((err) => {
          entry.awaitingSendIds = Math.max(0, entry.awaitingSendIds - 1)
          reject(err)
        })
    })
  }

  async function sendImMessage(params: {
    channel: ImChannel
    sessionId?: string
    newSession?: boolean
    text: string
    images?: ImageContent[]
    configRevision: number
  }): Promise<SessionReplyResult> {
    const { sessionId } = await acquireImSession({
      channel: params.channel,
      sessionId: params.sessionId,
      newSession: params.newSession,
      configRevision: params.configRevision,
    })
    const entry = sessions.get(sessionId)
    if (!entry) throw new Error(`会话不可用：${sessionId}`)
    return collectRouterTurn(entry, params.text, params.channel, params.images)
  }

  async function runAutomationTurn(params: {
    prompt: string
    sessionId?: string
    configRevision: number
    onSessionCreated?: (sessionId: string) => void
  }): Promise<SessionReplyResult> {
    let entry: ManagedSession | undefined
    const targetSessionId = params.sessionId
    if (targetSessionId) {
      entry = sessions.get(targetSessionId)
      if (!entry) {
        const inflight = creatingBySessionId.get(targetSessionId)
        if (inflight) entry = await inflight
      }
      if (!entry) {
        const promise = spawnManagedSession({
          source: 'automation',
          holders: ['automation'],
          resumeSessionId: targetSessionId,
          newSession: false,
          uiBlocksEnabled: false,
          configRevision: params.configRevision,
        })
        creatingBySessionId.set(targetSessionId, promise)
        try {
          entry = await promise
        } finally {
          if (creatingBySessionId.get(targetSessionId) === promise) {
            creatingBySessionId.delete(targetSessionId)
          }
        }
      } else {
        entry.holders.add('automation')
      }
    } else {
      entry = await spawnManagedSession({
        source: 'automation',
        holders: ['automation'],
        newSession: true,
        uiBlocksEnabled: false,
        configRevision: params.configRevision,
      })
    }

    try {
      params.onSessionCreated?.(entry.sessionId)
      return await collectRouterTurn(entry, params.prompt, 'automation')
    } finally {
      releaseHolder(entry, 'automation')
    }
  }

  async function resolveRouterForSession(sessionId: string): Promise<Router | null> {
    const loaded = sessions.get(sessionId)
    if (loaded) {
      loaded.lastActiveAt = now()
      return loaded.router
    }
    const inflight = creatingBySessionId.get(sessionId)
    if (inflight) {
      const entry = await inflight
      return entry.router
    }
    // 仅对已知 IM 会话按需恢复（桌面已切走的历史会话不强制抢回，避免干扰当前桌面或泄漏资源）
    const channel = knownImChannels.get(sessionId)
    if (!channel) return null
    const acquired = await acquireImSession({
      channel,
      sessionId,
      configRevision: options.getConfigRevision?.() ?? 0,
    })
    return acquired.router
  }

  function subscribeSessionReplies(sessionId: string, listener: SessionReplyListener): () => void {
    const set = getOrCreateReplyListenerSet(sessionId)
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) sessionReplyListeners.delete(sessionId)
    }
  }

  async function disposeSession(sessionId: string): Promise<void> {
    pendingDesktopReports.delete(sessionId)
    desktopDrafts.delete(sessionId)
    const entry = sessions.get(sessionId)
    if (!entry) return
    sessions.delete(sessionId)
    if (desktopSessionId === sessionId) desktopSessionId = null
    await entry.router.stopRun().catch(() => {})
    entry.router.dispose()
    for (const [messageId, collector] of entry.pendingTurns) {
      collector.resolve({
        sessionId,
        messageId,
        text: collector.chunks.join(''),
        stopReason: 'aborted',
      })
    }
    entry.pendingTurns.clear()
  }

  function getActiveImSessionCount(): number {
    return countImOnlySessions()
  }

  function getSessionActivityState(sessionId: string): {
    exists: boolean
    loaded: boolean
    busy: boolean
    paused: boolean
    hasActiveTasks: boolean
  } {
    const entry = sessions.get(sessionId)
    const hasActiveTasks = options.hasActiveTasks?.(sessionId) ?? false
    if (entry) {
      const busy = !entry.router.isIdle() || entry.pendingTurns.size > 0 || entry.awaitingSendIds > 0
      const paused = entry.router.getCheckpoint() !== null
      return { exists: true, loaded: true, busy, paused, hasActiveTasks }
    }
    const paused = options.hasDiskPauseCheckpoint?.(sessionId) ?? false
    return { exists: false, loaded: false, busy: false, paused, hasActiveTasks }
  }

  async function appendProactiveMessage(params: {
    sessionId: string
    deliveryId: string
    eventId?: string
    text: string
    createdAt?: string
    openSessionManager?: (sessionId: string) => SessionManager | null
  }): Promise<{ appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }> {
    const inflight = creatingBySessionId.get(params.sessionId)
    if (inflight) {
      await inflight.catch(() => undefined)
    }
    if (desktopCreationPromise) {
      await desktopCreationPromise.catch(() => undefined)
    }
    const loaded = sessions.get(params.sessionId)
    if (loaded) {
      const res = loaded.router.appendProactiveMessage({
        deliveryId: params.deliveryId,
        eventId: params.eventId,
        text: params.text,
        createdAt: params.createdAt,
      })
      if (!res.appended && res.reason === 'disposed') {
        return { appended: false, reason: 'missing' }
      }
      return { appended: res.appended, ...(res.reason && res.reason !== 'disposed' ? { reason: res.reason } : {}) }
    }
    const sm = params.openSessionManager?.(params.sessionId) ?? null
    if (!sm) return { appended: false, reason: 'missing' }
    if (readActivePauseCheckpoint(sm) !== null) return { appended: false, reason: 'paused' }
    const duplicate = sm
      .getBranch()
      .some(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'assistant' &&
          isProactiveAssistantMessage(entry.message) &&
          entry.message.model === params.deliveryId
      )
    if (duplicate) return { appended: false, reason: 'duplicate' }
    const parsedTime = params.createdAt ? Date.parse(params.createdAt) : Number.NaN
    const timestamp = Number.isFinite(parsedTime) ? parsedTime : now()
    sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: params.text }],
      api: 'openai-completions',
      provider: PROACTIVE_MESSAGE_PROVIDER,
      model: params.deliveryId,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp,
    })
    return { appended: true }
  }

  function getRecentDialogueTexts(
    sessionId: string,
    limit = 10,
    openSessionManager?: (sessionId: string) => SessionManager | null
  ): Array<{ role: 'user' | 'assistant'; text: string }> {
    const safeLimit = Math.max(0, Math.floor(limit))
    if (safeLimit === 0) return []
    const loaded = sessions.get(sessionId)
    const history = loaded
      ? loaded.router.getHistory()
      : (() => {
          const sm = openSessionManager?.(sessionId) ?? null
          if (!sm) return []
          return toHistoryMessages(sm.buildSessionProjection().messages)
        })()
    const out: Array<{ role: 'user' | 'assistant'; text: string }> = []
    for (const msg of history) {
      if (msg.role !== 'user' && msg.role !== 'assistant') continue
      const text = msg.content.trim()
      if (!text) continue
      out.push({ role: msg.role, text })
    }
    return out.slice(-safeLimit)
  }

  function getDesktopMcpRuntimeStatus(): McpRuntimeStatus {
    return getDesktopRouter()?.getMcpRuntimeStatus() ?? { activeToolNames: [], errors: {} }
  }

  function disposeAll(): void {
    clearInterval(sweepTimer)
    pendingDesktopReports.clear()
    reportFlushScheduled.clear()
    desktopDrafts.clear()
    desktopSessionId = null
    for (const entry of sessions.values()) {
      entry.router.dispose()
    }
    sessions.clear()
    sessionReplyListeners.clear()
  }

  return {
    acquireDesktopRouter,
    getDesktopRouter,
    releaseDesktopRouter,
    rebuildIdleDesktopRouter,
    acquireImSession,
    sendImMessage,
    runAutomationTurn,
    resolveRouterForSession,
    notifyTaskReport,
    getPendingDesktopInputCount,
    cancelDesktopPendingInputs,
    consumeSessionDraft,
    subscribeSessionReplies,
    disposeSession,
    evictIdleImSessions,
    getActiveImSessionCount,
    getSessionActivityState,
    appendProactiveMessage,
    getRecentDialogueTexts,
    getDesktopMcpRuntimeStatus,
    disposeAll,
  }
}
