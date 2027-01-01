import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import { createSiliconFlowClient } from '../rag/siliconflow.ts'
import { generateProactiveMessage, ProactiveGeneratorError, type ProactiveGenerationInput } from './generator.ts'
import { RETRY_INTERVAL_MS } from './policy.ts'
import { createProactiveScheduler } from './scheduler.ts'
import { ensureProactiveTables, getProactiveEventById, upsertProactiveEvent } from './store.ts'

function makeDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

function makeInput(overrides: Partial<ProactiveGenerationInput> = {}): ProactiveGenerationInput {
  return {
    items: [
      {
        title: '测试事项',
        changeSummary: '明天有重要安排',
        tense: 'preview',
        allowModelSkip: false,
      },
    ],
    allowModelSkip: false,
    recentDialogue: [],
    recentSentSummaries: [],
    maxChunkChars: 500,
    nowIso: '2027-01-05T12:00:00.000Z',
    timeZone: 'Asia/Shanghai',
    ...overrides,
  }
}

describe('proactive generator', () => {
  for (const status of [429, 503]) {
    test(`continuous HTTP ${status} with scheduler retries triggers strictly 3 HTTP requests total`, async () => {
      const db = makeDb()
      let nowMs = Date.parse('2027-01-05T12:00:00+08:00')
      let fetchCalls = 0

      const mockFetch: typeof fetch = async () => {
        fetchCalls += 1
        return new Response(`error ${status}`, { status })
      }
      const client = createSiliconFlowClient({
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'test-key',
        maxRetries: 0,
        fetchImpl: mockFetch,
      })

      const { row } = upsertProactiveEvent(db, {
        dedupKey: `ev-${status}`,
        eventKey: `ek-${status}`,
        source: 'calendar',
        category: 'generic',
        priority: 80,
        mergeWindowKey: '2027-01-05T12:00',
        allowModelSkip: false,
        title: 'Retry Test',
        changeSummary: 'Summary',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 4 * 3600_000).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      })

      const scheduler = createProactiveScheduler({
        db,
        now: () => nowMs,
        timeZone: 'Asia/Shanghai',
        isModelConfigured: () => true,
        scanCalendar: async () => {},
        resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
        peekDesktopFallbackSessionId: () => null,
        getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
        getMaxChunkChars: () => 500,
        getMemorySnapshotText: () => undefined,
        getRecentDialogue: () => [],
        getResponsePreferences: () => undefined,
        generate: ({ input, signal }) => generateProactiveMessage({ client, model: 'test-model', input, signal }),
        deliver: async () => {
          throw new Error('should not deliver')
        },
        appendProactiveMessage: async () => ({ appended: true }),
        pushLiveProactiveMessage: () => {},
        rolloverYearly: () => {},
      })

      await scheduler.runTick()
      assert.equal(fetchCalls, 1)
      assert.equal(getProactiveEventById(db, row.id)?.status, 'retry_wait')
      assert.equal(getProactiveEventById(db, row.id)?.retryCount, 1)

      nowMs += RETRY_INTERVAL_MS
      await scheduler.runTick()
      assert.equal(fetchCalls, 2)
      assert.equal(getProactiveEventById(db, row.id)?.status, 'retry_wait')
      assert.equal(getProactiveEventById(db, row.id)?.retryCount, 2)

      nowMs += RETRY_INTERVAL_MS
      await scheduler.runTick()
      assert.equal(fetchCalls, 3)
      assert.equal(getProactiveEventById(db, row.id)?.status, 'failed')

      // Further ticks must not send a 4th request.
      nowMs += RETRY_INTERVAL_MS
      await scheduler.runTick()
      assert.equal(fetchCalls, 3)
    })
  }

  test('validates skip permissions, empty/overlong/raw-JSON messages, and accepts valid code-fenced JSON', async () => {
    await assert.rejects(
      () =>
        generateProactiveMessage({
          client: {
            chatComplete: async () => JSON.stringify({ action: 'skip', title: 'x', reason: 'meh' }),
          },
          model: 'm',
          input: makeInput({ allowModelSkip: false }),
        }),
      (err: unknown) => err instanceof ProactiveGeneratorError && err.retryable
    )

    const skipped = await generateProactiveMessage({
      client: {
        chatComplete: async () => JSON.stringify({ action: 'skip', title: 'x', reason: 'not relevant' }),
      },
      model: 'm',
      input: makeInput({ allowModelSkip: true }),
    })
    assert.deepEqual(skipped, { action: 'skip', title: 'x', reason: 'not relevant' })

    await assert.rejects(
      () =>
        generateProactiveMessage({
          client: {
            chatComplete: async () => JSON.stringify({ action: 'send', title: 'x', message: '   ', reason: '' }),
          },
          model: 'm',
          input: makeInput(),
        }),
      ProactiveGeneratorError
    )

    await assert.rejects(
      () =>
        generateProactiveMessage({
          client: {
            chatComplete: async () =>
              JSON.stringify({ action: 'send', title: 'x', message: 'a'.repeat(21), reason: '' }),
          },
          model: 'm',
          input: makeInput({ maxChunkChars: 20 }),
        }),
      ProactiveGeneratorError
    )

    await assert.rejects(
      () =>
        generateProactiveMessage({
          client: {
            chatComplete: async () =>
              JSON.stringify({ action: 'send', title: 'x', message: '{"nested":1}', reason: '' }),
          },
          model: 'm',
          input: makeInput(),
        }),
      ProactiveGeneratorError
    )

    const ok = await generateProactiveMessage({
      client: {
        chatComplete: async () =>
          '```json\n{"action":"send","title":"明日提醒","message":"明天有重要安排，记得提前准备。","reason":"reminder"}\n```',
      },
      model: 'm',
      input: makeInput(),
    })
    assert.deepEqual(ok, {
      action: 'send',
      title: '明日提醒',
      message: '明天有重要安排，记得提前准备。',
      reason: 'reminder',
    })
  })

  test('unconfigured model triggers 0 LLM requests and abort cancels immediately', async () => {
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    let genCalls = 0
    upsertProactiveEvent(db, {
      dedupKey: 'ev-unconfigured',
      eventKey: 'ek-unconfigured',
      source: 'calendar',
      category: 'generic',
      priority: 80,
      mergeWindowKey: '2027-01-05T12:00',
      allowModelSkip: false,
      title: 'T',
      changeSummary: 'S',
      triggerAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      nowIso: new Date(nowMs).toISOString(),
    })

    const scheduler = createProactiveScheduler({
      db,
      now: () => nowMs,
      timeZone: 'Asia/Shanghai',
      isModelConfigured: () => false,
      scanCalendar: async () => {},
      resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
      peekDesktopFallbackSessionId: () => null,
      getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
      getMaxChunkChars: () => 500,
      getMemorySnapshotText: () => undefined,
      getRecentDialogue: () => [],
      getResponsePreferences: () => undefined,
      generate: async () => {
        genCalls += 1
        return { action: 'send', title: 'T', message: 'hi', reason: '' }
      },
      deliver: async () => ({
        status: 'sent',
        deliveryId: 'd1',
        channel: 'desktop',
        targetChatId: 'desktop',
        sessionId: 's1',
      }),
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    await scheduler.runTick()
    assert.equal(genCalls, 0)

    const controller = new AbortController()
    controller.abort()
    const client = createSiliconFlowClient({
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'test',
      maxRetries: 0,
      fetchImpl: async () => {
        throw new Error('fetch must not run when aborted')
      },
    })
    await assert.rejects(() =>
      generateProactiveMessage({ client, model: 'm', input: makeInput(), signal: controller.signal })
    )
  })
})
