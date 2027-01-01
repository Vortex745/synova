import type { ImageContent } from '@earendil-works/pi-ai'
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
import { createRouter, type Router, type RouterOptions } from './router.ts'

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

interface ManagedSession {
  sessionId: string
  router: Router
  source: ApprovalSource
  isDesktop: boolean
  isIm: boolean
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
  /** 按 sessionId 定位活跃 Router（供 TaskDispatcher 定向回注；未加载的 IM 会话按需恢复） */
  resolveRouterForSession: (sessionId: string) => Promise<Router | null>
  /** 订阅某会话的异步助手回复（例如后台 Worker 完成后回注触发的转述回复） */
  subscribeSessionReplies: (sessionId: string, listener: SessionReplyListener) => () => void
  /** 停止并清理某会话（删除会话前调用） */
  disposeSession: (sessionId: string) => Promise<void>
  /** 淘汰超过空闲 TTL 的 IM Router，释放内存与 MCP stdio 子进程 */
  evictIdleImSessions: (currentNow?: number) => string[]
  /** 当前活跃 IM 会话数（测试与可观测性） */
  getActiveImSessionCount: () => number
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
    if (entry.isDesktop && desktopSessionId === entry.sessionId) {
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

  function evictOneIdleImSession(excludeSessionId?: string): boolean {
    let oldest: ManagedSession | null = null
    for (const entry of sessions.values()) {
      if (!entry.isIm || entry.isDesktop) continue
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
      if (entry.isIm) count += 1
    }
    return count
  }

  function evictIdleImSessions(currentNow = now()): string[] {
    const evicted: string[] = []
    for (const entry of [...sessions.values()]) {
      if (!entry.isIm || entry.isDesktop) continue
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
    isDesktop: boolean
    isIm: boolean
    resumeSessionId?: string
    newSession?: boolean
    cwd?: string
    uiBlocksEnabled: boolean
    configRevision: number
  }): Promise<ManagedSession> {
    if (params.isIm) {
      while (countImOnlySessions() >= maxActiveImRouters) {
        if (!evictOneIdleImSession(params.resumeSessionId)) break
      }
    }
    let entryRef: ManagedSession | null = null
    let boundSessionId: string | undefined = params.resumeSessionId
    const callbacks: DesktopSessionCallbacks & { onTurnSettled?: () => void } = {
      onChunk: (event) => {
        if (entryRef) handleChunk(entryRef, event)
        else if (params.isDesktop) options.desktopCallbacks.onChunk(event)
      },
      onNotice: (event) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onNotice(event)
        }
      },
      onStreamEvent: (event) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onStreamEvent(event)
        }
      },
      onThinking: (event) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onThinking(event)
        }
      },
      onCompaction: (event) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onCompaction(event)
        }
      },
      onContext: (status) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onContext(status)
        }
      },
      onCheckpoint: (event) => {
        if (entryRef ? entryRef.isDesktop && desktopSessionId === entryRef.sessionId : params.isDesktop) {
          options.desktopCallbacks.onCheckpoint(event)
        }
      },
      onTurnSettled: () => {
        if (entryRef) entryRef.lastActiveAt = now()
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
      isDesktop: params.isDesktop,
      isIm: params.isIm,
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
    if (params.isIm && params.source !== 'desktop' && params.source !== 'automation') {
      knownImChannels.set(actualSessionId, params.source)
    }
    return entry
  }

  function detachPreviousDesktop(nextSessionId: string | null): void {
    if (!desktopSessionId || desktopSessionId === nextSessionId) return
    const prev = sessions.get(desktopSessionId)
    desktopSessionId = nextSessionId
    if (!prev) return
    prev.isDesktop = false
    if (!prev.isIm && prev.pendingTurns.size === 0) {
      sessions.delete(prev.sessionId)
      prev.router.dispose()
    }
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
        shared.isDesktop = true
        shared.lastActiveAt = now()
        desktopSessionId = shared.sessionId
        return shared.router
      }

      if (resumeId && creatingBySessionId.has(resumeId)) {
        const shared = await creatingBySessionId.get(resumeId)!
        detachPreviousDesktop(shared.sessionId)
        shared.isDesktop = true
        shared.lastActiveAt = now()
        desktopSessionId = shared.sessionId
        return shared.router
      }

      detachPreviousDesktop(null)
      const entry = await spawnManagedSession({
        source: 'desktop',
        isDesktop: true,
        isIm: false,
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
    entry.isDesktop = false
    if (!entry.isIm && entry.pendingTurns.size === 0) {
      sessions.delete(entry.sessionId)
      entry.router.dispose()
    }
  }

  async function rebuildIdleDesktopRouter(params: {
    uiBlocksEnabled: boolean
    configRevision: number
  }): Promise<Router | null> {
    if (!desktopSessionId) return null
    const current = sessions.get(desktopSessionId)
    if (!current || !current.router.isIdle() || current.pendingTurns.size > 0) return null
    const sessionId = current.sessionId
    const wasIm = current.isIm
    const source = current.source
    sessions.delete(sessionId)
    current.router.dispose()
    const rebuilt = await spawnManagedSession({
      source,
      isDesktop: true,
      isIm: wasIm,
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
        // 若配置更新且 IM Router 处于空闲态（且不是桌面占用态），热重建以应用最新模型/技能/MCP
        if (
          existing.configRevision !== params.configRevision &&
          !existing.isDesktop &&
          existing.router.isIdle() &&
          existing.pendingTurns.size === 0
        ) {
          sessions.delete(resumeId)
          existing.router.dispose()
        } else {
          existing.isIm = true
          existing.lastActiveAt = now()
          return { sessionId: existing.sessionId, router: existing.router }
        }
      }
      const inflight = creatingBySessionId.get(resumeId)
      if (inflight) {
        const created = await inflight
        created.isIm = true
        created.lastActiveAt = now()
        return { sessionId: created.sessionId, router: created.router }
      }
    }

    const promise = spawnManagedSession({
      source: params.channel,
      isDesktop: false,
      isIm: true,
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
    images?: ImageContent[]
  ): Promise<SessionReplyResult> {
    entry.lastActiveAt = now()
    entry.awaitingSendIds += 1
    return new Promise<SessionReplyResult>((resolve, reject) => {
      const collector: PendingTurnCollector = { chunks: [], resolve }
      entry.router
        .send(text, images)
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
    return collectRouterTurn(entry, params.text, params.images)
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
          isDesktop: false,
          isIm: false,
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
      }
    } else {
      entry = await spawnManagedSession({
        source: 'automation',
        isDesktop: false,
        isIm: false,
        newSession: true,
        uiBlocksEnabled: false,
        configRevision: params.configRevision,
      })
    }

    try {
      params.onSessionCreated?.(entry.sessionId)
      return await collectRouterTurn(entry, params.prompt)
    } finally {
      if (!entry.isDesktop && !entry.isIm && entry.pendingTurns.size === 0 && entry.awaitingSendIds === 0) {
        if (sessions.get(entry.sessionId) === entry) {
          sessions.delete(entry.sessionId)
        }
        entry.router.dispose()
      }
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

  function getDesktopMcpRuntimeStatus(): McpRuntimeStatus {
    return getDesktopRouter()?.getMcpRuntimeStatus() ?? { activeToolNames: [], errors: {} }
  }

  function disposeAll(): void {
    clearInterval(sweepTimer)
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
    subscribeSessionReplies,
    disposeSession,
    evictIdleImSessions,
    getActiveImSessionCount,
    getDesktopMcpRuntimeStatus,
    disposeAll,
  }
}
