import { randomBytes } from 'node:crypto'
import * as electron from 'electron'
import { and, desc, eq, lt } from 'drizzle-orm'
import type { AutomationPushTarget, ImChannel, ImConfigView, ImPairingView } from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { IM_CONFIG_KEY, IM_WECHAT_STORAGE_KEY, getSetting, setSetting } from '../db.ts'
import { imBindings, imDedup, imPairings } from '../db/schema.ts'
import type { ImBindingRow, StoredImConfig } from './types.ts'

export const DEFAULT_IM_APPROVAL_TIMEOUT_SEC = 300
export const DEFAULT_IM_RATE_LIMIT_PER_MINUTE = 20
export const DEFAULT_IM_PAIRING_TTL_MS = 10 * 60 * 1000
export const DEFAULT_IM_DEDUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

// 去掉易混淆字符（0/O/1/I），生成 6 位大写配对码
const PAIRING_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

function getSafeStorage(): typeof electron.safeStorage | undefined {
  try {
    const ss = electron.safeStorage
    return ss && typeof ss.isEncryptionAvailable === 'function' ? ss : undefined
  } catch {
    return undefined
  }
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  const ss = getSafeStorage()
  try {
    if (ss && ss.isEncryptionAvailable()) {
      return `enc:${ss.encryptString(plain).toString('base64')}`
    }
  } catch {
    // 无桌面密钥环环境（测试/无头）回退明文前缀标记
  }
  return `plain:${Buffer.from(plain, 'utf8').toString('base64')}`
}

export function decryptSecret(stored: string | undefined): string {
  if (!stored) return ''
  if (stored.startsWith('enc:')) {
    const ss = getSafeStorage()
    try {
      if (ss && ss.isEncryptionAvailable()) {
        return ss.decryptString(Buffer.from(stored.slice(4), 'base64'))
      }
    } catch {
      return ''
    }
    return ''
  }
  if (stored.startsWith('plain:')) {
    try {
      return Buffer.from(stored.slice(6), 'base64').toString('utf8')
    } catch {
      return ''
    }
  }
  return stored
}

export function ensureImTables(db: AppDb): void {
  db.$client.exec(`CREATE TABLE IF NOT EXISTS im_bindings (
    channel TEXT NOT NULL,
    external_chat_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reply_context TEXT NOT NULL DEFAULT '{}',
    cursor_state TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (channel, external_chat_id)
  )`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_im_bindings_session ON im_bindings(session_id)`)

  db.$client.exec(`CREATE TABLE IF NOT EXISTS im_pairings (
    code TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_label TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL
  )`)
  db.$client.exec(`CREATE INDEX IF NOT EXISTS idx_im_pairings_sender ON im_pairings(channel, sender_id, status)`)

  db.$client.exec(`CREATE TABLE IF NOT EXISTS im_dedup (
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (channel, message_id)
  )`)
}

export function createDefaultImConfig(): StoredImConfig {
  return {
    enabled: false,
    minimizeToTray: true,
    requireGroupMention: true,
    approvalTimeoutSec: DEFAULT_IM_APPROVAL_TIMEOUT_SEC,
    rateLimitPerMinute: DEFAULT_IM_RATE_LIMIT_PER_MINUTE,
    allowlist: {
      wechat: [],
      qq: [],
    },
    wechat: {
      enabled: false,
    },
    qq: {
      enabled: false,
      appId: '',
      appSecretEnc: '',
    },
  }
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function getImConfig(db: AppDb): StoredImConfig {
  const defaults = createDefaultImConfig()
  const raw = getSetting(db, IM_CONFIG_KEY)
  if (!raw) return defaults
  try {
    const parsed = JSON.parse(raw) as Partial<StoredImConfig>
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
      minimizeToTray: typeof parsed.minimizeToTray === 'boolean' ? parsed.minimizeToTray : defaults.minimizeToTray,
      requireGroupMention:
        typeof parsed.requireGroupMention === 'boolean' ? parsed.requireGroupMention : defaults.requireGroupMention,
      approvalTimeoutSec:
        typeof parsed.approvalTimeoutSec === 'number' &&
        Number.isFinite(parsed.approvalTimeoutSec) &&
        parsed.approvalTimeoutSec >= 30
          ? Math.round(parsed.approvalTimeoutSec)
          : defaults.approvalTimeoutSec,
      rateLimitPerMinute:
        typeof parsed.rateLimitPerMinute === 'number' &&
        Number.isFinite(parsed.rateLimitPerMinute) &&
        parsed.rateLimitPerMinute >= 1
          ? Math.round(parsed.rateLimitPerMinute)
          : defaults.rateLimitPerMinute,
      allowlist: {
        wechat: normalizeStringList(parsed.allowlist?.wechat),
        qq: normalizeStringList(parsed.allowlist?.qq),
      },
      wechat: {
        enabled: typeof parsed.wechat?.enabled === 'boolean' ? parsed.wechat.enabled : defaults.wechat.enabled,
        ...(typeof parsed.wechat?.accountId === 'string' ? { accountId: parsed.wechat.accountId } : {}),
        ...(typeof parsed.wechat?.userId === 'string' ? { userId: parsed.wechat.userId } : {}),
      },
      qq: {
        enabled: typeof parsed.qq?.enabled === 'boolean' ? parsed.qq.enabled : defaults.qq.enabled,
        appId: typeof parsed.qq?.appId === 'string' ? parsed.qq.appId : '',
        appSecretEnc: typeof parsed.qq?.appSecretEnc === 'string' ? parsed.qq.appSecretEnc : '',
      },
    }
  } catch {
    return defaults
  }
}

export function saveImConfig(db: AppDb, config: StoredImConfig): void {
  setSetting(db, IM_CONFIG_KEY, JSON.stringify(config))
}

export function toImConfigView(config: StoredImConfig): ImConfigView {
  return {
    enabled: config.enabled,
    minimizeToTray: config.minimizeToTray,
    requireGroupMention: config.requireGroupMention,
    approvalTimeoutSec: config.approvalTimeoutSec,
    rateLimitPerMinute: config.rateLimitPerMinute,
    allowlist: {
      wechat: [...config.allowlist.wechat],
      qq: [...config.allowlist.qq],
    },
    wechat: {
      enabled: config.wechat.enabled,
      ...(config.wechat.accountId ? { accountId: config.wechat.accountId } : {}),
      ...(config.wechat.userId ? { userId: config.wechat.userId } : {}),
    },
    qq: {
      enabled: config.qq.enabled,
      appId: config.qq.appId,
      hasSecret: decryptSecret(config.qq.appSecretEnc).length > 0,
    },
  }
}

export function addAllowlistUser(db: AppDb, channel: ImChannel, senderId: string): StoredImConfig {
  const config = getImConfig(db)
  const trimmed = senderId.trim()
  if (trimmed && !config.allowlist[channel].includes(trimmed)) {
    config.allowlist[channel] = [...config.allowlist[channel], trimmed]
    saveImConfig(db, config)
  }
  return config
}

export function removeAllowlistUser(db: AppDb, channel: ImChannel, senderId: string): StoredImConfig {
  const config = getImConfig(db)
  config.allowlist[channel] = config.allowlist[channel].filter((id) => id !== senderId)
  saveImConfig(db, config)
  return config
}

function parseReplyContext(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function getImBinding(db: AppDb, channel: ImChannel, externalChatId: string): ImBindingRow | undefined {
  const row = db
    .select()
    .from(imBindings)
    .where(and(eq(imBindings.channel, channel), eq(imBindings.externalChatId, externalChatId)))
    .get()
  if (!row) return undefined
  return {
    channel: row.channel as ImChannel,
    externalChatId: row.externalChatId,
    sessionId: row.sessionId,
    replyContext: parseReplyContext(row.replyContext),
    cursorState: row.cursorState,
    updatedAt: row.updatedAt,
  }
}

export function getImBindingBySessionId(db: AppDb, sessionId: string): ImBindingRow | undefined {
  const row = db.select().from(imBindings).where(eq(imBindings.sessionId, sessionId)).get()
  if (!row) return undefined
  return {
    channel: row.channel as ImChannel,
    externalChatId: row.externalChatId,
    sessionId: row.sessionId,
    replyContext: parseReplyContext(row.replyContext),
    cursorState: row.cursorState,
    updatedAt: row.updatedAt,
  }
}

export function listImBindings(db: AppDb): ImBindingRow[] {
  const rows = db.select().from(imBindings).all()
  return rows.map((row) => ({
    channel: row.channel as ImChannel,
    externalChatId: row.externalChatId,
    sessionId: row.sessionId,
    replyContext: parseReplyContext(row.replyContext),
    cursorState: row.cursorState,
    updatedAt: row.updatedAt,
  }))
}

function formatPushTargetShortId(id: string): string {
  return id.length <= 14 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`
}

function formatPushTargetLabel(channel: ImChannel, chatId: string, chatKind?: 'c2c' | 'group'): string {
  const shortId = formatPushTargetShortId(chatId)
  if (channel === 'wechat') return `微信 · ${shortId}`
  return chatKind === 'group' ? `QQ 群聊 · ${shortId}` : `QQ 私聊 · ${shortId}`
}

export function listImPushTargets(db: AppDb): AutomationPushTarget[] {
  const targets: AutomationPushTarget[] = []
  const seen = new Set<string>()

  const pushUnique = (channel: ImChannel, rawChatId: string, chatKind?: 'c2c' | 'group') => {
    const chatId = rawChatId.trim()
    if (!chatId) return
    const key = `${channel}:${chatId}`
    if (seen.has(key)) return
    seen.add(key)
    const normalizedKind = channel === 'qq' ? (chatKind === 'group' ? 'group' : 'c2c') : undefined
    targets.push({
      channel,
      chatId,
      ...(normalizedKind ? { chatKind: normalizedKind } : {}),
      label: formatPushTargetLabel(channel, chatId, normalizedKind),
    })
  }

  for (const binding of listImBindings(db)) {
    const kind = binding.channel === 'qq' && binding.replyContext.chatKind === 'group' ? 'group' : 'c2c'
    pushUnique(binding.channel, binding.externalChatId, binding.channel === 'qq' ? kind : undefined)
  }

  const config = getImConfig(db)
  for (const chatId of config.allowlist.wechat) {
    pushUnique('wechat', chatId)
  }
  for (const chatId of config.allowlist.qq) {
    pushUnique('qq', chatId, 'c2c')
  }

  return targets
}

export function upsertImBinding(
  db: AppDb,
  binding: {
    channel: ImChannel
    externalChatId: string
    sessionId: string
    replyContext: Record<string, string>
    cursorState?: string | null
  }
): void {
  const updatedAt = new Date().toISOString()
  const replyContextJson = JSON.stringify(binding.replyContext)
  db.$client
    .prepare(
      `INSERT INTO im_bindings (channel, external_chat_id, session_id, reply_context, cursor_state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel, external_chat_id) DO UPDATE SET
         session_id = excluded.session_id,
         reply_context = excluded.reply_context,
         cursor_state = COALESCE(excluded.cursor_state, im_bindings.cursor_state),
         updated_at = excluded.updated_at`
    )
    .run(
      binding.channel,
      binding.externalChatId,
      binding.sessionId,
      replyContextJson,
      binding.cursorState ?? null,
      updatedAt
    )
}

export function recordMessageIfNew(db: AppDb, channel: ImChannel, messageId: string, nowMs = Date.now()): boolean {
  const result = db.$client
    .prepare('INSERT OR IGNORE INTO im_dedup (channel, message_id, created_at) VALUES (?, ?, ?)')
    .run(channel, messageId, new Date(nowMs).toISOString())
  return Number(result.changes) > 0
}

export function pruneOldDedup(db: AppDb, nowMs = Date.now(), retentionMs = DEFAULT_IM_DEDUP_RETENTION_MS): number {
  const cutoff = new Date(nowMs - retentionMs).toISOString()
  const result = db.delete(imDedup).where(lt(imDedup.createdAt, cutoff)).run()
  return Number(result.changes)
}

function generatePairingCode(): string {
  const bytes = randomBytes(6)
  let out = ''
  for (let i = 0; i < 6; i++) {
    out += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length]!
  }
  return out
}

export function createOrRefreshPairing(
  db: AppDb,
  params: { channel: ImChannel; senderId: string; senderLabel?: string; nowMs?: number; ttlMs?: number }
): ImPairingView {
  const nowMs = params.nowMs ?? Date.now()
  const ttlMs = params.ttlMs ?? DEFAULT_IM_PAIRING_TTL_MS
  const nowIso = new Date(nowMs).toISOString()
  // 已有未过期 pending 配对码时直接复用，避免用户连发几条消息生成一堆作废码
  const existing = db
    .select()
    .from(imPairings)
    .where(
      and(
        eq(imPairings.channel, params.channel),
        eq(imPairings.senderId, params.senderId),
        eq(imPairings.status, 'pending')
      )
    )
    .orderBy(desc(imPairings.createdAt))
    .get()
  if (existing && existing.expiresAt > nowIso) {
    return {
      code: existing.code,
      channel: existing.channel as ImChannel,
      senderId: existing.senderId,
      senderLabel: existing.senderLabel,
      expiresAt: existing.expiresAt,
      createdAt: existing.createdAt,
    }
  }
  if (existing) {
    db.update(imPairings).set({ status: 'expired' }).where(eq(imPairings.code, existing.code)).run()
  }

  let code = generatePairingCode()
  for (let attempt = 0; attempt < 5; attempt++) {
    const clash = db.select({ code: imPairings.code }).from(imPairings).where(eq(imPairings.code, code)).get()
    if (!clash) break
    code = generatePairingCode()
  }
  const expiresAt = new Date(nowMs + ttlMs).toISOString()
  const senderLabel = (params.senderLabel ?? '').trim()
  db.insert(imPairings)
    .values({
      code,
      channel: params.channel,
      senderId: params.senderId,
      senderLabel,
      expiresAt,
      status: 'pending',
      createdAt: nowIso,
    })
    .run()
  return {
    code,
    channel: params.channel,
    senderId: params.senderId,
    senderLabel,
    expiresAt,
    createdAt: nowIso,
  }
}

export function listPendingPairings(db: AppDb, nowMs = Date.now()): ImPairingView[] {
  const nowIso = new Date(nowMs).toISOString()
  // 先将过期 pending 标为 expired，保持列表干净
  db.update(imPairings)
    .set({ status: 'expired' })
    .where(and(eq(imPairings.status, 'pending'), lt(imPairings.expiresAt, nowIso)))
    .run()
  const rows = db
    .select()
    .from(imPairings)
    .where(eq(imPairings.status, 'pending'))
    .orderBy(desc(imPairings.createdAt))
    .all()
  return rows.map((row) => ({
    code: row.code,
    channel: row.channel as ImChannel,
    senderId: row.senderId,
    senderLabel: row.senderLabel,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  }))
}

export function resolvePairing(
  db: AppDb,
  code: string,
  decision: 'approved' | 'rejected',
  nowMs = Date.now()
): { ok: true; pairing: ImPairingView } | { ok: false; reason: string } {
  const normalized = code.trim().toUpperCase()
  const row = db.select().from(imPairings).where(eq(imPairings.code, normalized)).get()
  if (!row) return { ok: false, reason: '配对码不存在' }
  if (row.status !== 'pending') return { ok: false, reason: '配对码已处理或失效' }
  const nowIso = new Date(nowMs).toISOString()
  if (row.expiresAt <= nowIso) {
    db.update(imPairings).set({ status: 'expired' }).where(eq(imPairings.code, normalized)).run()
    return { ok: false, reason: '配对码已过期' }
  }
  db.update(imPairings).set({ status: decision }).where(eq(imPairings.code, normalized)).run()
  if (decision === 'approved') {
    addAllowlistUser(db, row.channel as ImChannel, row.senderId)
  }
  return {
    ok: true,
    pairing: {
      code: row.code,
      channel: row.channel as ImChannel,
      senderId: row.senderId,
      senderLabel: row.senderLabel,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    },
  }
}

export function loadEncryptedJsonBlob(db: AppDb, key = IM_WECHAT_STORAGE_KEY): Record<string, unknown> {
  const raw = getSetting(db, key)
  if (!raw) return {}
  const decrypted = decryptSecret(raw)
  if (!decrypted) return {}
  try {
    const parsed: unknown = JSON.parse(decrypted)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function saveEncryptedJsonBlob(db: AppDb, data: Record<string, unknown>, key = IM_WECHAT_STORAGE_KEY): void {
  setSetting(db, key, encryptSecret(JSON.stringify(data)))
}
