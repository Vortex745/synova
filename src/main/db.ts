import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import { eq } from 'drizzle-orm'
import type { SandboxMode, SendShortcut, ThinkingTier } from '../shared/protocol.ts'
import {
  DEFAULT_SEND_SHORTCUT,
  DEFAULT_THINKING_TIER,
  normalizeSystemPrompt,
  parseSandboxMode,
  parseThinkingTier,
  tierForLegacyLevel,
} from '../shared/protocol.ts'
import { createDb, type AppDb } from './db/client.ts'
import { settings } from './db/schema.ts'
import { ensureRagTables } from './rag/store.ts'
import { ensureTasksTable } from './tasks/store.ts'

let appDb: AppDb | null = null

export function openDb(): AppDb {
  if (appDb) return appDb

  const client = new DatabaseSync(join(app.getPath('userData'), 'app.db'))
  client.exec('PRAGMA journal_mode = WAL')
  const db = createDb(client)
  ensureSettingsTable(db)
  ensureTasksTable(db)
  ensureRagTables(db)
  appDb = db
  return db
}

export function ensureSettingsTable(db: AppDb): void {
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
}

export const ROUTER_MODEL_KEY = 'router.model'
export const WORKER_MODEL_KEY = 'worker.model'
// 全局思考强度档位：新键 thinking.tier 存产品三档 low/high/max
export const THINKING_TIER_KEY = 'thinking.tier'
// 旧键 thinking.level 存的是 SDK 档位（off/minimal/low/medium/high/xhigh/max），只读不写，用于迁移
export const THINKING_LEVEL_KEY = 'thinking.level'
// 当前聊天会话 id（"chat.currentSessionId"）：每次 Router 创建成功后落账，下次启动按它精确恢复
export const CHAT_CURRENT_SESSION_KEY = 'chat.currentSessionId'
// 长期记忆浮动卡片（"memory.pinned" 钉住态 '1'|'0'，"memory.pinnedPos" 位置 JSON {x,y}）
export const MEMORY_PINNED_KEY = 'memory.pinned'
export const MEMORY_PINNED_POS_KEY = 'memory.pinnedPos'
// 受控 UI 块开关（"ui.blocks.enabled" '1'|'0'）：缺省开启，'0' 为关闭
export const UI_BLOCKS_ENABLED_KEY = 'ui.blocks.enabled'
// 发送快捷键（"chat.sendShortcut" 'enter'|'ctrl-enter'）：缺省 'enter'
export const CHAT_SEND_SHORTCUT_KEY = 'chat.sendShortcut'
// Worker 沙箱权限模式（"sandbox.mode" 'review'|'full-access'）：缺省 'review'
export const SANDBOX_MODE_KEY = 'sandbox.mode'
export const CHAT_SYSTEM_PROMPT_KEY = 'chat.systemPrompt'
// Skills 启停状态（"skills.enabledMap" JSON Record<string, boolean>）：key 为 `${source}:${name}`
export const SKILLS_ENABLED_MAP_KEY = 'skills.enabledMap'
export const MODELS_CONFIG_KEY = 'models.config'
export const IM_CONFIG_KEY = 'im.config'
export const IM_WECHAT_STORAGE_KEY = 'im.wechat.storage'

export function getSetting(db: AppDb, key: string): string | undefined {
  return db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value
}

export function setSetting(db: AppDb, key: string, value: string): void {
  db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run()
}

// 新键优先；没有新键时读旧键并按 SDK 档位强度迁移（旧 high / xhigh / max 都落到新 max），缺省 high
export function getThinkingTierSetting(db: AppDb): ThinkingTier {
  const current = getSetting(db, THINKING_TIER_KEY)
  if (current !== undefined) return parseThinkingTier(current)
  return tierForLegacyLevel(getSetting(db, THINKING_LEVEL_KEY)) ?? DEFAULT_THINKING_TIER
}

// 缺省 true；只有显式 '0' 为关闭
export function getUiBlocksEnabledSetting(db: AppDb): boolean {
  return getSetting(db, UI_BLOCKS_ENABLED_KEY) !== '0'
}

// 缺省 'enter'；只有显式 'ctrl-enter' 为 Ctrl/Cmd+Enter 发送
export function getSendShortcutSetting(db: AppDb): SendShortcut {
  return getSetting(db, CHAT_SEND_SHORTCUT_KEY) === 'ctrl-enter' ? 'ctrl-enter' : DEFAULT_SEND_SHORTCUT
}

// 缺省 'review'（审查模式）；只有显式 'full-access' 为完全访问模式
export function getSandboxModeSetting(db: AppDb): SandboxMode {
  return parseSandboxMode(getSetting(db, SANDBOX_MODE_KEY))
}

export function getSystemPromptSetting(db: AppDb): string {
  const raw = getSetting(db, CHAT_SYSTEM_PROMPT_KEY)
  return raw ? normalizeSystemPrompt(raw) : ''
}

export function getSkillsEnabledMap(db: AppDb): Record<string, boolean> {
  const raw = getSetting(db, SKILLS_ENABLED_MAP_KEY)
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function setSkillsEnabledMap(db: AppDb, map: Record<string, boolean>): void {
  setSetting(db, SKILLS_ENABLED_MAP_KEY, JSON.stringify(map))
}
