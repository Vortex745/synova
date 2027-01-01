import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { MODEL_SLOT_IDS } from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { settings } from '../db/schema.ts'
import { createLogger } from '../logger.ts'
import { decryptSecret, encryptSecret } from './crypto.ts'

const vaultLog = createLogger('vault')

export const VAULT_DIR_NAME = '.vault'
export const VAULT_FILE_NAME = 'secrets.enc.json'

export interface SecretVault {
  readonly dir: string
  readonly path: string
  get(key: string): string | undefined
  set(key: string, value: string): void
  delete(key: string): void
  keys(): string[]
  getJson<T>(key: string): T | undefined
  setJson(key: string, value: unknown): void
}

interface VaultEnvelope {
  version: 1
  data: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseVaultMap(raw: string): Record<string, string> {
  try {
    const env = JSON.parse(raw) as Partial<VaultEnvelope>
    if (!env || env.version !== 1 || typeof env.data !== 'string') return {}
    const decrypted = decryptSecret(env.data)
    if (!decrypted) return {}
    const parsed: unknown = JSON.parse(decrypted)
    if (!isPlainObject(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeVaultFileAtomic(dir: string, filePath: string, map: Record<string, string>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const payload = JSON.stringify({ version: 1, data: encryptSecret(JSON.stringify(map)) } satisfies VaultEnvelope)
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // Windows NTFS 忽略 POSIX chmod
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {}
    throw err
  }
}

function makeVaultApi(
  dir: string,
  filePath: string,
  store: Record<string, string>,
  persist?: (next: Record<string, string>) => void
): SecretVault {
  const flush = (): void => {
    persist?.(store)
  }
  return {
    dir,
    path: filePath,
    get: (key) => (Object.hasOwn(store, key) ? store[key] : undefined),
    set: (key, value) => {
      if (store[key] === value) return
      store[key] = value
      flush()
    },
    delete: (key) => {
      if (!Object.hasOwn(store, key)) return
      delete store[key]
      flush()
    },
    keys: () => Object.keys(store),
    getJson: <T>(key: string): T | undefined => {
      const raw = Object.hasOwn(store, key) ? store[key] : undefined
      if (!raw) return undefined
      try {
        return JSON.parse(raw) as T
      } catch {
        return undefined
      }
    },
    setJson: (key, value) => {
      const serialized = JSON.stringify(value)
      if (store[key] === serialized) return
      store[key] = serialized
      flush()
    },
  }
}

export function createSecretVault(vaultDir: string): SecretVault {
  const filePath = join(vaultDir, VAULT_FILE_NAME)
  const store: Record<string, string> = existsSync(filePath) ? parseVaultMap(readFileSync(filePath, 'utf8')) : {}
  return makeVaultApi(vaultDir, filePath, store, (next) => writeVaultFileAtomic(vaultDir, filePath, next))
}

export function createMemorySecretVault(initial: Record<string, string> = {}): SecretVault {
  const store: Record<string, string> = { ...initial }
  return makeVaultApi('memory://vault', 'memory://vault/secrets.enc.json', store)
}

const vaultByDb = new WeakMap<AppDb, SecretVault>()

export function bindVault(db: AppDb, vault: SecretVault): SecretVault {
  vaultByDb.set(db, vault)
  return vault
}

export function getVault(db: AppDb): SecretVault {
  let vault = vaultByDb.get(db)
  if (!vault) {
    vault = createMemorySecretVault()
    vaultByDb.set(db, vault)
  }
  return vault
}

export function modelApiKeyVaultKey(slot: string): string {
  return `model.${slot}.apiKey`
}

export const VAULT_KEYS = {
  ragApiKey: 'rag.apiKey',
  imQqAppSecret: 'im.qq.appSecret',
  imWechatStorage: 'im.wechat.storage',
  mcpConfig: 'mcp.config',
  adminPasswordHash: 'admin.passwordHash',
  adminJwtSecret: 'admin.jwtSecret',
  legacyAuthJson: 'legacy.authJson',
} as const

function getSettingRow(db: AppDb, key: string): string | undefined {
  return db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value
}

function setSettingRow(db: AppDb, key: string, value: string): void {
  db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run()
}

function deleteSettingRow(db: AppDb, key: string): void {
  db.delete(settings).where(eq(settings.key, key)).run()
}

function safeUnlink(filePath: string): boolean {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath)
      return true
    }
  } catch (err) {
    vaultLog.warn(`failed to remove legacy secret file ${filePath}:`, err)
  }
  return false
}

export interface LegacyMigrationResult {
  migratedKeys: string[]
  removedFiles: string[]
}

export function migrateLegacySecretsToVault(db: AppDb, agentDir: string, vault: SecretVault): LegacyMigrationResult {
  const migratedKeys: string[] = []
  const removedFiles: string[] = []

  const modelsCfgRaw = getSettingRow(db, 'models.config')
  if (modelsCfgRaw) {
    try {
      const parsed: unknown = JSON.parse(modelsCfgRaw)
      if (isPlainObject(parsed)) {
        let changed = false
        for (const slot of MODEL_SLOT_IDS) {
          const entry = parsed[slot]
          if (!isPlainObject(entry)) continue
          if (typeof entry.apiKey === 'string') {
            const key = entry.apiKey.trim()
            if (key && !vault.get(modelApiKeyVaultKey(slot))) {
              vault.set(modelApiKeyVaultKey(slot), key)
              migratedKeys.push(modelApiKeyVaultKey(slot))
            }
            delete entry.apiKey
            changed = true
          }
        }
        if (changed) {
          setSettingRow(db, 'models.config', JSON.stringify(parsed))
        }
      }
    } catch {
      // 坏 JSON 不覆盖原行，交由服务层按默认处理
    }
  }

  const ragApiKey = getSettingRow(db, 'rag.apiKey')
  if (ragApiKey !== undefined) {
    const trimmed = ragApiKey.trim()
    if (trimmed && !vault.get(VAULT_KEYS.ragApiKey)) {
      vault.set(VAULT_KEYS.ragApiKey, trimmed)
      migratedKeys.push(VAULT_KEYS.ragApiKey)
    }
    deleteSettingRow(db, 'rag.apiKey')
  }

  const imCfgRaw = getSettingRow(db, 'im.config')
  if (imCfgRaw) {
    try {
      const parsed: unknown = JSON.parse(imCfgRaw)
      if (isPlainObject(parsed) && isPlainObject(parsed.qq) && typeof parsed.qq.appSecretEnc === 'string') {
        const plain = decryptSecret(parsed.qq.appSecretEnc)
        if (plain && !vault.get(VAULT_KEYS.imQqAppSecret)) {
          vault.set(VAULT_KEYS.imQqAppSecret, plain)
          migratedKeys.push(VAULT_KEYS.imQqAppSecret)
        }
        if (parsed.qq.appSecretEnc !== '') {
          parsed.qq.appSecretEnc = ''
          setSettingRow(db, 'im.config', JSON.stringify(parsed))
        }
      }
    } catch {}
  }

  const wechatBlobRaw = getSettingRow(db, 'im.wechat.storage')
  if (wechatBlobRaw !== undefined) {
    const decrypted = decryptSecret(wechatBlobRaw)
    if (decrypted && !vault.get(VAULT_KEYS.imWechatStorage)) {
      try {
        JSON.parse(decrypted)
        vault.set(VAULT_KEYS.imWechatStorage, decrypted)
        migratedKeys.push(VAULT_KEYS.imWechatStorage)
      } catch {}
    }
    deleteSettingRow(db, 'im.wechat.storage')
  }

  for (const [settingKey, vaultKey] of [
    ['admin.passwordHash', VAULT_KEYS.adminPasswordHash],
    ['admin.jwtSecret', VAULT_KEYS.adminJwtSecret],
  ] as const) {
    const value = getSettingRow(db, settingKey)
    if (value !== undefined) {
      if (value && !vault.get(vaultKey)) {
        vault.set(vaultKey, value)
        migratedKeys.push(vaultKey)
      }
      deleteSettingRow(db, settingKey)
    }
  }

  const modelsJsonPath = join(agentDir, 'models.json')
  if (existsSync(modelsJsonPath)) {
    let parsedOk = false
    try {
      const parsed: unknown = JSON.parse(readFileSync(modelsJsonPath, 'utf8'))
      if (isPlainObject(parsed)) {
        parsedOk = true
        if (isPlainObject(parsed.providers)) {
          const providers = parsed.providers
          const importProvider = (providerId: string, slot: 'chat' | 'worker') => {
            const p = providers[providerId]
            if (!isPlainObject(p)) return
            const apiKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : ''
            if (apiKey && apiKey !== 'not-required' && !vault.get(modelApiKeyVaultKey(slot))) {
              vault.set(modelApiKeyVaultKey(slot), apiKey)
              migratedKeys.push(modelApiKeyVaultKey(slot))
            }
            if (
              !getSettingRow(db, 'models.config') &&
              slot === 'chat' &&
              typeof p.baseUrl === 'string' &&
              Array.isArray(p.models) &&
              isPlainObject(p.models[0])
            ) {
              const m = p.models[0]
              if (typeof m.id === 'string' && m.id.trim()) {
                const input = Array.isArray(m.input) ? m.input : []
                const seeded = {
                  chat: {
                    slot: 'chat',
                    protocol: 'openai-compatible',
                    baseUrl: p.baseUrl.trim().replace(/\/+$/, ''),
                    model: m.id.trim(),
                    supportsVision: input.includes('image'),
                    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : 131072,
                  },
                }
                setSettingRow(db, 'models.config', JSON.stringify(seeded))
              }
            }
          }
          importProvider('synova-chat', 'chat')
          importProvider('siliconflow', 'chat')
          importProvider('synova-worker', 'worker')
        }
      }
    } catch (err) {
      vaultLog.warn('failed reading legacy models.json before removal:', err)
    }
    if (parsedOk && safeUnlink(modelsJsonPath)) removedFiles.push(modelsJsonPath)
  }

  const authJsonPath = join(agentDir, 'auth.json')
  if (existsSync(authJsonPath)) {
    let parsedOk = false
    try {
      const text = readFileSync(authJsonPath, 'utf8').trim()
      if (text) JSON.parse(text)
      parsedOk = true
      if (text && text !== '{}' && !vault.get(VAULT_KEYS.legacyAuthJson)) {
        vault.set(VAULT_KEYS.legacyAuthJson, text)
        migratedKeys.push(VAULT_KEYS.legacyAuthJson)
      }
    } catch (err) {
      vaultLog.warn('failed reading legacy auth.json before removal:', err)
    }
    if (parsedOk && safeUnlink(authJsonPath)) removedFiles.push(authJsonPath)
  }

  const mcpJsonPath = join(agentDir, 'mcp.json')
  if (existsSync(mcpJsonPath)) {
    let parsedOk = false
    try {
      const text = readFileSync(mcpJsonPath, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (isPlainObject(parsed)) {
        parsedOk = true
        if (!vault.get(VAULT_KEYS.mcpConfig)) {
          vault.set(VAULT_KEYS.mcpConfig, JSON.stringify(parsed))
          migratedKeys.push(VAULT_KEYS.mcpConfig)
        }
      }
    } catch (err) {
      vaultLog.warn('failed reading legacy mcp.json before removal:', err)
    }
    if (parsedOk && safeUnlink(mcpJsonPath)) removedFiles.push(mcpJsonPath)
  }

  return { migratedKeys, removedFiles }
}
