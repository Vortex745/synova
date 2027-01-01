import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { encryptSecret } from './crypto.ts'
import { VAULT_KEYS, createSecretVault, migrateLegacySecretsToVault, modelApiKeyVaultKey } from './vault.ts'

const tmpDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-vault-test-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SecretVault', () => {
  test('persists secrets atomically across vault instances without plaintext key names on disk', () => {
    const root = makeTempDir()
    const vaultDir = join(root, '.vault')
    const vault = createSecretVault(vaultDir)
    vault.set(modelApiKeyVaultKey('chat'), 'sk-secret-value-999')
    vault.setJson(VAULT_KEYS.mcpConfig, { mcpServers: { demo: { type: 'http', url: 'https://example.com' } } })

    const rawDisk = readFileSync(vault.path, 'utf8')
    expect(rawDisk.includes('sk-secret-value-999')).toBe(false)
    expect(rawDisk.includes('model.chat.apiKey')).toBe(false)

    const reloaded = createSecretVault(vaultDir)
    expect(reloaded.get(modelApiKeyVaultKey('chat'))).toBe('sk-secret-value-999')
    expect(reloaded.getJson(VAULT_KEYS.mcpConfig)).toEqual({
      mcpServers: { demo: { type: 'http', url: 'https://example.com' } },
    })
  })

  test('migrates legacy DB and pi-agent files idempotently, scrubs app.db, and removes secret files', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    mkdirSync(agentDir, { recursive: true })
    const db = createTestDb()
    const vault = createSecretVault(join(root, '.vault'))

    db.$client.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'models.config',
      JSON.stringify({
        chat: { slot: 'chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-db-chat', model: 'm-1' },
        embedding: { slot: 'embedding', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-db-embed', model: 'e-1' },
      })
    )
    db.$client.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('rag.apiKey', 'sk-rag-legacy')
    db.$client
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .run('im.config', JSON.stringify({ qq: { enabled: true, appId: '123', appSecretEnc: encryptSecret('qq-sec') } }))
    db.$client
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .run('im.wechat.storage', encryptSecret(JSON.stringify({ token: 'wx-tok' })))
    db.$client.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin.passwordHash', 'salt:hash')
    db.$client.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin.jwtSecret', 'jwt-sec')

    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: { siliconflow: { apiKey: 'sk-file-sf' }, 'synova-worker': { apiKey: 'sk-file-w' } },
      }),
      'utf8'
    )
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ openai: { apiKey: 'sk-auth' } }), 'utf8')
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          s1: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer mcp-sec' } },
        },
      }),
      'utf8'
    )

    const first = migrateLegacySecretsToVault(db, agentDir, vault)
    expect(first.removedFiles.length).toBe(3)
    expect(existsSync(join(agentDir, 'models.json'))).toBe(false)
    expect(existsSync(join(agentDir, 'auth.json'))).toBe(false)
    expect(existsSync(join(agentDir, 'mcp.json'))).toBe(false)

    expect(vault.get(modelApiKeyVaultKey('chat'))).toBe('sk-db-chat')
    expect(vault.get(modelApiKeyVaultKey('embedding'))).toBe('sk-db-embed')
    expect(vault.get(modelApiKeyVaultKey('worker'))).toBe('sk-file-w')
    expect(vault.get(VAULT_KEYS.ragApiKey)).toBe('sk-rag-legacy')
    expect(vault.get(VAULT_KEYS.imQqAppSecret)).toBe('qq-sec')
    expect(vault.getJson(VAULT_KEYS.imWechatStorage)).toEqual({ token: 'wx-tok' })
    expect(vault.get(VAULT_KEYS.adminPasswordHash)).toBe('salt:hash')
    expect(vault.get(VAULT_KEYS.adminJwtSecret)).toBe('jwt-sec')
    expect(vault.get(VAULT_KEYS.legacyAuthJson)).toContain('sk-auth')
    expect(vault.get(VAULT_KEYS.mcpConfig)).toContain('mcp-sec')

    const allSettingsRows = db.$client.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string
      value: string
    }>
    const dump = JSON.stringify(allSettingsRows)
    for (const secret of ['sk-db-chat', 'sk-db-embed', 'sk-rag-legacy', 'qq-sec', 'wx-tok', 'salt:hash', 'jwt-sec']) {
      assert.equal(dump.includes(secret), false, `app.db must not contain secret ${secret}`)
    }

    const second = migrateLegacySecretsToVault(db, agentDir, vault)
    expect(second.migratedKeys).toEqual([])
    expect(second.removedFiles).toEqual([])
  })

  test('preserves corrupt legacy JSON files instead of deleting unreadable user config', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    mkdirSync(agentDir, { recursive: true })
    const db = createTestDb()
    const vault = createSecretVault(join(root, '.vault'))

    writeFileSync(join(agentDir, 'mcp.json'), '{ broken json', 'utf8')
    const result = migrateLegacySecretsToVault(db, agentDir, vault)
    expect(result.removedFiles).toEqual([])
    expect(existsSync(join(agentDir, 'mcp.json'))).toBe(true)
  })
})
