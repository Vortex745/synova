import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { AppDb } from '../db/client.ts'
import { settings } from '../db/schema.ts'
import { VAULT_KEYS, getVault } from '../secrets/vault.ts'

// 管理员登录 + 手写 HS256 JWT（零依赖，node:crypto 实现）：用户名留 settings 表，口令哈希与 JWT 密钥统一存集中 Vault
const LOGIN_TTL_SECONDS = 43200 // 12h
const SCRYPT_KEYLEN = 64

function getSettingValue(db: AppDb, key: string): string | undefined {
  return db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value
}

function setSettingValue(db: AppDb, key: string, value: string): void {
  db.insert(settings).values({ key, value }).run()
}

export function ensureAdminSeed(db: AppDb): void {
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  if (getSettingValue(db, 'admin.username') === undefined) setSettingValue(db, 'admin.username', 'admin')
  const vault = getVault(db)
  if (vault.get(VAULT_KEYS.adminPasswordHash) === undefined) {
    const legacy = getSettingValue(db, 'admin.passwordHash')
    if (legacy !== undefined) {
      vault.set(VAULT_KEYS.adminPasswordHash, legacy)
    } else {
      const salt = randomBytes(16).toString('hex')
      const hash = scryptSync('admin123', salt, SCRYPT_KEYLEN).toString('hex')
      vault.set(VAULT_KEYS.adminPasswordHash, `${salt}:${hash}`)
    }
  }
  if (vault.get(VAULT_KEYS.adminJwtSecret) === undefined) {
    const legacy = getSettingValue(db, 'admin.jwtSecret')
    vault.set(VAULT_KEYS.adminJwtSecret, legacy ?? randomBytes(32).toString('hex'))
  }
}

export function signToken(db: AppDb, subject: string, ttlSeconds: number): string {
  const secret = getVault(db).get(VAULT_KEYS.adminJwtSecret) ?? getSettingValue(db, 'admin.jwtSecret') ?? ''
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub: subject, iat: now, exp: now + ttlSeconds })).toString('base64url')
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${signature}`
}

export function verifyJwt(db: AppDb, token: string): boolean {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return false
    const [header, payload, signature] = parts
    const secret = getVault(db).get(VAULT_KEYS.adminJwtSecret) ?? getSettingValue(db, 'admin.jwtSecret')
    if (secret === undefined) return false
    const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest()
    const given = Buffer.from(signature, 'base64url')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof claims.exp === 'number' && claims.exp > Math.floor(Date.now() / 1000)
  } catch {
    return false
  }
}

export function loginAdmin(db: AppDb, username: string, password: string): string | null {
  const storedUsername = getSettingValue(db, 'admin.username')
  const storedHash = getVault(db).get(VAULT_KEYS.adminPasswordHash) ?? getSettingValue(db, 'admin.passwordHash')
  if (storedUsername === undefined || storedHash === undefined || username !== storedUsername) return null
  const [salt, hash] = storedHash.split(':')
  if (salt === undefined || hash === undefined) return null
  const candidate = scryptSync(password, salt, SCRYPT_KEYLEN)
  const expected = Buffer.from(hash, 'hex')
  if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return null
  return signToken(db, username, LOGIN_TTL_SECONDS)
}
