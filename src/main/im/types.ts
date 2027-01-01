import type { ImChannel, ImChannelRuntimeView, ImConnectionState, WechatLoginStateView } from '../../shared/protocol.ts'

export interface InboundAttachment {
  kind: 'image' | 'file'
  fileName?: string
  mimeType?: string
  url?: string
  rawPayload?: unknown
}

export interface InboundMessage {
  channel: ImChannel
  messageId: string
  chatId: string
  senderId: string
  senderLabel?: string
  isGroup: boolean
  mentionedBot: boolean
  text: string
  attachments?: InboundAttachment[]
  replyContext: Record<string, string>
  receivedAt: string
}

export interface ImBindingRow {
  channel: ImChannel
  externalChatId: string
  sessionId: string
  replyContext: Record<string, string>
  cursorState: string | null
  updatedAt: string
}

export interface StoredImConfig {
  enabled: boolean
  minimizeToTray: boolean
  requireGroupMention: boolean
  approvalTimeoutSec: number
  rateLimitPerMinute: number
  allowlist: Record<ImChannel, string[]>
  wechat: {
    enabled: boolean
    accountId?: string
    userId?: string
  }
  qq: {
    enabled: boolean
    appId: string
    appSecretEnc: string
  }
}

export class ImExplicitFailureError extends Error {
  readonly reason?: string
  constructor(message: string, reason?: string) {
    super(message)
    this.name = 'ImExplicitFailureError'
    this.reason = reason
  }
}

export interface ImAdapter {
  readonly channel: ImChannel
  readonly maxChunkChars: number
  start(onMessage: (msg: InboundMessage) => Promise<void>): Promise<void>
  stop(): Promise<void>
  getRuntimeStatus(): ImChannelRuntimeView
  hasProactiveContext?(chatId: string): boolean
  sendTyping?(chatId: string, replyContext: Record<string, string>): Promise<void>
  sendText(chatId: string, text: string, replyContext: Record<string, string>): Promise<void>
  downloadAttachment?(
    attachment: InboundAttachment
  ): Promise<{ bytes: Buffer; fileName: string; mimeType?: string } | null>
  onStatusChange?(listener: (status: ImChannelRuntimeView) => void): () => void
}

export interface WechatAdapterController extends ImAdapter {
  getLoginState(): WechatLoginStateView
  onLoginStateChange(listener: (state: WechatLoginStateView) => void): () => void
  startQrLogin(): Promise<void>
  submitVerifyCode(code: string): void
  logout(): Promise<void>
  hasStoredCredentials(): boolean
  getAccountMeta(): { accountId?: string; userId?: string }
}

export interface QqAdapterController extends ImAdapter {
  configure(credentials: { appId: string; appSecret: string }): void
  testConnection(credentials: { appId: string; appSecret: string }): Promise<void>
  logout(): Promise<void>
}

export type AdapterStatusSnapshot = {
  state: ImConnectionState
  accountLabel?: string
  lastActiveAt?: string
  error?: string
}
