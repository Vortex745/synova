import { randomUUID } from 'node:crypto'
import { createActor, waitFor } from 'xstate'
import type { ImChannelRuntimeView } from '../../../shared/protocol.ts'
import { errorMessageOf } from '../../chat/pi-shared.ts'
import { createLogger } from '../../logger.ts'
import { getSharedStateInspector } from '../../state/inspector.ts'
import {
  ImExplicitFailureError,
  type InboundAttachment,
  type InboundMessage,
  type QqAdapterController,
} from '../types.ts'
import { createQqMachine, projectQqRuntimeStatus } from './qq-machine.ts'

const qqLog = createLogger('im-qq')

const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const QQ_API_BASE = 'https://api.bot.qq.com'
const QQ_MAX_CHUNK_CHARS = 1900
const QQ_INTENT_GROUP_AND_C2C = 1 << 25
const QQ_PASSIVE_WINDOW_MS = 4 * 60 * 1000 + 45 * 1000
const QQ_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

interface QqWsLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
}

export interface QqAdapterOptions {
  fetchFn?: typeof fetch
  createWebSocket?: (url: string) => QqWsLike
  now?: () => number
  tokenUrl?: string
  apiBaseUrl?: string
}

interface QqGatewayPayload {
  op: number
  s?: number | null
  t?: string | null
  d?: unknown
}

interface QqRawAttachment {
  url?: string
  filename?: string
  content_type?: string
}

interface QqC2cEventData {
  id: string
  content?: string
  timestamp?: string
  author?: { user_openid?: string; id?: string }
  attachments?: QqRawAttachment[]
}

interface QqGroupEventData {
  id: string
  content?: string
  timestamp?: string
  group_openid?: string
  author?: { member_openid?: string; id?: string }
  attachments?: QqRawAttachment[]
}

function normalizeAttachments(raw?: QqRawAttachment[]): InboundAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: InboundAttachment[] = []
  for (const item of raw) {
    if (!item?.url) continue
    const ct = item.content_type?.toLowerCase() ?? ''
    const isImage = ct.startsWith('image/') || /\.(?:png|jpe?g|webp|gif)$/i.test(item.filename ?? '')
    out.push({
      kind: isImage ? 'image' : 'file',
      fileName: item.filename,
      mimeType: item.content_type,
      url: item.url,
    })
  }
  return out
}

export function createQqAdapter(options: QqAdapterOptions = {}): QqAdapterController {
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const createWebSocket =
    options.createWebSocket ?? ((url: string) => new globalThis.WebSocket(url) as unknown as QqWsLike)
  const now = options.now ?? Date.now
  const tokenUrl = options.tokenUrl ?? QQ_TOKEN_URL
  const apiBaseUrl = (options.apiBaseUrl ?? QQ_API_BASE).replace(/\/$/, '')

  const statusListeners = new Set<(status: ImChannelRuntimeView) => void>()

  let appId = ''
  let appSecret = ''
  let accessToken = ''
  let tokenExpiresAt = 0
  let tokenDurationMs = 7200 * 1000
  let messageHandler: ((msg: InboundMessage) => Promise<void>) | null = null
  let activeSocket: QqWsLike | null = null

  // 每个 msg_id 维护单调递增的 msg_seq，满足 QQ 被动回复幂等去重契约
  const msgSeqCounters = new Map<string, number>()

  function nextMsgSeq(msgId: string): number {
    const next = (msgSeqCounters.get(msgId) ?? 0) + 1
    msgSeqCounters.set(msgId, next)
    if (msgSeqCounters.size > 500) {
      const oldestKey = msgSeqCounters.keys().next().value
      if (oldestKey) msgSeqCounters.delete(oldestKey)
    }
    return next
  }

  async function fetchAccessToken(creds: { appId: string; appSecret: string }): Promise<{
    token: string
    expiresInSec: number
  }> {
    const res = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: creds.appId, clientSecret: creds.appSecret }),
    })
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number | string
      message?: string
      code?: number
    }
    if (!res.ok || !body.access_token) {
      const msg = body.message || `获取 QQ access_token 失败（HTTP ${res.status}）`
      if (res.status >= 400 && res.status < 500) {
        throw new ImExplicitFailureError(msg, `http-${res.status}`)
      }
      throw new Error(msg)
    }
    const expiresInSec = Math.max(60, Number(body.expires_in ?? 7200) || 7200)
    return { token: body.access_token, expiresInSec }
  }

  async function ensureAccessToken(forceRefresh = false): Promise<string> {
    if (!appId || !appSecret) {
      throw new ImExplicitFailureError('尚未配置 QQ 机器人 AppID 或 AppSecret', 'missing-config')
    }
    const refreshThreshold = tokenExpiresAt - Math.round(tokenDurationMs * 0.2)
    if (!forceRefresh && accessToken && now() < refreshThreshold) {
      return accessToken
    }
    const result = await fetchAccessToken({ appId, appSecret })
    accessToken = result.token
    tokenDurationMs = result.expiresInSec * 1000
    tokenExpiresAt = now() + tokenDurationMs
    return accessToken
  }

  async function fetchGatewayUrl(): Promise<string> {
    const token = await ensureAccessToken()
    const res = await fetchFn(`${apiBaseUrl}/gateway`, {
      headers: { Authorization: `QQBot ${token}` },
    })
    const body = (await res.json().catch(() => ({}))) as { url?: string; message?: string }
    if (!res.ok || !body.url) {
      throw new Error(body.message || `获取 QQ WebSocket 网关地址失败（HTTP ${res.status}）`)
    }
    return body.url
  }

  const machine = createQqMachine({
    fetchGateway: async () => {
      const gatewayUrl = await fetchGatewayUrl()
      await ensureAccessToken()
      return { gatewayUrl }
    },
    openSocket: ({ gatewayUrl, sessionId, lastSeq, sendBack }) => {
      let closed = false
      const socket = createWebSocket(gatewayUrl)
      activeSocket = socket
      const tokenSnapshot = accessToken

      socket.addEventListener('message', (rawEvent: unknown) => {
        if (closed) return
        const rawData =
          typeof rawEvent === 'object' && rawEvent !== null && 'data' in rawEvent
            ? (rawEvent as { data: unknown }).data
            : rawEvent
        const text =
          typeof rawData === 'string'
            ? rawData
            : Buffer.isBuffer(rawData)
              ? rawData.toString('utf8')
              : rawData instanceof ArrayBuffer
                ? Buffer.from(rawData).toString('utf8')
                : ''
        let payload: QqGatewayPayload
        try {
          payload = JSON.parse(text) as QqGatewayPayload
        } catch {
          return
        }
        if (typeof payload.s === 'number') {
          sendBack({ type: 'GATEWAY_SEQ', seq: payload.s })
        }
        if (payload.op === 10) {
          const intervalMs = Math.max(
            5_000,
            Number((payload.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval ?? 30_000)
          )
          sendBack({ type: 'GATEWAY_HELLO', heartbeatIntervalMs: intervalMs })
          if (sessionId && lastSeq !== null) {
            socket.send(
              JSON.stringify({
                op: 6,
                d: { token: `QQBot ${tokenSnapshot}`, session_id: sessionId, seq: lastSeq },
              })
            )
          } else {
            socket.send(
              JSON.stringify({
                op: 2,
                d: { token: `QQBot ${tokenSnapshot}`, intents: QQ_INTENT_GROUP_AND_C2C, shard: [0, 1] },
              })
            )
          }
          return
        }
        if (payload.op === 0 && payload.t) {
          void handleDispatch(payload.t, payload.d).catch((err) => {
            qqLog.warn('handle QQ dispatch failed:', errorMessageOf(err))
          })
          return
        }
        if (payload.op === 7) {
          sendBack({ type: 'GATEWAY_OP7_RECONNECT' })
          return
        }
        if (payload.op === 9) {
          sendBack({ type: 'GATEWAY_OP9_INVALID_SESSION' })
        }
      })

      socket.addEventListener('close', () => {
        if (closed) return
        if (activeSocket === socket) activeSocket = null
        sendBack({ type: 'SOCKET_CLOSED' })
      })

      socket.addEventListener('error', (err: unknown) => {
        qqLog.warn('QQ WebSocket error:', errorMessageOf(err))
      })

      return () => {
        closed = true
        if (activeSocket === socket) activeSocket = null
        try {
          socket.close(1000, 'closing')
        } catch {
          // 忽略关闭异常
        }
      }
    },
    startHeartbeat: ({ intervalMs, getLastSeq }) => {
      const timer = setInterval(() => {
        if (activeSocket && activeSocket.readyState === 1) {
          activeSocket.send(JSON.stringify({ op: 1, d: getLastSeq() }))
        }
      }, intervalMs)
      timer.unref?.()
      return () => {
        clearInterval(timer)
      }
    },
  })

  const inspector = getSharedStateInspector()
  const actor = createActor(machine, { id: `qq-${randomUUID()}`, inspect: inspector.inspect })
  let lastEmittedKey = ''
  actor.subscribe((snapshot) => {
    const view = projectQqRuntimeStatus(snapshot)
    const key = `${view.state}|${view.enabled}|${view.configured}|${view.accountLabel ?? ''}|${view.lastActiveAt ?? ''}|${view.error ?? ''}`
    if (key === lastEmittedKey) return
    lastEmittedKey = key
    for (const listener of statusListeners) listener(view)
  })
  actor.start()

  async function handleDispatch(eventType: string, data: unknown): Promise<void> {
    if (eventType === 'READY') {
      const ready = data as { session_id?: string }
      actor.send({ type: 'GATEWAY_READY', sessionId: ready?.session_id })
      return
    }
    if (eventType === 'RESUMED') {
      actor.send({ type: 'GATEWAY_RESUMED' })
      return
    }
    if (!messageHandler) return

    if (eventType === 'C2C_MESSAGE_CREATE') {
      const ev = data as QqC2cEventData
      const openid = ev.author?.user_openid ?? ev.author?.id
      if (!openid || !ev.id) return
      const activeIso = new Date(now()).toISOString()
      actor.send({ type: 'TOUCH_ACTIVITY', iso: activeIso })
      const attachments = normalizeAttachments(ev.attachments)
      const receivedAt = ev.timestamp ?? activeIso
      await messageHandler({
        channel: 'qq',
        messageId: ev.id,
        chatId: openid,
        senderId: openid,
        senderLabel: openid,
        isGroup: false,
        mentionedBot: true,
        text: (ev.content ?? '').trim(),
        ...(attachments.length > 0 ? { attachments } : {}),
        replyContext: { chatKind: 'c2c', msgId: ev.id, receivedAt },
        receivedAt,
      })
      return
    }

    if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
      const ev = data as QqGroupEventData
      const groupId = ev.group_openid
      const memberId = ev.author?.member_openid ?? ev.author?.id
      if (!groupId || !memberId || !ev.id) return
      const activeIso = new Date(now()).toISOString()
      actor.send({ type: 'TOUCH_ACTIVITY', iso: activeIso })
      const attachments = normalizeAttachments(ev.attachments)
      const receivedAt = ev.timestamp ?? activeIso
      await messageHandler({
        channel: 'qq',
        messageId: ev.id,
        chatId: groupId,
        senderId: memberId,
        senderLabel: memberId,
        isGroup: true,
        mentionedBot: true,
        text: (ev.content ?? '').trim(),
        ...(attachments.length > 0 ? { attachments } : {}),
        replyContext: { chatKind: 'group', msgId: ev.id, receivedAt },
        receivedAt,
      })
    }
  }

  async function postMessage(
    endpoint: string,
    body: Record<string, unknown>,
    retriedToken = false
  ): Promise<{ ok: boolean; status: number; code?: number; message?: string }> {
    const token = await ensureAccessToken(retriedToken)
    const res = await fetchFn(`${apiBaseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `QQBot ${token}`,
      },
      body: JSON.stringify(body),
    })
    const parsed = (await res.json().catch(() => ({}))) as { code?: number; message?: string }
    if (!retriedToken && (res.status === 401 || parsed.code === 40011027)) {
      return postMessage(endpoint, body, true)
    }
    return { ok: res.ok, status: res.status, code: parsed.code, message: parsed.message }
  }

  async function sendText(chatId: string, text: string, replyContext: Record<string, string>): Promise<void> {
    const isGroup = replyContext.chatKind === 'group'
    const endpoint = isGroup
      ? `/v2/groups/${encodeURIComponent(chatId)}/messages`
      : `/v2/users/${encodeURIComponent(chatId)}/messages`

    const msgId = replyContext.msgId
    const receivedMs = replyContext.receivedAt ? Date.parse(replyContext.receivedAt) : Number.NaN
    const withinPassiveWindow = Boolean(
      msgId && (!Number.isFinite(receivedMs) || now() - receivedMs < QQ_PASSIVE_WINDOW_MS)
    )

    if (withinPassiveWindow && msgId) {
      const passive = await postMessage(endpoint, {
        content: text,
        msg_type: 0,
        msg_id: msgId,
        msg_seq: nextMsgSeq(msgId),
      })
      if (passive.ok) {
        actor.send({ type: 'TOUCH_ACTIVITY', iso: new Date(now()).toISOString() })
        return
      }
      // 40034005 = 被动回复 msg_id 已过期，自动降级为不带 msg_id 的主动消息
      if (passive.code !== 40034005) {
        const msg = passive.message || `QQ 发送消息失败（HTTP ${passive.status}）`
        if (passive.status >= 400 && passive.status < 500) {
          throw new ImExplicitFailureError(msg, `http-${passive.status}`)
        }
        throw new Error(msg)
      }
      qqLog.warn('QQ passive reply msg_id expired (40034005), falling back to proactive message')
    }

    const proactive = await postMessage(endpoint, { content: text, msg_type: 0 })
    if (!proactive.ok) {
      const msg = proactive.message || `QQ 主动消息发送失败（HTTP ${proactive.status}）`
      if (proactive.status >= 400 && proactive.status < 500) {
        throw new ImExplicitFailureError(msg, `http-${proactive.status}`)
      }
      throw new Error(msg)
    }
    actor.send({ type: 'TOUCH_ACTIVITY', iso: new Date(now()).toISOString() })
  }

  async function downloadAttachment(
    attachment: InboundAttachment
  ): Promise<{ bytes: Buffer; fileName: string; mimeType?: string } | null> {
    if (!attachment.url) return null
    const res = await fetchFn(attachment.url)
    if (!res.ok) throw new Error(`下载 QQ 附件失败（HTTP ${res.status}）`)
    const arrayBuffer = await res.arrayBuffer()
    if (arrayBuffer.byteLength > QQ_MAX_ATTACHMENT_BYTES) {
      throw new Error('QQ 附件体积超过 20 MB 上限')
    }
    return {
      bytes: Buffer.from(arrayBuffer),
      fileName: attachment.fileName ?? (attachment.kind === 'image' ? 'qq-image.png' : 'qq-file'),
      mimeType: attachment.mimeType ?? res.headers.get('content-type') ?? undefined,
    }
  }

  return {
    channel: 'qq',
    maxChunkChars: QQ_MAX_CHUNK_CHARS,
    configure(credentials) {
      const nextAppId = credentials.appId.trim()
      const nextSecret = credentials.appSecret.trim()
      if (appId !== nextAppId || appSecret !== nextSecret) {
        accessToken = ''
        tokenExpiresAt = 0
      }
      appId = nextAppId
      appSecret = nextSecret
      actor.send({ type: 'CONFIGURE', appId: nextAppId, appSecret: nextSecret })
    },
    async testConnection(credentials) {
      await fetchAccessToken({ appId: credentials.appId.trim(), appSecret: credentials.appSecret.trim() })
    },
    async start(onMessage) {
      messageHandler = onMessage
      actor.send({ type: 'START' })
      if (actor.getSnapshot().matches('fetchingGateway')) {
        await waitFor(actor, (snapshot) => !snapshot.matches('fetchingGateway'))
      }
    },
    async stop() {
      actor.send({ type: 'STOP' })
    },
    async logout() {
      appId = ''
      appSecret = ''
      accessToken = ''
      tokenExpiresAt = 0
      actor.send({ type: 'LOGOUT' })
    },
    getRuntimeStatus: () => projectQqRuntimeStatus(actor.getSnapshot()),
    hasProactiveContext: () => Boolean(appId && appSecret),
    sendText,
    downloadAttachment,
    onStatusChange: (listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
  }
}
