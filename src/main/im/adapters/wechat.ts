import { WeChatBot, type Credentials, type IncomingMessage, type Storage } from '@wechatbot/wechatbot'
import type { ImChannelRuntimeView, ImConnectionState, WechatLoginStateView } from '../../../shared/protocol.ts'
import { errorMessageOf } from '../../chat/pi-shared.ts'
import type { AppDb } from '../../db/client.ts'
import { IM_WECHAT_STORAGE_KEY } from '../../db.ts'
import { createLogger } from '../../logger.ts'
import { loadEncryptedJsonBlob, saveEncryptedJsonBlob } from '../store.ts'
import type { InboundAttachment, InboundMessage, WechatAdapterController } from '../types.ts'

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
  let state: ImConnectionState = 'disconnected'
  let errorMsg: string | undefined
  let lastActiveAt: string | undefined
  let loginState: WechatLoginStateView = { phase: 'idle' }
  let pendingVerifyCodeResolve: ((code: string) => void) | null = null
  let pendingVerifyCodeReject: ((err: Error) => void) | null = null
  let qrLoginInFlight: Promise<void> | null = null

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

  function buildRuntimeStatus(): ImChannelRuntimeView {
    const creds = bot?.getCredentials() ?? readStoredCredentials()
    return {
      channel: 'wechat',
      enabled: state !== 'disabled',
      configured: Boolean(creds),
      state,
      ...(creds?.userId ? { accountLabel: creds.userId } : {}),
      ...(lastActiveAt ? { lastActiveAt } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
    }
  }

  function emitStatus(): void {
    const snapshot = buildRuntimeStatus()
    for (const listener of statusListeners) listener(snapshot)
  }

  function setLoginState(next: WechatLoginStateView): void {
    loginState = next
    for (const listener of loginListeners) listener(next)
  }

  function setConnectionState(next: ImConnectionState, err?: string): void {
    state = next
    errorMsg = err
    emitStatus()
  }

  function destroyBotInstance(): void {
    if (pendingVerifyCodeReject) {
      pendingVerifyCodeReject(new Error('登录已取消'))
      pendingVerifyCodeReject = null
      pendingVerifyCodeResolve = null
    }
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

  function createBotInstance(): WeChatBot {
    destroyBotInstance()
    abortController = new AbortController()
    const instance = new WeChatBot({
      storage,
      autoRelogin: false,
      logLevel: 'warn',
      botAgent: 'Synova/0.1 (desktop)',
      signal: abortController.signal,
    })

    instance.on('poll:start', () => {
      setConnectionState('connected')
    })

    instance.on('poll:success', () => {
      if (state !== 'connected') setConnectionState('connected')
    })

    instance.on('session:expired', () => {
      wechatLog.warn('WeChat iLink session expired (-14), requiring QR re-login')
      void storage.delete('cursor').catch(() => {})
      setConnectionState('relogin_required', '微信登录态已过期，请重新扫码绑定')
      setLoginState({ phase: 'expired', message: '微信登录态已过期，请重新扫码' })
    })

    instance.on('error', (err) => {
      wechatLog.warn('WeChatBot recoverable error:', errorMessageOf(err))
    })

    instance.on('close', () => {
      if (state === 'connected' || state === 'connecting') {
        setConnectionState('disconnected')
      }
    })

    instance.onMessage(async (msg) => {
      lastActiveAt = new Date().toISOString()
      emitStatus()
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

  async function start(onMessage: (msg: InboundMessage) => Promise<void>): Promise<void> {
    messageHandler = onMessage
    const stored = readStoredCredentials()
    if (!stored) {
      setConnectionState('relogin_required', '尚未扫码绑定微信')
      return
    }
    if (bot?.isRunning && state === 'connected') return
    setConnectionState('connecting')
    const instance = createBotInstance()
    try {
      const creds = await instance.login({ force: false })
      options.onCredentialsChanged?.({ accountId: creds.accountId, userId: creds.userId })
      // bot.start() 是持续轮询循环，后台运行不阻塞启动调用
      void instance.start().catch((err) => {
        if (abortController?.signal.aborted) return
        wechatLog.error('WeChat polling loop stopped with error:', errorMessageOf(err))
        setConnectionState('error', errorMessageOf(err))
      })
      setConnectionState('connected')
    } catch (err) {
      wechatLog.error('WeChat adapter start failed:', errorMessageOf(err))
      setConnectionState('relogin_required', `连接失败：${errorMessageOf(err)}`)
    }
  }

  async function stop(): Promise<void> {
    destroyBotInstance()
    setConnectionState('disconnected')
  }

  async function startQrLogin(): Promise<void> {
    if (qrLoginInFlight) return qrLoginInFlight
    const run = (async () => {
      setLoginState({ phase: 'requesting', message: '正在向微信请求登录二维码…' })
      setConnectionState('connecting')
      const instance = createBotInstance()
      try {
        const creds = await instance.login({
          force: true,
          callbacks: {
            onQrUrl: (url) => {
              setLoginState({ phase: 'qr_ready', qrUrl: url, message: '请使用手机微信扫描二维码' })
            },
            onScanned: () => {
              setLoginState({
                phase: 'scanned',
                qrUrl: loginState.qrUrl,
                message: '已扫码，请在手机微信上点击确认登录',
              })
            },
            onExpired: () => {
              setLoginState({ phase: 'expired', message: '二维码已过期，正在重新获取…' })
            },
            onVerifyCode: (isRetry) =>
              new Promise<string>((resolve, reject) => {
                pendingVerifyCodeResolve = resolve
                pendingVerifyCodeReject = reject
                setLoginState({
                  phase: 'verify_code_required',
                  isRetry,
                  message: isRetry ? '验证码错误，请重新输入手机上显示的数字' : '请输入手机微信上显示的确认数字',
                })
              }),
          },
        })
        options.onCredentialsChanged?.({ accountId: creds.accountId, userId: creds.userId })
        setLoginState({ phase: 'confirmed', message: `已绑定微信账号：${creds.userId}` })
        if (messageHandler) {
          void instance.start().catch((err) => {
            if (abortController?.signal.aborted) return
            setConnectionState('error', errorMessageOf(err))
          })
          setConnectionState('connected')
        } else {
          setConnectionState('disconnected')
        }
      } catch (err) {
        const message = errorMessageOf(err)
        if (!abortController?.signal.aborted) {
          setLoginState({ phase: 'error', message: `扫码登录失败：${message}` })
          setConnectionState('error', message)
        }
      }
    })()

    qrLoginInFlight = run
    try {
      await run
    } finally {
      if (qrLoginInFlight === run) qrLoginInFlight = null
    }
  }

  function submitVerifyCode(code: string): void {
    const resolver = pendingVerifyCodeResolve
    pendingVerifyCodeResolve = null
    pendingVerifyCodeReject = null
    resolver?.(code.trim())
  }

  async function logout(): Promise<void> {
    destroyBotInstance()
    await storage.clear()
    options.onCredentialsChanged?.({ accountId: undefined, userId: undefined })
    setLoginState({ phase: 'idle' })
    setConnectionState('disconnected')
  }

  async function sendTyping(chatId: string): Promise<void> {
    if (!bot) return
    await bot.sendTyping(chatId)
  }

  async function sendText(chatId: string, text: string): Promise<void> {
    if (!bot) throw new Error('微信通道未连接')
    await bot.send(chatId, text)
    lastActiveAt = new Date().toISOString()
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
    getRuntimeStatus: buildRuntimeStatus,
    sendTyping,
    sendText,
    downloadAttachment,
    onStatusChange: (listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    getLoginState: () => loginState,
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
