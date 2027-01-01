import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMemorySecretVault,
  bindVault,
  migrateLegacySecretsToVault,
  modelApiKeyVaultKey,
} from '../secrets/vault.ts'
import { buildInMemoryModelProvider, getModelSlotConfig } from '../models/service.ts'
import { MODEL_LLM } from '../rag/config.ts'
import { ensurePiProviderSeed } from '../rag/pi-seed.ts'
import {
  parseThinkingTier,
  SDK_LEVEL_BY_TIER,
  THINKING_TIERS,
  tierForLegacyLevel,
  tierForSdkLevel,
} from '../../shared/protocol.ts'
import { toHistoryMessages } from './pi-shared.ts'

function setupDb(): AppDb {
  return createTestDb()
}

function setupAgentDir(): string {
  return mkdtempSync(join(tmpdir(), 'thinking-level-'))
}

test('buildInMemoryModelProvider enables SiliconFlow thinking compat without writing models.json', () => {
  const db = setupDb()
  const agentDir = setupAgentDir()
  const vault = bindVault(db, createMemorySecretVault())
  vault.set(modelApiKeyVaultKey('chat'), 'sk-legacy')
  ensurePiProviderSeed(db, agentDir)

  assert.equal(existsSync(join(agentDir, 'models.json')), false)
  const spec = buildInMemoryModelProvider(getModelSlotConfig(db, 'chat', agentDir))
  assert.equal(spec.modelId, MODEL_LLM)
  assert.equal(spec.apiKey, 'sk-legacy')
  assert.equal(spec.siliconFlowThinkingCompat, true)
})

test('legacy models.json key migrates into vault and removes models.json cleanly', () => {
  const db = setupDb()
  const agentDir = setupAgentDir()
  const vault = bindVault(db, createMemorySecretVault())
  const custom = { name: 'Custom', baseUrl: 'https://example.com/v1', apiKey: 'k', models: [{ id: 'x' }] }
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify(
      {
        providers: {
          custom,
          siliconflow: {
            name: 'SiliconFlow',
            baseUrl: 'https://api.siliconflow.cn/v1',
            apiKey: 'sk-legacy',
            api: 'openai-completions',
            models: [
              {
                id: 'deepseek-ai/DeepSeek-V4.1-Flash',
                contextWindow: 131072,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
      null,
      2
    )
  )

  migrateLegacySecretsToVault(db, agentDir, vault)
  assert.equal(existsSync(join(agentDir, 'models.json')), false)
  assert.equal(vault.get(modelApiKeyVaultKey('chat')), 'sk-legacy')
})

test('ensurePiProviderSeed is idempotent and leaves agentDir free of models.json', () => {
  const db = setupDb()
  const agentDir = setupAgentDir()
  ensurePiProviderSeed(db, agentDir)
  ensurePiProviderSeed(db, agentDir)
  assert.equal(existsSync(join(agentDir, 'models.json')), false)
})

test('thinking tier parsing keeps product tiers and rejects unknown values', () => {
  assert.equal(parseThinkingTier('low'), 'low')
  assert.equal(parseThinkingTier('high'), 'high')
  assert.equal(parseThinkingTier('max'), 'max')
  assert.equal(parseThinkingTier(undefined), 'high', 'absent key defaults to high')
  assert.equal(parseThinkingTier('nonsense'), 'high', 'invalid stored value must not reach the SDK')
  assert.equal(parseThinkingTier(''), 'high')
})

// 旧键 thinking.level 存的是 SDK 档位；high 与新档位同名，迁移必须走独立函数，不能混进 parseThinkingTier
test('legacy SDK levels migrate by strength, old high lands on max', () => {
  assert.equal(tierForLegacyLevel('off'), 'low')
  assert.equal(tierForLegacyLevel('minimal'), 'low')
  assert.equal(tierForLegacyLevel('low'), 'low')
  assert.equal(tierForLegacyLevel('medium'), 'high')
  assert.equal(tierForLegacyLevel('high'), 'max')
  assert.equal(tierForLegacyLevel('xhigh'), 'max')
  assert.equal(tierForLegacyLevel('max'), 'max')
  assert.equal(tierForLegacyLevel(undefined), undefined, 'no legacy value means fall back to the default tier')
  assert.equal(tierForLegacyLevel('nonsense'), undefined)
})

test('SDK_LEVEL_BY_TIER maps three distinct levels and tierForSdkLevel inverts it', () => {
  const levels = THINKING_TIERS.map((tier) => SDK_LEVEL_BY_TIER[tier])
  assert.equal(new Set(levels).size, THINKING_TIERS.length, 'each tier owns its own SDK level')
  assert.equal(tierForSdkLevel('low'), 'low')
  assert.equal(tierForSdkLevel('medium'), 'high')
  assert.equal(tierForSdkLevel('high'), 'max')
})

// 历史恢复：pi 把 thinking 块留在 assistant.content 里，旧实现只取 text 块，重启后思考内容消失。
test('toHistoryMessages carries thinking blocks from assistant content', () => {
  const history = toHistoryMessages([
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先比较两种做法' },
        { type: 'text', text: '结论' },
      ],
    },
  ])
  assert.equal(history.length, 1)
  assert.equal(history[0]!.content, '结论', 'answer text is unchanged')
  assert.equal(history[0]!.thinking, '先比较两种做法', 'thinking text must survive restart')
})
