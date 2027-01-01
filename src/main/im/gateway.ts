import type { ImageContent } from '@earendil-works/pi-ai'
import type { AutomationPushTarget, ChatApprovalRequestEvent, ImChannel } from '../../shared/protocol.ts'
import type { SessionHub, SessionReplyResult } from '../chat/session-hub.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'
import type { AppDb } from '../db/client.ts'
import { createLogger } from '../logger.ts'
import type { ApprovalBroker } from '../sandbox/approval-broker.ts'
import type { TaskDispatcher } from '../tasks/dispatcher.ts'
import { listSessionTasks } from '../tasks/store.ts'
import {
  formatAmbiguousApprovalsPrompt,
  formatApprovalPrompt,
  formatImHelpMessage,
  parseApprovalCommand,
  parseImSlashCommand,
  splitTextChunks,
} from './markdown.ts'
import {
  createOrRefreshPairing,
  ensureImTables,
  getImBinding,
  getImBindingBySessionId,
  getImConfig,
  pruneOldDedup,
  recordMessageIfNew,
  upsertImBinding,
} from './store.ts'
import { ImExplicitFailureError, type ImAdapter, type InboundAttachment, type InboundMessage } from './types.ts'

const imLog = createLogger('im-gateway')

export interface ProcessedImAttachments {
  promptPrefix?: string
  images?: ImageContent[]
  warnings?: string[]
}

export interface ImGatewayDeps {
  db: AppDb
  sessionHub: SessionHub
  approvalBroker: ApprovalBroker
  dispatcher: TaskDispatcher
  getConfigRevision: () => number
  onStateChanged?: () => void
  wrapUserMessage?: (text: string) => string
  onConversationSent?: (channel: ImChannel, ms: number) => void
  processAttachments?: (params: {
    adapter: ImAdapter
    attachments: InboundAttachment[]
    sessionId: string
  }) => Promise<ProcessedImAttachments>
  now?: () => number
}

export type ImProactiveDetailedResult =
  | { status: 'sent'; deliveryId: string }
  | { status: 'failed'; reason: string; error: string }
  | { status: 'uncertain'; deliveryId: string; error: string }

export interface ImGateway {
  registerAdapter: (adapter: ImAdapter) => void
  getAdapter: (channel: ImChannel) => ImAdapter | undefined
  handleInbound: (msg: InboundMessage) => Promise<void>
  hasProactiveContext: (channel: ImChannel, chatId: string) => boolean
  pushProactiveText: (
    target: AutomationPushTarget,
    text: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  pushProactiveTextDetailed: (
    target: { channel: ImChannel; chatId: string; chatKind?: 'c2c' | 'group' },
    text: string,
    deliveryId: string
  ) => Promise<ImProactiveDetailedResult>
  syncRunningState: () => Promise<void>
  stopAll: () => Promise<void>
}

export function createImGateway(deps: ImGatewayDeps): ImGateway {
  ensureImTables(deps.db)
  const now = deps.now ?? Date.now
  pruneOldDedup(deps.db, now())

  const adapters = new Map<ImChannel, ImAdapter>()
  const subscribedSessions = new Set<string>()
  const rateWindows = new Map<string, number[]>()
  // 同一聊天串行化入站处理，确保配对、/new 换会话、审批拦截和回复顺序严格一致
  const chatQueues = new Map<string, Promise<void>>()

  const pruneTimer = setInterval(
    () => {
      try {
        pruneOldDedup(deps.db, now())
      } catch (err) {
        imLog.warn('prune im_dedup failed:', err)
      }
    },
    24 * 60 * 60 * 1000
  )
  pruneTimer.unref?.()

  function checkRateLimit(channel: ImChannel, senderId: string, limitPerMinute: number): boolean {
    const key = `${channel}:${senderId}`
    const currentNow = now()
    const cutoff = currentNow - 60_000
    const bucket = (rateWindows.get(key) ?? []).filter((ts) => ts > cutoff)
    if (bucket.length >= limitPerMinute) {
      rateWindows.set(key, bucket)
      return false
    }
    bucket.push(currentNow)
    rateWindows.set(key, bucket)
    return true
  }

  async function sendSegmented(
    adapter: ImAdapter,
    chatId: string,
    text: string,
    replyContext: Record<string, string>
  ): Promise<void> {
    const chunks = splitTextChunks(text, adapter.maxChunkChars)
    for (const chunk of chunks) {
      await adapter.sendText(chatId, chunk, replyContext)
    }
  }

  function ensureAsyncReplySubscription(sessionId: string): void {
    if (subscribedSessions.has(sessionId)) return
    subscribedSessions.add(sessionId)
    deps.sessionHub.subscribeSessionReplies(sessionId, (reply: SessionReplyResult) => {
      if (!reply.text.trim()) return
      const binding = getImBindingBySessionId(deps.db, sessionId)
      if (!binding) return
      const adapter = adapters.get(binding.channel)
      if (!adapter) return
      void sendSegmented(adapter, binding.externalChatId, reply.text, binding.replyContext).catch((err) => {
        imLog.warn('push async reply to IM failed:', { channel: binding.channel, sessionId, err: errorMessageOf(err) })
      })
    })
  }

  const unsubscribeApprovals = deps.approvalBroker.subscribe((event: ChatApprovalRequestEvent) => {
    if (!event.source || event.source === 'desktop' || !event.sessionId) return
    const binding = getImBindingBySessionId(deps.db, event.sessionId)
    if (!binding) return
    const adapter = adapters.get(binding.channel)
    if (!adapter) return
    if (event.status === 'pending') {
      const config = getImConfig(deps.db)
      const prompt = formatApprovalPrompt(event, config.approvalTimeoutSec)
      void sendSegmented(adapter, binding.externalChatId, prompt, binding.replyContext).catch((err) => {
        imLog.warn('send approval prompt to IM failed:', { channel: binding.channel, err: errorMessageOf(err) })
      })
    } else if (event.status === 'timed_out') {
      const code = event.shortCode ? `#${event.shortCode}` : event.id.slice(0, 6)
      const msg = `高危操作 ${code}（${event.summary}）已超时，系统已自动拒绝。`
      void sendSegmented(adapter, binding.externalChatId, msg, binding.replyContext).catch((err) => {
        imLog.warn('send timeout notice to IM failed:', { channel: binding.channel, err: errorMessageOf(err) })
      })
    }
  })

  async function processInbound(msg: InboundMessage): Promise<void> {
    const adapter = adapters.get(msg.channel)
    if (!adapter) return

    const config = getImConfig(deps.db)
    if (!config.enabled) return
    if (msg.channel === 'wechat' && !config.wechat.enabled) return
    if (msg.channel === 'qq' && !config.qq.enabled) return

    if (msg.messageId && !recordMessageIfNew(deps.db, msg.channel, msg.messageId, now())) {
      return
    }

    if (msg.isGroup && config.requireGroupMention && !msg.mentionedBot) {
      return
    }

    if (!checkRateLimit(msg.channel, msg.senderId, config.rateLimitPerMinute)) {
      await sendSegmented(adapter, msg.chatId, '发送过于频繁，请稍后再试。', msg.replyContext).catch(() => {})
      return
    }

    const allowed = config.allowlist[msg.channel].includes(msg.senderId)
    if (!allowed) {
      const pairing = createOrRefreshPairing(deps.db, {
        channel: msg.channel,
        senderId: msg.senderId,
        senderLabel: msg.senderLabel,
        nowMs: now(),
      })
      deps.onStateChanged?.()
      const notice = [
        '当前账号尚未获得授权。',
        `配对码：${pairing.code}（10 分钟内有效）`,
        '请在电脑端打开「Synova → 设置 → IM 入口」批准该配对码后再发消息。',
      ].join('\n')
      await sendSegmented(adapter, msg.chatId, notice, msg.replyContext).catch((err) => {
        imLog.warn('send pairing prompt failed:', errorMessageOf(err))
      })
      return
    }

    const existingBinding = getImBinding(deps.db, msg.channel, msg.chatId)
    if (existingBinding) {
      upsertImBinding(deps.db, {
        channel: msg.channel,
        externalChatId: msg.chatId,
        sessionId: existingBinding.sessionId,
        replyContext: msg.replyContext,
      })
      ensureAsyncReplySubscription(existingBinding.sessionId)
    }

    // 1. 高危审批前置拦截（不进入 LLM 对话历史）
    if (existingBinding) {
      const approvalCmd = parseApprovalCommand(msg.text)
      if (approvalCmd && deps.approvalBroker.listPending(existingBinding.sessionId).length > 0) {
        const result = deps.approvalBroker.resolveBySession(
          existingBinding.sessionId,
          approvalCmd.decision,
          approvalCmd.shortCode
        )
        if (result.kind === 'resolved') {
          const code = result.event.shortCode ? `#${result.event.shortCode}` : result.event.id.slice(0, 6)
          const verb = result.decision === 'allow' ? '已允许' : '已拒绝'
          await sendSegmented(
            adapter,
            msg.chatId,
            `${verb}高危操作 ${code}（${result.event.summary}）。`,
            msg.replyContext
          )
          return
        }
        if (result.kind === 'ambiguous') {
          await sendSegmented(adapter, msg.chatId, formatAmbiguousApprovalsPrompt(result.pending), msg.replyContext)
          return
        }
        if (result.kind === 'not_found') {
          await sendSegmented(
            adapter,
            msg.chatId,
            `未找到编号 ${approvalCmd.shortCode ?? ''}。\n${formatAmbiguousApprovalsPrompt(result.pending)}`,
            msg.replyContext
          )
          return
        }
      }
    }

    // 2. 内置斜杠指令拦截（不进入 LLM 对话历史）
    const slash = parseImSlashCommand(msg.text)
    if (slash) {
      if (slash.command === 'help') {
        await sendSegmented(adapter, msg.chatId, formatImHelpMessage(), msg.replyContext)
        return
      }
      if (slash.command === 'new') {
        const created = await deps.sessionHub.acquireImSession({
          channel: msg.channel,
          newSession: true,
          configRevision: deps.getConfigRevision(),
        })
        upsertImBinding(deps.db, {
          channel: msg.channel,
          externalChatId: msg.chatId,
          sessionId: created.sessionId,
          replyContext: msg.replyContext,
        })
        ensureAsyncReplySubscription(created.sessionId)
        deps.onStateChanged?.()
        await sendSegmented(
          adapter,
          msg.chatId,
          `已开启新会话（${created.sessionId.slice(0, 8)}），旧对话记录仍保留在桌面端侧边栏。`,
          msg.replyContext
        )
        return
      }
      if (slash.command === 'stop') {
        if (!existingBinding) {
          await sendSegmented(adapter, msg.chatId, '当前聊天尚未创建会话，无需中止。', msg.replyContext)
          return
        }
        deps.approvalBroker.abortSessionPending(existingBinding.sessionId)
        const router = await deps.sessionHub.resolveRouterForSession(existingBinding.sessionId)
        if (router) await router.stopRun().catch(() => {})
        const stoppedTasks = await deps.dispatcher.interruptSessionTasks(existingBinding.sessionId)
        const suffix = stoppedTasks > 0 ? `，并中止了 ${stoppedTasks} 个进行中的后台任务` : ''
        await sendSegmented(adapter, msg.chatId, `已停止当前回复${suffix}。`, msg.replyContext)
        return
      }
      if (slash.command === 'status') {
        if (!existingBinding) {
          await sendSegmented(adapter, msg.chatId, '状态：在线（尚未创建会话，直接发消息即可开始）。', msg.replyContext)
          return
        }
        const router = await deps.sessionHub.resolveRouterForSession(existingBinding.sessionId)
        const ctx = router?.getContextStatus()
        const sessionTasks = listSessionTasks(deps.db, existingBinding.sessionId).filter(
          (t) => t.status === 'running' || t.status === 'queued'
        )
        const pendingApprovals = deps.approvalBroker.listPending(existingBinding.sessionId)
        const ctxText =
          ctx && ctx.window > 0
            ? `${Math.round((ctx.tokens / ctx.window) * 100)}% (${ctx.tokens}/${ctx.window})`
            : `${ctx?.tokens ?? 0} tokens`
        const lines = [
          `会话 ID：${existingBinding.sessionId.slice(0, 8)}`,
          `上下文：${ctxText}`,
          `运行中任务：${sessionTasks.length} 个`,
          `待审批操作：${pendingApprovals.length} 条`,
        ]
        await sendSegmented(adapter, msg.chatId, lines.join('\n'), msg.replyContext)
        return
      }
    }

    // 3. 普通对话与附件处理
    const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0)
    if (!msg.text.trim() && !hasAttachments) return

    void adapter.sendTyping?.(msg.chatId, msg.replyContext).catch(() => {})

    try {
      const acquired = await deps.sessionHub.acquireImSession({
        channel: msg.channel,
        sessionId: existingBinding?.sessionId,
        newSession: !existingBinding,
        configRevision: deps.getConfigRevision(),
      })
      const activeSessionId = acquired.sessionId
      upsertImBinding(deps.db, {
        channel: msg.channel,
        externalChatId: msg.chatId,
        sessionId: activeSessionId,
        replyContext: msg.replyContext,
      })
      ensureAsyncReplySubscription(activeSessionId)

      let finalText = msg.text.trim()
      let images: ImageContent[] | undefined
      const warnings: string[] = []

      if (hasAttachments && deps.processAttachments) {
        const processed = await deps.processAttachments({
          adapter,
          attachments: msg.attachments!,
          sessionId: activeSessionId,
        })
        if (processed.promptPrefix) {
          finalText = finalText ? `${processed.promptPrefix}\n\n${finalText}` : processed.promptPrefix
        }
        if (processed.images && processed.images.length > 0) {
          images = processed.images
        }
        if (processed.warnings && processed.warnings.length > 0) {
          warnings.push(...processed.warnings)
        }
      }

      if (!finalText && (!images || images.length === 0)) {
        const fallback = warnings.length > 0 ? warnings.join('\n') : '未识别到可处理的文本或附件内容。'
        await sendSegmented(adapter, msg.chatId, fallback, msg.replyContext)
        return
      }

      const outgoingText = finalText && deps.wrapUserMessage ? deps.wrapUserMessage(finalText) : finalText
      deps.onConversationSent?.(msg.channel, now())

      const reply = await deps.sessionHub.sendImMessage({
        channel: msg.channel,
        sessionId: activeSessionId,
        text: outgoingText,
        images,
        configRevision: deps.getConfigRevision(),
      })

      const body = reply.text.trim()
      const output =
        warnings.length > 0
          ? [warnings.map((w) => `提示：${w}`).join('\n'), body].filter(Boolean).join('\n\n')
          : body || (reply.stopReason === 'aborted' ? '已停止生成。' : '（无文本输出）')
      await sendSegmented(adapter, msg.chatId, output, msg.replyContext)
    } catch (err) {
      imLog.error('handle inbound IM message failed:', {
        channel: msg.channel,
        chatId: msg.chatId,
        err: errorMessageOf(err),
      })
      await sendSegmented(adapter, msg.chatId, `处理消息失败：${errorMessageOf(err)}`, msg.replyContext).catch(() => {})
    }
  }

  function handleInbound(msg: InboundMessage): Promise<void> {
    const queueKey = `${msg.channel}:${msg.chatId}`
    const prev = chatQueues.get(queueKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => processInbound(msg))
      .finally(() => {
        if (chatQueues.get(queueKey) === next) {
          chatQueues.delete(queueKey)
        }
      })
    chatQueues.set(queueKey, next)
    return next
  }

  function registerAdapter(adapter: ImAdapter): void {
    adapters.set(adapter.channel, adapter)
    adapter.onStatusChange?.(() => {
      deps.onStateChanged?.()
    })
  }

  function isExplicitImSendError(err: unknown): { explicit: boolean; reason: string } {
    if (err instanceof ImExplicitFailureError) {
      return { explicit: true, reason: err.reason ?? 'explicit-failure' }
    }
    if (!err || typeof err !== 'object') return { explicit: false, reason: 'unknown' }
    const rec = err as {
      name?: unknown
      code?: unknown
      isSendRejected?: unknown
      isSessionExpired?: unknown
      httpStatus?: unknown
    }
    if (rec.name === 'NoContextError' || rec.code === 'NO_CONTEXT') {
      return { explicit: true, reason: 'no-context' }
    }
    if (rec.name === 'AuthError' || rec.isSessionExpired === true) {
      return { explicit: true, reason: 'auth-error' }
    }
    if (rec.isSendRejected === true) {
      return { explicit: true, reason: 'send-rejected' }
    }
    if (typeof rec.httpStatus === 'number' && rec.httpStatus >= 400 && rec.httpStatus < 500) {
      return { explicit: true, reason: `http-${rec.httpStatus}` }
    }
    return { explicit: false, reason: 'ambiguous' }
  }

  function hasProactiveContext(channel: ImChannel, chatId: string): boolean {
    const config = getImConfig(deps.db)
    const channelEnabled = channel === 'wechat' ? config.wechat.enabled : config.qq.enabled
    if (!config.enabled || !channelEnabled) return false
    if (!config.allowlist[channel].includes(chatId)) return false
    if (channel === 'qq') {
      const existing = getImBinding(deps.db, 'qq', chatId)
      if (existing && existing.replyContext.chatKind !== 'c2c') return false
    }
    const adapter = adapters.get(channel)
    if (!adapter) return false
    return adapter.hasProactiveContext ? adapter.hasProactiveContext(chatId) : true
  }

  async function pushProactiveTextDetailed(
    target: { channel: ImChannel; chatId: string; chatKind?: 'c2c' | 'group' },
    text: string,
    deliveryId: string
  ): Promise<ImProactiveDetailedResult> {
    const config = getImConfig(deps.db)
    const channelEnabled = target.channel === 'wechat' ? config.wechat.enabled : config.qq.enabled
    if (!config.enabled || !channelEnabled) {
      return { status: 'failed', reason: 'channel-disabled', error: 'IM 通道未启用' }
    }
    const adapter = adapters.get(target.channel)
    if (!adapter) {
      return { status: 'failed', reason: 'adapter-missing', error: 'IM 通道未注册' }
    }
    if (!config.allowlist[target.channel].includes(target.chatId)) {
      return { status: 'failed', reason: 'not-allowlisted', error: '目标不在白名单中' }
    }
    if (target.channel === 'qq') {
      if (target.chatKind !== 'c2c') {
        return { status: 'failed', reason: 'qq-non-c2c', error: 'QQ 主动提醒仅支持私聊 c2c' }
      }
      const existing = getImBinding(deps.db, 'qq', target.chatId)
      if (existing && existing.replyContext.chatKind !== 'c2c') {
        return { status: 'failed', reason: 'qq-non-c2c', error: 'QQ 主动提醒仅支持私聊 c2c' }
      }
    }
    if (adapter.hasProactiveContext && !adapter.hasProactiveContext(target.chatId)) {
      return { status: 'failed', reason: 'no-context', error: 'IM 通道缺少可用会话上下文' }
    }
    const replyContext: Record<string, string> =
      target.channel === 'qq' ? { chatKind: 'c2c' } : { userId: target.chatId }
    const chunks = splitTextChunks(text, adapter.maxChunkChars)
    let sentChunks = 0
    try {
      for (const chunk of chunks) {
        await adapter.sendText(target.chatId, chunk, replyContext)
        sentChunks += 1
      }
      return { status: 'sent', deliveryId }
    } catch (err) {
      const classified = isExplicitImSendError(err)
      if (sentChunks === 0 && classified.explicit) {
        return { status: 'failed', reason: classified.reason, error: errorMessageOf(err) }
      }
      return { status: 'uncertain', deliveryId, error: errorMessageOf(err) }
    }
  }

  async function pushProactiveText(
    target: AutomationPushTarget,
    text: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const config = getImConfig(deps.db)
    const channelEnabled = target.channel === 'wechat' ? config.wechat.enabled : config.qq.enabled
    if (!config.enabled || !channelEnabled) {
      return { ok: false, error: 'IM 通道未启用' }
    }
    const adapter = adapters.get(target.channel)
    if (!adapter) {
      return { ok: false, error: 'IM 通道未注册' }
    }
    // QQ 主动推送不带 msgId，确保适配器走主动消息分支而非被动回复窗口
    const replyContext: Record<string, string> =
      target.channel === 'qq' ? { chatKind: target.chatKind ?? 'c2c' } : { userId: target.chatId }
    try {
      await sendSegmented(adapter, target.chatId, text, replyContext)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: errorMessageOf(err) }
    }
  }

  async function syncRunningState(): Promise<void> {
    const config = getImConfig(deps.db)
    for (const [channel, adapter] of adapters) {
      const shouldRun = config.enabled && (channel === 'wechat' ? config.wechat.enabled : config.qq.enabled)
      const current = adapter.getRuntimeStatus()
      if (shouldRun) {
        if (current.state === 'disabled' || current.state === 'disconnected' || current.state === 'error') {
          try {
            await adapter.start(handleInbound)
          } catch (err) {
            imLog.warn(`start ${channel} adapter failed:`, errorMessageOf(err))
          }
        }
      } else if (current.state !== 'disabled' && current.state !== 'disconnected') {
        await adapter.stop().catch((err) => {
          imLog.warn(`stop ${channel} adapter failed:`, errorMessageOf(err))
        })
      }
    }
    deps.onStateChanged?.()
  }

  async function stopAll(): Promise<void> {
    clearInterval(pruneTimer)
    unsubscribeApprovals()
    for (const adapter of adapters.values()) {
      await adapter.stop().catch(() => {})
    }
  }

  return {
    registerAdapter,
    getAdapter: (channel) => adapters.get(channel),
    handleInbound,
    hasProactiveContext,
    pushProactiveText,
    pushProactiveTextDetailed,
    syncRunningState,
    stopAll,
  }
}
