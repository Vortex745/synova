import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensurePiProviderSeed } from './pi-seed.ts'
import { MODEL_LLM } from './config.ts'

function setupDb(): AppDb {
  return createTestDb()
}

function setupAgentDir(): string {
  return mkdtempSync(join(tmpdir(), 'rag-pi-seed-'))
}

function getSetting(db: AppDb, key: string): string | undefined {
  const row = db.$client.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

function setSetting(db: AppDb, key: string, value: string): void {
  db.$client.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
}

test('ensurePiProviderSeed defaults router.model without writing models.json to disk', () => {
  const db = setupDb()
  const agentDir = setupAgentDir()
  ensurePiProviderSeed(db, agentDir)
  assert.equal(existsSync(join(agentDir, 'models.json')), false)
  assert.equal(getSetting(db, 'router.model'), `siliconflow/${MODEL_LLM}`)
})

test('ensurePiProviderSeed preserves user-set router.model and is idempotent', () => {
  const db = setupDb()
  const agentDir = setupAgentDir()
  setSetting(db, 'router.model', 'custom/custom-x')

  ensurePiProviderSeed(db, agentDir)
  ensurePiProviderSeed(db, agentDir)

  assert.equal(existsSync(join(agentDir, 'models.json')), false)
  assert.equal(getSetting(db, 'router.model'), 'custom/custom-x')
})
