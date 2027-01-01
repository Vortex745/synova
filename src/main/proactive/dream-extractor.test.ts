import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, test } from 'vitest'
import { formatAttachmentBlocks, formatEnvContextBlock, PROACTIVE_MESSAGE_PROVIDER } from '../chat/pi-shared.ts'
import { createDb, type AppDb } from '../db/client.ts'
import type { ChatContent } from '../rag/siliconflow.ts'
import {
  CONSOLIDATION_NO_CHANGE,
  extractUserRecordsFromJsonl,
  readMemoryMeta,
  runConsolidation,
  type ConsolidatedUserRecord,
  type MemoryChatClient,
} from '../memory/consolidator.ts'
import { localDateTimeToUtcIso } from './calendar-sensor.ts'
import {
  ingestDreamTranscript,
  matchesPersonalDateCandidate,
  persistDreamCandidates,
  processDreamCandidates,
  stripNonDialogueNoise,
} from './dream-extractor.ts'
import {
  ensureProactiveTables,
  getProactiveEventByDedupKey,
  listEventsByStatus,
  listProactiveEventsByEventKey,
} from './store.ts'

const TZ = 'Asia/Shanghai'
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function createTestDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dream-consolidate-'))
  dirs.push(dir)
  return dir
}

function contentText(content: ChatContent): string {
  return typeof content === 'string' ? content : JSON.stringify(content)
}

function extractUserMessage(prompt: string): string {
  const match = /<user_message>\n([\s\S]*?)\n<\/user_message>/.exec(prompt)
  return match ? match[1]! : prompt
}

describe('dream-extractor', () => {
  test('filters code blocks, logs, stack traces, and test examples with zero LLM calls', async () => {
    const db = createTestDb()
    try {
      const noiseTexts = [
        '```ts\nconst msg = "明天面试"\n```',
        '帮我看看 `明天体检` 这个字符串',
        'ERROR 2027-01-01T10:00:00Z 明天面试失败',
        '    at runTask (C:\\app\\task.ts:42:10)',
        '测试示例：明天是我生日',
        '例如：下周取消航班',
        'console.log("明天约饭")',
      ]
      for (const text of noiseTexts) {
        assert.equal(matchesPersonalDateCandidate(text), false, `expected noise filtered: ${text}`)
      }
      assert.equal(stripNonDialogueNoise('```js\n明天\n```\nINFO 明天体检'), '')

      const records: ConsolidatedUserRecord[] = noiseTexts.map((text, i) => ({
        sessionId: 's1',
        messageId: `noise-${i}`,
        rawText: text,
        text,
        sentAt: '2027-01-01T12:00:00+08:00',
        timezone: TZ,
      }))
      let llmCalls = 0
      const client: MemoryChatClient = {
        async chatComplete() {
          llmCalls += 1
          return JSON.stringify({ actions: [] })
        },
      }
      const res = await ingestDreamTranscript({ db, records, client, model: 'test', defaultTimeZone: TZ })
      assert.equal(res.insertedCandidates, 0)
      assert.equal(res.llmCalls, 0)
      assert.equal(llmCalls, 0)
    } finally {
      db.$client.close()
    }
  })

  test('resolves cross-midnight and cross-year relative dates strictly against source_sent_at', async () => {
    const db = createTestDb()
    try {
      const seenPrompts: string[] = []
      const client: MemoryChatClient = {
        async chatComplete(req) {
          const userPrompt = req.messages.map((m) => contentText(m.content)).join('\n')
          seenPrompts.push(userPrompt)
          if (userPrompt.includes('2027-01-01T23:58:00+08:00')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'interview:acme',
                  title: 'Acme 面试',
                  summary: '明天面试',
                  targetDate: '2027-01-02',
                  recurrence: 'none',
                },
              ],
            })
          }
          if (userPrompt.includes('2026-12-31T23:50:00+08:00')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'dinner:newyear',
                  title: '元旦聚餐',
                  summary: '明天聚餐',
                  targetDate: '2027-01-01',
                  recurrence: 'none',
                },
              ],
            })
          }
          return JSON.stringify({ actions: [] })
        },
      }

      const resCrossYear = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-cross-year',
            rawText: '明天和朋友聚餐',
            text: '明天和朋友聚餐',
            sentAt: '2026-12-31T23:50:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-01T00:05:00+08:00'),
        defaultTimeZone: TZ,
      })

      const resCrossMidnight = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-cross-midnight',
            rawText: '明天面试有点紧张',
            text: '明天面试有点紧张',
            sentAt: '2027-01-01T23:58:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-02T00:08:00+08:00'),
        defaultTimeZone: TZ,
      })

      assert.equal(resCrossYear.added, 1)
      assert.equal(resCrossMidnight.added, 1)
      assert.ok(seenPrompts.some((p) => p.includes('<source_sent_at>2027-01-01T23:58:00+08:00</source_sent_at>')))
      assert.ok(seenPrompts.some((p) => p.includes('<source_sent_at>2026-12-31T23:50:00+08:00</source_sent_at>')))

      const interview = getProactiveEventByDedupKey(db, 'personal:interview:acme:2027-01-02')
      assert.ok(interview)
      assert.equal(interview.priority, 100)
      assert.equal(interview.allowModelSkip, false)
      assert.equal(interview.triggerAt, localDateTimeToUtcIso('2027-01-01', 20, 0, TZ))
      assert.equal(interview.expiresAt, localDateTimeToUtcIso('2027-01-02', 18, 0, TZ))

      const dinner = getProactiveEventByDedupKey(db, 'personal:dinner:newyear:2027-01-01')
      assert.ok(dinner)
      assert.equal(dinner.targetDate, '2027-01-01')
      assert.equal(dinner.triggerAt, localDateTimeToUtcIso('2026-12-31', 20, 0, TZ))
      assert.equal(dinner.expiresAt, localDateTimeToUtcIso('2027-01-01', 18, 0, TZ))
    } finally {
      db.$client.close()
    }
  })

  test('supports yearly recurrence rollover, reschedule, dateless cancel, and stale re-read protection', async () => {
    const db = createTestDb()
    try {
      const client: MemoryChatClient = {
        async chatComplete(req) {
          const text = extractUserMessage(contentText(req.messages[1]!.content))
          if (text.includes('妈妈生日')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'bday:mom',
                  title: '妈妈生日',
                  summary: '每年 1 月 1 日',
                  targetDate: '2027-01-01',
                  recurrence: 'yearly',
                },
              ],
            })
          }
          if (text.includes('改到 1 月 12 日')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'update',
                  eventKey: 'trip:beijing',
                  title: '北京出差',
                  summary: '改期到 1 月 12 日',
                  targetDate: '2027-01-12',
                  recurrence: 'none',
                },
              ],
            })
          }
          if (text.includes('北京出差定在 1 月 10 日')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'trip:beijing',
                  title: '北京出差',
                  summary: '旧安排',
                  targetDate: '2027-01-10',
                  recurrence: 'none',
                },
              ],
            })
          }
          if (text.includes('取消出差')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'cancel',
                  eventKey: 'trip:beijing',
                  reason: '用户已取消北京出差',
                },
              ],
            })
          }
          return JSON.stringify({ actions: [] })
        },
      }

      // Past yearly birthday rolls forward to 2028-01-01.
      const res1 = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-bday',
            rawText: '每年1月1日是妈妈生日',
            text: '每年1月1日是妈妈生日',
            sentAt: '2027-01-02T10:00:00+08:00',
            timezone: TZ,
          },
          {
            sessionId: 's1',
            messageId: 'm-trip-1',
            rawText: '北京出差定在 1 月 10 日',
            text: '北京出差定在 1 月 10 日',
            sentAt: '2027-01-02T10:00:00+08:00',
            timezone: TZ,
          },
          {
            sessionId: 's1',
            messageId: 'm-trip-2',
            rawText: '北京出差改到 1 月 12 日',
            text: '北京出差改到 1 月 12 日',
            sentAt: '2027-01-02T12:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-02T20:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(res1.added, 2)
      assert.equal(res1.updated, 1)
      assert.ok(getProactiveEventByDedupKey(db, 'personal:bday:mom:2028-01-01'))
      assert.equal(getProactiveEventByDedupKey(db, 'personal:trip:beijing:2027-01-10')?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'personal:trip:beijing:2027-01-12')?.status, 'pending')

      // Dateless cancel cancels the active event by eventKey.
      const resCancel = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-trip-cancel',
            rawText: '取消出差，不去了',
            text: '取消出差，不去了',
            sentAt: '2027-01-02T14:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-02T20:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(resCancel.cancelled, 1)
      assert.equal(getProactiveEventByDedupKey(db, 'personal:trip:beijing:2027-01-12')?.status, 'cancelled')

      // Stale re-read from earlier timestamp CANNOT resurrect or overwrite newer reschedule/cancel.
      const resStale = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-trip-stale',
            rawText: '北京出差定在 1 月 10 日',
            text: '北京出差定在 1 月 10 日',
            sentAt: '2027-01-02T09:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-02T20:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(resStale.added, 0)
      assert.equal(resStale.updated, 0)
      assert.equal(resStale.skipped, 1)
      assert.ok(listProactiveEventsByEventKey(db, 'trip:beijing').every((e) => e.status === 'cancelled'))
    } finally {
      db.$client.close()
    }
  })

  test('missing time anchor skips relative dates, and LLM failure preserves candidate for retry', async () => {
    const db = createTestDb()
    try {
      // Missing time anchor: LLM guesses a date for a relative phrase -> code guard skips it.
      const relativeRes = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-no-ts',
            rawText: '明天去体检',
            text: '明天去体检',
            sentAt: null,
            timezone: null,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'checkup',
                  title: '体检',
                  summary: 'guessed',
                  targetDate: '2027-01-05',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date('2027-01-01T12:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(relativeRes.added, 0)
      assert.equal(relativeRes.skipped, 1)
      assert.equal(getProactiveEventByDedupKey(db, 'personal:checkup:2027-01-05'), undefined)

      // LLM error leaves candidate in 'candidate' status for retry.
      persistDreamCandidates(
        db,
        [
          {
            sessionId: 's1',
            messageId: 'm-retry',
            rawText: '2027-01-20 考试',
            text: '2027-01-20 考试',
            sentAt: '2027-01-01T12:00:00+08:00',
            timezone: TZ,
          },
        ],
        '2027-01-01T12:00:00.000Z'
      )
      const failRes = await processDreamCandidates({
        db,
        client: {
          async chatComplete() {
            throw new Error('503 temporary')
          },
        },
        model: 'test',
        now: new Date('2027-01-01T12:05:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(failRes.failed, 1)
      assert.equal(listEventsByStatus(db, ['candidate']).length, 1)

      const okRes = await processDreamCandidates({
        db,
        client: {
          async chatComplete() {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'exam:2027',
                  title: '考试',
                  summary: '2027-01-20 考试',
                  targetDate: '2027-01-20',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date('2027-01-01T12:10:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(okRes.added, 1)
      assert.equal(listEventsByStatus(db, ['candidate']).length, 0)
    } finally {
      db.$client.close()
    }
  })

  test('consolidator extracts user records with env_context timestamps, skips proactive greetings and attachments, and fires hook on NO_CHANGE before advancing meta', async () => {
    const dir = newAgentDir()
    const envUser = formatEnvContextBlock({ sentAt: '2027-01-01T23:58:00+08:00', timezone: TZ }, '明天面试请给我加油')
    const pdfUser = formatAttachmentBlocks(
      [{ docId: 'doc-1', fileName: 'resume.pdf', pageCount: 2, status: 'ok' }],
      envUser
    )
    const jsonl =
      [
        JSON.stringify({ type: 'session', id: 'sess-42' }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2027-01-01T15:58:00.000Z',
          message: { role: 'user', content: pdfUser },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p1',
          timestamp: '2027-01-01T16:00:00.000Z',
          message: {
            role: 'assistant',
            provider: PROACTIVE_MESSAGE_PROVIDER,
            content: [{ type: 'text', text: '明天是你生日，提前祝你快乐！' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 't1',
          timestamp: '2027-01-01T16:01:00.000Z',
          message: { role: 'toolResult', content: '明天体检' },
        }),
      ].join('\n') + '\n'

    const extracted = extractUserRecordsFromJsonl(jsonl, 'fallback')
    assert.equal(extracted.length, 1)
    assert.equal(extracted[0]!.sessionId, 'sess-42')
    assert.equal(extracted[0]!.messageId, 'u1')
    assert.equal(extracted[0]!.sentAt, '2027-01-01T23:58:00+08:00')
    assert.equal(extracted[0]!.timezone, TZ)
    assert.equal(extracted[0]!.text, '明天面试请给我加油')
    assert.doesNotMatch(extracted[0]!.text, /attached_pdf|env_context/)

    writeFileSync(join(dir, 'sess-42.jsonl'), jsonl, 'utf8')
    writeFileSync(join(dir, 'MEMORY.md'), '## 全局事实\n- 既有记忆', 'utf8')

    let seenPrompt = ''
    let callbackRecords: ConsolidatedUserRecord[] = []
    let metaDuringCallback: Record<string, number> = {}
    const res = await runConsolidation({
      agentDir: dir,
      model: 'test',
      client: {
        async chatComplete(req) {
          seenPrompt = req.messages.map((m) => contentText(m.content)).join('\n')
          return CONSOLIDATION_NO_CHANGE
        },
      },
      onConsolidatedTranscript: (records) => {
        callbackRecords = records
        metaDuringCallback = readMemoryMeta(dir).offsets
      },
    })

    assert.equal(res.kind, 'no-change')
    assert.equal(callbackRecords.length, 1)
    assert.equal(callbackRecords[0]!.messageId, 'u1')
    // Callback MUST execute BEFORE memory.meta.json offsets advance!
    assert.deepEqual(metaDuringCallback, {})
    assert.ok(readMemoryMeta(dir).offsets['sess-42.jsonl']! > 0)
    // Proactive assistant message MUST NOT enter MEMORY.md transcript!
    assert.doesNotMatch(seenPrompt, /提前祝你快乐/)
    assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), '## 全局事实\n- 既有记忆')
  })
})
