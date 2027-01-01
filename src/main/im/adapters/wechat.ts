import { randomUUID } from 'node:crypto'
import { WeChatBot, type Credentials, type IncomingMessage, type Storage } from '@wechatbot/wechatbot'
import { createActor } from 'xstate'
import type { ImChannelRuntimeView, WechatLoginStateView } from '../../../shared/protocol.ts'
import { errorMessageOf } from '../../chat/pi-shared.ts'
import type { AppDb } from '../../db/client.ts'
import { IM_WECHAT_STORAGE_KEY } from '../../db.ts'
import { createLogger } from '../../logger.ts'
import { getSharedStateInspector } from '../../state/inspector.ts'
import { loadEncryptedJsonBlob, saveEncryptedJsonBlob } from '../store.ts'
import {
  ImExplicitFailureError,
  type InboundAttachment,
  type InboundMessage,
  type WechatAdapterController,
} from '../types.ts'
import { createWechatMachine, projectWechatLoginState, projectWechatRuntimeStatus } from './wechat-machine.ts'

const wechatLog = createLogger('im-wechat')

const WECHAT_MAX_CHUNK_CHARS = 1800

/**
 * 将 @wechatbot/wechatbot 的 Storage 持久化到 SQLite settings（走 Electron safeStorage 加密），
 * 避免在磁盘写明文凭据文件。
 */
export function createSqlWechatStorage(db: AppDb, settingKey = IM_WECHAT_STORAGE_KEY): Storage {
  const readAll = (): Record<string, unknown> => loadEncryptedJsonBlob(db, settingKey)
  const writeAll = (data: Record<string, unknown>): void => saveEncryptedJsonBlob(db, data, settingKey)

  return {
    async get<T>(key: string): Promise<T | undefined> {
      const data = readAll()
      return key in data ? (data[key] as T) : undefined
    },
    async set<T>(key: string, value: T): Promise<void> {
      const data = readAll()
      data[key] = value
      writeAll(data)
    },
    async delete(key: string): Promise<void> {
      const data = readAll()
      if (key in data) {
        delete data[key]
        writeAll(data)
      }
    },
    async has(key: string): Promise<boolean> {
      return key in readAll()
    },
    async clear(): Promise<void> {
      writeAll({})
    },
  }
}

export interface WechatAdapterOptions {
  db: AppDb
  onCredentialsChanged?: (meta: { accountId?: string; userId?: string }) => void
}

function extractInboundAttachments(msg: IncomingMessage): InboundAttachment[] {
  const out: InboundAttachment[] = []
  if (msg.images.length > 0) {
    out.push({ kind: 'image', fileName: 'wechat-image.jpg', rawPayload: msg })
  }
  for (const file of msg.files) {
    out.push({ kind: 'file', fileName: file.fileName ?? 'wechat-file', rawPayload: msg })
  }
  return out
}

export function createWechatAdapter(options: WechatAdapterOptions): WechatAdapterController {
  const storage = createSqlWechatStorage(options.db)
  const statusListeners = new Set<(status: ImChannelRuntimeView) => void>()
  const loginListeners = new Set<(state: WechatLoginStateView) => void>()

  let bot: WeChatBot | null = null
  let abortController: AbortController | null = null
  let messageHandler: ((msg: InboundMessage) => Promise<void>) | null = null
  let activeQrPromise: Promise<void> | null = null
  let resolveActiveQr: (() => void) | null = null

  function readStoredCredentials(): Credentials | undefined {
    const blob = loadEncryptedJsonBlob(options.db, IM_WECHAT_STORAGE_KEY)
    const creds = blob.credentials
    if (!creds || typeof creds !== 'object') return undefined
    const record = creds as Partial<Credentials>
    if (typeof record.token === 'string' && record.token.length > 0) {
      return record as Credentials
    }
    return undefined
  }

  function destroyBotInstance(): void {
    if (abortController) {
      abortController.abort()
      abortController = null
    }
    if (bot) {
      try {
        bot.stop()
      } catch {
        // 停止过程容错
      }
      bot = null
    }
  }

  function finishActiveQrPromise(): void {
    const resolver = resolveActiveQr
    resolveActiveQr = null
    activeQrPromise = null
    resolver?.()
  }

  function createBotInstance(): WeChatBot {
    destroyBotInstance()
    const controller = new AbortController()
    abortController = controller
    const instance = new WeChatBot({
      storage,
      autoRelogin: false,
      logLevel: 'warn',
      botAgent: 'Synova/0.1 (desktop)',
      signal: controller.signal,
    })

    instance.on('poll:start', () => {
      actor.send({ type: 'POLL_STARTED' })
    })

    instance.on('poll:success', () => {
      if (projectWechatRuntimeStatus(actor.getSnapshot()).state !== 'connected') {
        actor.send({ type: 'POLL_STARTED' })
      }
    })

    instance.on('session:expired', () => {
      wechatLog.warn('WeChat iLink session expired (-14), requiring QR re-login')
      actor.send({ type: 'SESSION_EXPIRED' })
    })

    instance.on('error', (err) => {
      wechatLog.warn('WeChatBot recoverable error:', errorMessageOf(err))
    })

    instance.on('close', () => {
      actor.send({ type: 'BOT_CLOSED' })
    })

    instance.onMessage(async (msg) => {
      actor.send({ type: 'TOUCH_ACTIVITY', iso: new Date().toISOString() })
      if (!messageHandler) return
      const attachments = extractInboundAttachments(msg)
      // 当消息仅有图片/文件时，SDK 的 msg.text 会返回 "[image]" 占位，清理掉以免干扰纯附件判断
      const rawText = msg.type === 'text' ? msg.text : msg.text.replace(/^\[(?:image|file|voice|video)\]$/i, '').trim()
      const inbound: InboundMessage = {
        channel: 'wechat',
        messageId: msg.messageId ?? `wx-${msg.userId}-${msg.timestamp.getTime()}`,
        chatId: msg.userId,
        senderId: msg.userId,
        senderLabel: msg.userId,
        isGroup: false,
        mentionedBot: true,
        text: rawText,
        ...(attachments.length > 0 ? { attachments } : {}),
        replyContext: { userId: msg.userId },
        receivedAt: msg.timestamp.toISOString(),
      }
      await messageHandler(inbound)
    })

    bot = instance
    return instance
  }

  const machine = createWechatMachine({
    onRunQrLogin: ({ sendBack, receive }) => {
      let settledConfirmed = false
      let cancelled = false
      let rejectVerify: ((err: Error) => void) | null = null
      let resolveVerify: ((code: string) => void) | null = null

      receive((event) => {
        if (event.type !== 'SUBMIT_VERIFY_CODE') return
        const resolver = resolveVerify
        resolveVerify = null
        rejectVerify = null
        resolver?.(event.code.trim())
      })

      const instance = createBotInstance()
      const currentController = abortController

      void instance
        .login({
          force: true,
          callbacks: {
            onQrUrl: (url) => {
              if (!cancelled) sendBack({ type: 'QR_URL_READY', qrUrl: url })
            },
            onScanned: () => {
              if (!cancelled) sendBack({ type: 'QR_SCANNED' })
            },
            onExpired: () => {
              if (!cancelled) sendBack({ type: 'QR_EXPIRED' })
            },
            onVerifyCode: (isRetry) =>
              new Promise<string>((resolve, reject) => {
                if (cancelled) {
                  reject(new Error('登录已取消'))
                  return
                }
                resolveVerify = resolve
                rejectVerify = reject
                sendBack({ type: 'VERIFY_CODE_NEEDED', isRetry })
              }),
          },
        })
        .then((creds) => {
          if (cancelled) return
          settledConfirmed = true
          options.onCredentialsChanged?.({ accountId: creds.accountId, userId: creds.userId })
          sendBack({ type: 'QR_CONFIRMED', accountId: creds.accountId, userId: creds.userId })
          if (messageHandler) {
            void instance.start().catch((err) => {
              if (currentController?.signal.aborted) return
              sendBack({ type: 'POLL_ERROR', message: errorMessageOf(err) })
            })
            sendBack({ type: 'POLL_STARTED' })
          } else {
            sendBack({ type: 'BOT_CLOSED' })
          }
        })
        .catch((err) => {
          if (cancelled || currentController?.signal.aborted) return
          sendBack({ type: 'QR_FAILED', message: errorMessageOf(err) })
        })
        .finally(() => {
          finishActiveQrPromise()
        })

      return () => {
        cancelled = true
        if (rejectVerify) {
          rejectVerify(new Error('登录已取消'))
          rejectVerify = null
          resolveVerify = null
        }
        if (!settledConfirmed) {
          currentController?.abort()
        }
        finishActiveQrPromise()
      }
    },
    onSessionExpired: () => {
      void storage.delete('cursor').catch(() => {})
    },
    onStopBot: () => {
      destroyBotInstance()
    },
    onLogout: () => {
      destroyBotInstance()
      void storage.clear()
      options.onCredentialsChanged?.({ accountId: undefined, userId: undefined })
    },
  })

  const inspector = getSharedStateInspector()
  const actor = createActor(machine, { id: `wechat-${randomUUID()}`, inspect: inspector.inspect })

  let lastStatusKey = ''
  let lastLoginKey = ''
  actor.subscribe((snapshot) => {
    const statusView = projectWechatRuntimeStatus(snapshot)
    const statusKey = `${statusView.state}|${statusView.configured}|${statusView.accountLabel ?? ''}|${statusView.lastActiveAt ?? ''}|${statusView.error ?? ''}`
    if (statusKey !== lastStatusKey) {
      lastStatusKey = statusKey
      for (const listener of statusListeners) listener(statusView)
    }

    const loginView = projectWechatLoginState(snapshot)
    const loginKey = `${loginView.phase}|${loginView.qrUrl ?? ''}|${loginView.isRetry ?? ''}|${loginView.message ?? ''}`
    if (loginKey !== lastLoginKey) {
      lastLoginKey = loginKey
      for (const listener of loginListeners) listener(loginView)
    }
  })
  actor.start()

  async function start(onMessage: (msg: InboundMessage) => Promise<void>): Promise<void> {
    messageHandler = onMessage
    const stored = readStoredCredentials()
    if (!stored) {
      actor.send({ type: 'START_MISSING_CREDS' })
      return
    }
    if (bot?.isRunning && projectWechatRuntimeStatus(actor.getSnapshot()).state === 'connected') return
    actor.send({ type: 'START', hasCredentials: true, accountId: stored.accountId, userId: stored.userId })
    const instance = createBotInstance()
    const currentController = abortController
    try {
      const creds = await instance.login({ force: false })
      options.onCredentialsChanged?.({ accountId: creds.accountId, userId: creds.userId })
      void instance.start().catch((err) => {
        if (currentController?.signal.aborted) return
        wechatLog.error('WeChat polling loop stopped with error:', errorMessageOf(err))
        actor.send({ type: 'POLL_ERROR', message: errorMessageOf(err) })
      })
      actor.send({ type: 'POLL_STARTED' })
    } catch (err) {
      wechatLog.error('WeChat adapter start failed:', errorMessageOf(err))
      actor.send({ type: 'START_MISSING_CREDS' })
    }
  }

  async function stop(): Promise<void> {
    actor.send({ type: 'STOP' })
  }

  function startQrLogin(): Promise<void> {
    if (activeQrPromise) return activeQrPromise
    activeQrPromise = new Promise<void>((resolve) => {
      resolveActiveQr = resolve
    })
    actor.send({ type: 'START_QR_LOGIN' })
    return activeQrPromise
  }

  function submitVerifyCode(code: string): void {
    actor.send({ type: 'SUBMIT_VERIFY_CODE', code })
  }

  async function logout(): Promise<void> {
    actor.send({ type: 'LOGOUT' })
  }

  async function sendTyping(chatId: string): Promise<void> {
    if (!bot) return
    await bot.sendTyping(chatId)
  }

  function hasProactiveContext(chatId: string): boolean {
    if (!bot?.isRunning) return false
    const blob = loadEncryptedJsonBlob(options.db, IM_WECHAT_STORAGE_KEY)
    const tokens = blob.context_tokens
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return false
    const token = (tokens as Record<string, unknown>)[chatId]
    return typeof token === 'string' && token.trim().length > 0
  }

  async function sendText(chatId: string, text: string): Promise<void> {
    if (!bot) throw new ImExplicitFailureError('微信通道未连接', 'not-connected')
    await bot.send(chatId, text)
    actor.send({ type: 'TOUCH_ACTIVITY', iso: new Date().toISOString() })
  }

  async function downloadAttachment(
    attachment: InboundAttachment
  ): Promise<{ bytes: Buffer; fileName: string; mimeType?: string } | null> {
    if (!bot || !attachment.rawPayload) return null
    const downloaded = await bot.download(attachment.rawPayload as IncomingMessage)
    if (!downloaded) return null
    const fileName =
      downloaded.fileName ??
      attachment.fileName ??
      (downloaded.type === 'image' ? 'wechat-image.jpg' : `wechat-${downloaded.type}`)
    return {
      bytes: downloaded.data,
      fileName,
      mimeType: attachment.mimeType,
    }
  }

  return {
    channel: 'wechat',
    maxChunkChars: WECHAT_MAX_CHUNK_CHARS,
    start,
    stop,
    getRuntimeStatus: () => projectWechatRuntimeStatus(actor.getSnapshot()),
    hasProactiveContext,
    sendTyping,
    sendText,
    downloadAttachment,
    onStatusChange: (listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    getLoginState: () => projectWechatLoginState(actor.getSnapshot()),
    onLoginStateChange: (listener) => {
      loginListeners.add(listener)
      return () => loginListeners.delete(listener)
    },
    startQrLogin,
    submitVerifyCode,
    logout,
    hasStoredCredentials: () => Boolean(readStoredCredentials()),
    getAccountMeta: () => {
      const creds = bot?.getCredentials() ?? readStoredCredentials()
      return { accountId: creds?.accountId, userId: creds?.userId }
    },
  }
}
