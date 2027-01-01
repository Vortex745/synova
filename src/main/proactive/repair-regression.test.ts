import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, test, vi } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import type { MemoryChatClient } from '../memory/consolidator.ts'
import {
  HOLIDAY_CN_SOURCE_URL,
  localDateTimeToUtcIso,
  rolloverYearlyEvent,
  scanAndSyncCalendarEvents,
} from './calendar-sensor.ts'
import { deliverProactiveMessage, DesktopFallbackTracker } from './delivery.ts'
import { ingestDreamTranscript } from './dream-extractor.ts'
import type { ProactiveGenerationInput } from './generator.ts'
import { createProactiveScheduler, MAX_SCHEDULER_DELAY_MS } from './scheduler.ts'
import {
  ensureProactiveTables,
  getProactiveEventByDedupKey,
  getProactiveEventById,
  listEventsByStatus,
  listProactiveEventsByEventKey,
  recordLastConversationAt,
  upsertProactiveEvent,
} from './store.ts'
import type { HolidayCalendarData, ProactiveEventRow, ProactiveTarget } from './types.ts'

const TZ = 'Asia/Shanghai'
const tempDirs: string[] = []

function sh(dateStr: string, timeStr: string): number {
  return Date.parse(`${dateStr}T${timeStr}+08:00`)
}

function makeDb(filePath = ':memory:'): AppDb {
  const db = createDb(new DatabaseSync(filePath))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-proactive-r-'))
  tempDirs.push(dir)
  return join(dir, 'test.db')
}

function makeSchedulerHarness(
  db: AppDb,
  overrides: Partial<Parameters<typeof createProactiveScheduler>[0]> & {
    getNow: () => number
  }
) {
  const { getNow, ...rest } = overrides
  return createProactiveScheduler({
    db,
    now: getNow,
    timeZone: TZ,
    isModelConfigured: () => true,
    scanCalendar: async () => {},
    resolveTarget: () => ({ channel: 'desktop', chatId: 'desktop', sessionId: null }),
    peekDesktopFallbackSessionId: () => null,
    getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
    getMaxChunkChars: () => 500,
    getMemorySnapshotText: () => undefined,
    getRecentDialogue: () => [],
    getResponsePreferences: () => undefined,
    generate: async ({ input }) => ({
      action: 'send',
      title: input.items[0]?.title ?? 'T',
      message: input.items.map((i) => `${i.title}:${i.tense}`).join(' / '),
      reason: 'ok',
    }),
    deliver: async ({ target, deliveryId }) => ({
      status: 'sent',
      deliveryId,
      channel: target.channel,
      targetChatId: target.chatId,
      sessionId: target.sessionId ?? 's-desk',
    }),
    appendProactiveMessage: async () => ({ appended: true }),
    pushLiveProactiveMessage: () => {},
    rolloverYearly: (ev: ProactiveEventRow, nowIso: string, tz?: string) => {
      rolloverYearlyEvent(db, ev, nowIso, tz)
    },
    ...rest,
  })
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('proactive repair regressions R01-R12', () => {
  test('R01: reschedule 1/6 -> 1/7 -> back to 1/6 reactivates 1/6 and delivers once even after replay', async () => {
    const db = makeDb()
    try {
      const client: MemoryChatClient = {
        async chatComplete(req) {
          const text = JSON.stringify(req.messages)
          if (text.includes('改回 1 月 6 日')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'update',
                  eventKey: 'interview:acme',
                  title: 'Acme 面试',
                  summary: '改回 1 月 6 日',
                  targetDate: '2027-01-06',
                  recurrence: 'none',
                },
              ],
            })
          }
          if (text.includes('改到 1 月 7 日')) {
            return JSON.stringify({
              actions: [
                {
                  op: 'update',
                  eventKey: 'interview:acme',
                  title: 'Acme 面试',
                  summary: '改到 1 月 7 日',
                  targetDate: '2027-01-07',
                  recurrence: 'none',
                },
              ],
            })
          }
          return JSON.stringify({
            actions: [
              {
                op: 'add',
                eventKey: 'interview:acme',
                title: 'Acme 面试',
                summary: '定在 1 月 6 日',
                targetDate: '2027-01-06',
                recurrence: 'none',
              },
            ],
          })
        },
      }

      const now = new Date('2027-01-02T12:00:00+08:00')
      await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm1',
            rawText: '面试定在 1 月 6 日',
            text: '面试定在 1 月 6 日',
            sentAt: '2027-01-02T09:00:00+08:00',
            timezone: TZ,
          },
          {
            sessionId: 's1',
            messageId: 'm2',
            rawText: '面试改到 1 月 7 日',
            text: '面试改到 1 月 7 日',
            sentAt: '2027-01-02T10:00:00+08:00',
            timezone: TZ,
          },
          {
            sessionId: 's1',
            messageId: 'm3',
            rawText: '面试改回 1 月 6 日',
            text: '面试改回 1 月 6 日',
            sentAt: '2027-01-02T11:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now,
        defaultTimeZone: TZ,
      })

      const rows = listProactiveEventsByEventKey(db, 'interview:acme')
      const pending = rows.filter((r) => r.status === 'pending')
      assert.equal(pending.length, 1)
      assert.equal(pending[0]!.targetDate, '2027-01-06')
      assert.equal(getProactiveEventByDedupKey(db, 'personal:interview:acme:2027-01-07')?.status, 'cancelled')

      // Replaying m3 produces no duplicate active row and delivers only once.
      await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm3',
            rawText: '面试改回 1 月 6 日',
            text: '面试改回 1 月 6 日',
            sentAt: '2027-01-02T11:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now,
        defaultTimeZone: TZ,
      })
      assert.equal(listProactiveEventsByEventKey(db, 'interview:acme').filter((r) => r.status === 'pending').length, 1)

      let deliveries = 0
      const scheduler = makeSchedulerHarness(db, {
        getNow: () => sh('2027-01-05', '20:05:00'),
        deliver: async ({ target, deliveryId }) => {
          deliveries += 1
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })
      await scheduler.runTick()
      await scheduler.runTick()
      assert.equal(deliveries, 1)
      assert.equal(getProactiveEventByDedupKey(db, 'personal:interview:acme:2027-01-06')?.status, 'sent')
    } finally {
      db.$client.close()
    }
  })

  test('R02: cancel on 1/3 persists even with no active row and blocks older 1/2 reschedule after restart; 1/4 rebook works', async () => {
    const dbPath = makeTempDbPath()
    const client: MemoryChatClient = {
      async chatComplete(req) {
        const text = JSON.stringify(req.messages)
        if (text.includes('取消面试')) {
          return JSON.stringify({
            actions: [{ op: 'cancel', eventKey: 'interview:beta', reason: 'cancelled' }],
          })
        }
        if (text.includes('重新约在 1 月 9 日')) {
          return JSON.stringify({
            actions: [
              {
                op: 'add',
                eventKey: 'interview:beta',
                title: 'Beta 面试',
                summary: '重新约',
                targetDate: '2027-01-09',
                recurrence: 'none',
              },
            ],
          })
        }
        return JSON.stringify({
          actions: [
            {
              op: 'update',
              eventKey: 'interview:beta',
              title: 'Beta 面试',
              summary: '改期 1 月 8 日',
              targetDate: '2027-01-08',
              recurrence: 'none',
            },
          ],
        })
      },
    }

    const db1 = makeDb(dbPath)
    try {
      await ingestDreamTranscript({
        db: db1,
        records: [
          {
            sessionId: 's1',
            messageId: 'c-jan3',
            rawText: '取消面试',
            text: '取消面试',
            sentAt: '2027-01-03T10:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-03T10:05:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(listEventsByStatus(db1, ['pending']).length, 0)
    } finally {
      db1.$client.close()
    }

    // Reopen DB (simulating restart) and process older 1/2 reschedule message.
    const db2 = makeDb(dbPath)
    try {
      await ingestDreamTranscript({
        db: db2,
        records: [
          {
            sessionId: 's1',
            messageId: 'u-jan2',
            rawText: '面试改到 1 月 8 日',
            text: '面试改到 1 月 8 日',
            sentAt: '2027-01-02T10:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-03T11:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(listProactiveEventsByEventKey(db2, 'interview:beta').filter((r) => r.status === 'pending').length, 0)

      // Explicit rebook on 1/4 succeeds.
      await ingestDreamTranscript({
        db: db2,
        records: [
          {
            sessionId: 's1',
            messageId: 'a-jan4',
            rawText: '重新约在 1 月 9 日面试',
            text: '重新约在 1 月 9 日面试',
            sentAt: '2027-01-04T10:00:00+08:00',
            timezone: TZ,
          },
        ],
        client,
        model: 'test',
        now: new Date('2027-01-04T10:05:00+08:00'),
        defaultTimeZone: TZ,
      })
      const active = listProactiveEventsByEventKey(db2, 'interview:beta').filter((r) => r.status === 'pending')
      assert.equal(active.length, 1)
      assert.equal(active[0]!.targetDate, '2027-01-09')
    } finally {
      db2.$client.close()
    }
  })

  test('R03: cancel or reschedule submitted while generating prevents delivering stale draft', async () => {
    // Variant A: Cancel during generation.
    const db = makeDb()
    try {
      const nowMs = sh('2027-01-05', '20:00:00')
      const ev = upsertProactiveEvent(db, {
        dedupKey: 'personal:interview:gen:2027-01-06',
        eventKey: 'interview:gen',
        sourceSentAt: '2027-01-02T10:00:00+08:00',
        sourceTimezone: TZ,
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-05T20:00',
        title: 'Gen 面试',
        changeSummary: '明天面试',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-06', '18:00:00')).toISOString(),
        targetDate: '2027-01-06',
        nowIso: new Date(nowMs).toISOString(),
      }).row

      let releaseGen!: () => void
      const genEntered = new Promise<void>((resolve) => {
        // placeholder replaced below
        resolve()
      })
      void genEntered
      let signalEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve
      })
      const gate = new Promise<void>((resolve) => {
        releaseGen = resolve
      })
      let delivered = 0

      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        generate: async () => {
          signalEntered()
          await gate
          return { action: 'send', title: 'Gen 面试', message: 'stale interview preview', reason: 'test' }
        },
        deliver: async ({ target, deliveryId }) => {
          delivered += 1
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })

      const tickPromise = scheduler.runTick()
      await entered
      await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'cancel-mid-gen',
            rawText: '取消面试',
            text: '取消面试',
            sentAt: '2027-01-05T20:00:30+08:00',
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({ actions: [{ op: 'cancel', eventKey: 'interview:gen', reason: 'cancelled' }] })
          },
        },
        model: 'test',
        now: new Date(nowMs + 30_000),
        defaultTimeZone: TZ,
      })
      releaseGen()
      await tickPromise

      assert.equal(delivered, 0)
      assert.equal(getProactiveEventById(db, ev.id)?.status, 'cancelled')
    } finally {
      db.$client.close()
    }

    // Variant B: Reschedule during generation.
    const db2 = makeDb()
    try {
      const nowMs = sh('2027-01-05', '20:00:00')
      const ev = upsertProactiveEvent(db2, {
        dedupKey: 'personal:interview:res:2027-01-06',
        eventKey: 'interview:res',
        sourceSentAt: '2027-01-02T10:00:00+08:00',
        sourceTimezone: TZ,
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-05T20:00',
        title: 'Res 面试',
        changeSummary: '明天面试',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-06', '18:00:00')).toISOString(),
        targetDate: '2027-01-06',
        nowIso: new Date(nowMs).toISOString(),
      }).row

      let signalEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve
      })
      let releaseGen!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseGen = resolve
      })
      const deliveredTexts: string[] = []
      const scheduler = makeSchedulerHarness(db2, {
        getNow: () => nowMs,
        generate: async () => {
          signalEntered()
          await gate
          return { action: 'send', title: 'Res 面试', message: 'old 1/6 draft', reason: 'test' }
        },
        deliver: async ({ target, deliveryId, text }) => {
          deliveredTexts.push(text)
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })

      const tickPromise = scheduler.runTick()
      await entered
      await ingestDreamTranscript({
        db: db2,
        records: [
          {
            sessionId: 's1',
            messageId: 'res-mid-gen',
            rawText: '面试改到 1 月 7 日',
            text: '面试改到 1 月 7 日',
            sentAt: '2027-01-05T20:00:30+08:00',
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({
              actions: [
                {
                  op: 'update',
                  eventKey: 'interview:res',
                  title: 'Res 面试',
                  summary: '改到 1 月 7 日',
                  targetDate: '2027-01-07',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date(nowMs + 30_000),
        defaultTimeZone: TZ,
      })
      releaseGen()
      await tickPromise

      assert.deepEqual(deliveredTexts, [])
      assert.equal(getProactiveEventById(db2, ev.id)?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db2, 'personal:interview:res:2027-01-07')?.status, 'pending')
    } finally {
      db2.$client.close()
    }
  })

  test('R04: draft staged at 22:31 crossing midnight with cancelled sibling regenerates at 08:30 with current tense and surviving item only', async () => {
    const dbPath = makeTempDbPath()
    const db1 = makeDb(dbPath)
    let nowMs = sh('2027-01-05', '22:29:00')
    const seenInputs: ProactiveGenerationInput[] = []
    const deliveredTexts: string[] = []

    const evA = upsertProactiveEvent(db1, {
      dedupKey: 'ev-a',
      eventKey: 'ek-a',
      source: 'dream',
      category: 'personal-date',
      priority: 100,
      mergeWindowKey: '2027-01-05T22:15',
      tenseSwitchAt: new Date(sh('2027-01-06', '00:00:00')).toISOString(),
      title: 'A 生日',
      changeSummary: 'A 生日',
      triggerAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(sh('2027-01-06', '18:00:00')).toISOString(),
      targetDate: '2027-01-06',
      nowIso: new Date(nowMs).toISOString(),
    }).row

    const evB = upsertProactiveEvent(db1, {
      dedupKey: 'ev-b',
      eventKey: 'ek-b',
      source: 'dream',
      category: 'personal-date',
      priority: 90,
      mergeWindowKey: '2027-01-05T22:15',
      tenseSwitchAt: new Date(sh('2027-01-06', '00:00:00')).toISOString(),
      title: 'B 聚餐',
      changeSummary: 'B 聚餐',
      triggerAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(sh('2027-01-06', '18:00:00')).toISOString(),
      targetDate: '2027-01-06',
      nowIso: new Date(nowMs).toISOString(),
    }).row

    try {
      const s1 = makeSchedulerHarness(db1, {
        getNow: () => nowMs,
        generate: async ({ input }) => {
          seenInputs.push(input)
          nowMs = sh('2027-01-05', '22:31:00')
          return { action: 'send', title: 'preview', message: '明天是 A 和 B', reason: 'test' }
        },
        deliver: async ({ target, deliveryId, text }) => {
          deliveredTexts.push(text)
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })
      await s1.runTick()
      assert.equal(seenInputs.length, 1)
      assert.equal(deliveredTexts.length, 0)
    } finally {
      db1.$client.close()
    }

    // Overnight cancel B and restart scheduler on same DB at 08:30 next morning.
    const db2 = makeDb(dbPath)
    try {
      await ingestDreamTranscript({
        db: db2,
        records: [
          {
            sessionId: 's1',
            messageId: 'cancel-b',
            rawText: '取消 B 聚餐',
            text: '取消 B 聚餐',
            sentAt: '2027-01-06T01:00:00+08:00',
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({ actions: [{ op: 'cancel', eventKey: 'ek-b', reason: 'cancelled' }] })
          },
        },
        model: 'test',
        now: new Date(sh('2027-01-06', '01:05:00')),
        defaultTimeZone: TZ,
      })

      nowMs = sh('2027-01-06', '08:30:00')
      const s2 = makeSchedulerHarness(db2, {
        getNow: () => nowMs,
        generate: async ({ input }) => {
          seenInputs.push(input)
          return {
            action: 'send',
            title: 'current',
            message: input.items.map((i) => `今天:${i.title}:${i.tense}`).join(','),
            reason: 'test',
          }
        },
        deliver: async ({ target, deliveryId, text }) => {
          deliveredTexts.push(text)
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })
      await s2.runTick()

      assert.equal(seenInputs.length, 2)
      assert.deepEqual(
        seenInputs[1]!.items.map((i) => ({ title: i.title, tense: i.tense })),
        [{ title: 'A 生日', tense: 'current' }]
      )
      assert.deepEqual(deliveredTexts, ['今天:A 生日:current'])
      assert.equal(getProactiveEventById(db2, evA.id)?.status, 'sent')
      assert.equal(getProactiveEventById(db2, evB.id)?.status, 'cancelled')
    } finally {
      db2.$client.close()
    }
  })

  test('R05: new event joining same mergeWindowKey after draft is staged is never falsely marked merged', async () => {
    const db = makeDb()
    try {
      let nowMs = sh('2027-01-05', '12:00:00')
      const bday = upsertProactiveEvent(db, {
        dedupKey: 'bday-1',
        eventKey: 'bday-1',
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-05T12:00',
        title: '生日',
        changeSummary: '生日提醒',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '21:00:00')).toISOString(),
        targetDate: '2027-01-05',
        nowIso: new Date(nowMs).toISOString(),
      }).row

      const deliveredTexts: string[] = []
      const seenItemTitles: string[][] = []
      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        generate: async ({ input }) => {
          seenItemTitles.push(input.items.map((i) => i.title))
          if (seenItemTitles.length === 1) {
            // Delay completion into channel avoidance by recording conversation just before recheck.
            recordLastConversationAt(db, 'desktop', nowMs)
          }
          return {
            action: 'send',
            title: input.items[0]!.title,
            message: input.items.map((i) => i.title).join('+'),
            reason: 'ok',
          }
        },
        deliver: async ({ target, deliveryId, text }) => {
          deliveredTexts.push(text)
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })

      // Tick 1 generates birthday draft and defers due to avoidance.
      await scheduler.runTick()
      assert.deepEqual(seenItemTitles, [['生日']])
      assert.equal(deliveredTexts.length, 0)

      // Interview arrives in the SAME mergeWindowKey while birthday draft is already staged.
      const interview = upsertProactiveEvent(db, {
        dedupKey: 'interview-1',
        eventKey: 'interview-1',
        source: 'dream',
        category: 'personal-date',
        priority: 90,
        mergeWindowKey: '2027-01-05T12:00',
        title: '面试',
        changeSummary: '面试提醒',
        triggerAt: new Date(nowMs + 60_000).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '21:00:00')).toISOString(),
        targetDate: '2027-01-05',
        nowIso: new Date(nowMs + 60_000).toISOString(),
      }).row

      // Avoidance clears.
      nowMs = sh('2027-01-05', '13:05:00')
      await scheduler.runTick()

      // Interview MUST NOT be falsely marked merged with birthday-only draft!
      const interviewAfter = getProactiveEventById(db, interview.id)!
      assert.equal(getProactiveEventById(db, bday.id)?.status, 'sent')
      if (interviewAfter.status === 'merged') {
        assert.ok(
          seenItemTitles.some((titles) => titles.includes('面试')),
          'interview was marked merged without ever entering generation input'
        )
      } else {
        assert.equal(interviewAfter.status, 'sent')
        assert.ok(deliveredTexts.some((t) => t.includes('面试')))
      }
    } finally {
      db.$client.close()
    }
  })

  test('R06: item expiring during generation is excluded without killing surviving sibling (both orders)', async () => {
    for (const swapPriority of [false, true]) {
      const db = makeDb()
      try {
        let nowMs = sh('2027-01-05', '17:59:00')
        const shortItem = upsertProactiveEvent(db, {
          dedupKey: 'short-item',
          eventKey: 'short-item',
          source: 'calendar',
          category: 'generic',
          priority: swapPriority ? 100 : 50,
          mergeWindowKey: '2027-01-05T17:45',
          title: '18点过期项',
          changeSummary: 'short',
          triggerAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
          nowIso: new Date(nowMs).toISOString(),
        }).row
        const longItem = upsertProactiveEvent(db, {
          dedupKey: 'long-item',
          eventKey: 'long-item',
          source: 'calendar',
          category: 'generic',
          priority: swapPriority ? 50 : 100,
          mergeWindowKey: '2027-01-05T17:45',
          title: '21点过期项',
          changeSummary: 'long',
          triggerAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(sh('2027-01-05', '21:00:00')).toISOString(),
          nowIso: new Date(nowMs).toISOString(),
        }).row

        const deliveredTexts: string[] = []
        let genCount = 0
        const scheduler = makeSchedulerHarness(db, {
          getNow: () => nowMs,
          generate: async ({ input }) => {
            genCount += 1
            if (genCount === 1) nowMs = sh('2027-01-05', '18:01:00')
            return {
              action: 'send',
              title: 'group',
              message: input.items.map((i) => i.title).join('|'),
              reason: 'test',
            }
          },
          deliver: async ({ target, deliveryId, text }) => {
            deliveredTexts.push(text)
            return {
              status: 'sent',
              deliveryId,
              channel: target.channel,
              targetChatId: target.chatId,
              sessionId: 's-1',
            }
          },
        })

        await scheduler.runTick()
        await scheduler.runTick()

        assert.equal(getProactiveEventById(db, shortItem.id)?.status, 'expired')
        assert.equal(getProactiveEventById(db, longItem.id)?.status, 'sent')
        assert.equal(deliveredTexts.length, 1)
        assert.doesNotMatch(deliveredTexts[0]!, /18点过期项/)
        assert.match(deliveredTexts[0]!, /21点过期项/)
      } finally {
        db.$client.close()
      }
    }
  })

  test('R07: calendar sync after 25h withdraws weekend greeting when Saturday becomes makeup workday and supports reverse correction', async () => {
    const db = makeDb()
    try {
      let currentCal: HolidayCalendarData = { year: 2027, days: [] }
      let failFetch = false
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (failFetch) throw new Error('offline')
        if (url === HOLIDAY_CN_SOURCE_URL(2027)) {
          return new Response(JSON.stringify(currentCal), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('not found', { status: 404 })
      }

      const t0 = new Date(sh('2027-01-06', '09:00:00'))
      await scanAndSyncCalendarEvents({ db, now: t0, timeZone: TZ, fetchImpl })
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:weekend:2027-01-08')?.status, 'pending')

      // 25h later (Thursday 10:00): Saturday 2027-01-09 becomes makeup workday.
      currentCal = { year: 2027, days: [{ name: '元旦', date: '2027-01-09', isOffDay: false }] }
      const t1 = new Date(t0.getTime() + 25 * 3600_000)
      await scanAndSyncCalendarEvents({ db, now: t1, timeZone: TZ, fetchImpl })

      assert.equal(getProactiveEventByDedupKey(db, 'calendar:weekend:2027-01-08')?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:makeup-workday:2027-01-09')?.status, 'pending')

      // 25h later (Friday 11:00): failed refresh does NOT wipe valid pending makeup event.
      failFetch = true
      const t2 = new Date(t1.getTime() + 25 * 3600_000)
      await scanAndSyncCalendarEvents({ db, now: t2, timeZone: TZ, fetchImpl })
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:makeup-workday:2027-01-09')?.status, 'pending')

      // Reverse correction on Friday 11:00:01 restores weekend and withdraws makeup workday.
      failFetch = false
      currentCal = { year: 2027, days: [] }
      const t3 = new Date(t2.getTime() + 1000)
      await scanAndSyncCalendarEvents({ db, now: t3, timeZone: TZ, fetchImpl })
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:makeup-workday:2027-01-09')?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'calendar:weekend:2027-01-08')?.status, 'pending')
    } finally {
      db.$client.close()
    }
  })

  test('R08: two-event group shares retry budget (3 calls at 20:00/20:15/20:30) and transient 429 waits 15m', async () => {
    // Persistent 429.
    const db = makeDb()
    try {
      let nowMs = sh('2027-01-05', '20:00:00')
      const base = {
        source: 'calendar',
        category: 'generic',
        mergeWindowKey: '2027-01-05T20:00',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }
      upsertProactiveEvent(db, {
        ...base,
        dedupKey: 'g1',
        eventKey: 'g1',
        priority: 90,
        title: 'G1',
        changeSummary: '1',
      })
      upsertProactiveEvent(db, {
        ...base,
        dedupKey: 'g2',
        eventKey: 'g2',
        priority: 80,
        title: 'G2',
        changeSummary: '2',
      })

      const callTimes: number[] = []
      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        generate: async () => {
          callTimes.push(nowMs)
          throw new Error('SiliconFlow 429 /chat/completions: rate limit')
        },
      })

      await scheduler.runTick()
      // 1 second later MUST NOT retry immediately!
      nowMs = sh('2027-01-05', '20:00:01')
      await scheduler.runTick()
      assert.equal(callTimes.length, 1)

      nowMs = sh('2027-01-05', '20:15:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:30:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:45:00')
      await scheduler.runTick()

      assert.deepEqual(callTimes, [
        sh('2027-01-05', '20:00:00'),
        sh('2027-01-05', '20:15:00'),
        sh('2027-01-05', '20:30:00'),
      ])
    } finally {
      db.$client.close()
    }

    // Transient 429 succeeds on 2nd attempt and delivers once for whole group.
    const db2 = makeDb()
    try {
      let nowMs = sh('2027-01-05', '20:00:00')
      const base = {
        source: 'calendar',
        category: 'generic',
        mergeWindowKey: '2027-01-05T20:00',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }
      const r1 = upsertProactiveEvent(db2, {
        ...base,
        dedupKey: 't1',
        eventKey: 't1',
        priority: 90,
        title: 'T1',
        changeSummary: '1',
      }).row
      const r2 = upsertProactiveEvent(db2, {
        ...base,
        dedupKey: 't2',
        eventKey: 't2',
        priority: 80,
        title: 'T2',
        changeSummary: '2',
      }).row

      const callTimes: number[] = []
      let deliveries = 0
      const scheduler = makeSchedulerHarness(db2, {
        getNow: () => nowMs,
        generate: async ({ input }) => {
          callTimes.push(nowMs)
          if (callTimes.length === 1) throw new Error('SiliconFlow 429 /chat/completions: transient')
          return { action: 'send', title: 'ok', message: input.items.map((i) => i.title).join('+'), reason: 'ok' }
        },
        deliver: async ({ target, deliveryId }) => {
          deliveries += 1
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-1' }
        },
      })

      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:00:01')
      await scheduler.runTick()
      assert.equal(callTimes.length, 1)
      nowMs = sh('2027-01-05', '20:15:00')
      await scheduler.runTick()
      assert.equal(callTimes.length, 2)
      assert.equal(deliveries, 1)
      assert.equal(getProactiveEventById(db2, r1.id)?.status, 'sent')
      assert.equal(getProactiveEventById(db2, r2.id)?.status, 'merged')
    } finally {
      db2.$client.close()
    }
  })

  test('R09: explicit QQ refusal keeps desktop fallback target across waits and restarts (1 gen, 1 QQ, 1 desktop)', async () => {
    const dbPath = makeTempDbPath()
    const db1 = makeDb(dbPath)
    let nowMs = sh('2027-01-05', '12:00:00')
    recordLastConversationAt(db1, 'desktop', nowMs - 10 * 60_000)

    const qqTarget: ProactiveTarget = { channel: 'qq', chatId: 'qq-1', sessionId: 's-qq', chatKind: 'c2c' }
    let genCalls = 0
    let qqCalls = 0
    let desktopCalls = 0

    upsertProactiveEvent(db1, {
      dedupKey: 'ev-r09',
      eventKey: 'ek-r09',
      source: 'calendar',
      category: 'generic',
      priority: 80,
      mergeWindowKey: '2027-01-05T12:00',
      title: '提醒',
      changeSummary: '内容',
      triggerAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
      nowIso: new Date(nowMs).toISOString(),
    })

    try {
      const s1 = makeSchedulerHarness(db1, {
        getNow: () => nowMs,
        resolveTarget: () => qqTarget,
        generate: async () => {
          genCalls += 1
          return { action: 'send', title: '提醒', message: '已生成文案', reason: 'ok' }
        },
        deliver: async ({ target, deliveryId }) => {
          if (target.channel === 'qq') {
            qqCalls += 1
            return { status: 'failed', channel: 'qq', reason: 'http-400', error: 'refused' }
          }
          desktopCalls += 1
          return { status: 'sent', deliveryId, channel: 'desktop', targetChatId: 'desktop', sessionId: 's-desk' }
        },
      })
      await s1.runTick()
      nowMs = sh('2027-01-05', '12:15:00')
      await s1.runTick()
      nowMs = sh('2027-01-05', '12:30:00')
      await s1.runTick()
      assert.equal(genCalls, 1)
      assert.equal(qqCalls, 1)
      assert.equal(desktopCalls, 0)
    } finally {
      db1.$client.close()
    }

    // Restart while waiting for desktop 60m avoidance.
    const db2 = makeDb(dbPath)
    try {
      const s2 = makeSchedulerHarness(db2, {
        getNow: () => nowMs,
        resolveTarget: () => qqTarget,
        generate: async () => {
          genCalls += 1
          return { action: 'send', title: '提醒', message: 'should-not-regen', reason: 'ok' }
        },
        deliver: async ({ target, deliveryId }) => {
          if (target.channel === 'qq') {
            qqCalls += 1
            return { status: 'failed', channel: 'qq', reason: 'http-400', error: 'refused' }
          }
          desktopCalls += 1
          return { status: 'sent', deliveryId, channel: 'desktop', targetChatId: 'desktop', sessionId: 's-desk' }
        },
      })
      nowMs = sh('2027-01-05', '12:45:00')
      await s2.runTick()
      assert.equal(desktopCalls, 0)
      nowMs = sh('2027-01-05', '12:50:00')
      await s2.runTick()
      assert.equal(genCalls, 1)
      assert.equal(qqCalls, 1)
      assert.equal(desktopCalls, 1)
    } finally {
      db2.$client.close()
    }
  })

  test('R10: yearly birthday rolls over after 3 failed 429s with consistent dedupKey and recovers Feb 29 in leap years', async () => {
    const db = makeDb()
    try {
      let nowMs = sh('2027-01-05', '20:00:00')
      const bday = upsertProactiveEvent(db, {
        dedupKey: 'personal:bday:sam:2027-01-05',
        eventKey: 'bday:sam',
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-05T20:00',
        title: 'Sam 生日',
        changeSummary: '生日',
        payloadJson: JSON.stringify({ eventKey: 'bday:sam', targetDate: '2027-01-05' }),
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
        recurrence: 'yearly',
        targetDate: '2027-01-05',
        sourceTimezone: TZ,
        nowIso: new Date(nowMs).toISOString(),
      }).row

      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        generate: async () => {
          throw new Error('SiliconFlow 429 /chat/completions: rate limit')
        },
      })

      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:15:00')
      await scheduler.runTick()
      nowMs = sh('2027-01-05', '20:30:00')
      await scheduler.runTick()

      assert.equal(getProactiveEventById(db, bday.id)?.status, 'failed')
      const next = getProactiveEventByDedupKey(db, 'personal:bday:sam:2028-01-05')
      assert.ok(next, 'next year event should exist with consistent personal: prefix')
      assert.equal(next.status, 'pending')
      assert.equal(JSON.parse(next.payloadJson).targetDate, '2028-01-05')

      // Leap year Feb 29 recovers in 2032.
      let leap = upsertProactiveEvent(db, {
        dedupKey: 'personal:bday:leap:2028-02-29',
        eventKey: 'bday:leap',
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2028-02-28T20:00',
        title: '闰日生日',
        changeSummary: '生日',
        triggerAt: localDateTimeToUtcIso('2028-02-28', 20, 0, TZ),
        expiresAt: localDateTimeToUtcIso('2028-02-29', 18, 0, TZ),
        recurrence: 'yearly',
        targetDate: '2028-02-29',
        sourceTimezone: TZ,
        status: 'sent',
        nowIso: '2028-02-29T12:00:00.000Z',
      }).row
      for (const expectedDate of ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']) {
        const res = rolloverYearlyEvent(db, leap, `${expectedDate}T00:00:00.000Z`, TZ)
        assert.ok(res)
        assert.equal(res.row.targetDate, expectedDate)
        leap = res.row
      }
    } finally {
      db.$client.close()
    }
  })

  test('R11: throwing deliver marks group uncertain (never stuck delivering), separates create failure vs append throw, and runs next group', async () => {
    const db = makeDb()
    try {
      const nowMs = sh('2027-01-05', '12:00:00')
      const g1 = upsertProactiveEvent(db, {
        dedupKey: 'r11-g1',
        eventKey: 'r11-g1',
        source: 'calendar',
        category: 'generic',
        priority: 90,
        mergeWindowKey: '2027-01-05T12:00',
        title: 'G1',
        changeSummary: '1',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }).row
      const g2 = upsertProactiveEvent(db, {
        dedupKey: 'r11-g2',
        eventKey: 'r11-g2',
        source: 'calendar',
        category: 'generic',
        priority: 80,
        mergeWindowKey: '2027-01-05T12:15',
        title: 'G2',
        changeSummary: '2',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      }).row

      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        deliver: async ({ eventId, target, deliveryId }) => {
          if (eventId === g1.id) throw new Error('disk write failed')
          return { status: 'sent', deliveryId, channel: target.channel, targetChatId: target.chatId, sessionId: 's-2' }
        },
      })

      await scheduler.runTick()
      assert.equal(getProactiveEventById(db, g1.id)?.status, 'uncertain')
      assert.equal(getProactiveEventById(db, g2.id)?.status, 'sent')

      // Direct contract check: createSession throw => failed; appendProactiveMessage throw => uncertain.
      const tracker = new DesktopFallbackTracker()
      const createFail = await deliverProactiveMessage({
        target: { channel: 'desktop', chatId: 'desktop', sessionId: null },
        deliveryId: 'd-create-fail',
        eventId: 'e1',
        title: 'T',
        text: 'hi',
        createdAt: new Date(nowMs).toISOString(),
        fallbackTitle: 'Synova 问候',
        tracker,
        pushImDetailed: async () => ({ status: 'failed', error: 'unused' }),
        hasSession: () => false,
        createSession: () => {
          throw new Error('EACCES')
        },
        appendProactiveMessage: async () => ({ appended: true }),
        onSessionsChanged: () => {},
        pushLiveProactiveMessage: () => {},
        shouldShowNotification: () => false,
        showNotification: () => {},
        onNotificationClick: () => {},
      })
      assert.equal(createFail.status, 'failed')

      const appendThrow = await deliverProactiveMessage({
        target: { channel: 'desktop', chatId: 'desktop', sessionId: null },
        deliveryId: 'd-append-throw',
        eventId: 'e2',
        title: 'T',
        text: 'hi',
        createdAt: new Date(nowMs).toISOString(),
        fallbackTitle: 'Synova 问候',
        tracker,
        pushImDetailed: async () => ({ status: 'failed', error: 'unused' }),
        hasSession: () => false,
        createSession: () => ({ id: 's-created' }),
        appendProactiveMessage: async () => {
          throw new Error('mid-write error')
        },
        onSessionsChanged: () => {},
        pushLiveProactiveMessage: () => {},
        shouldShowNotification: () => false,
        showNotification: () => {},
        onNotificationClick: () => {},
      })
      assert.equal(appendThrow.status, 'uncertain')
    } finally {
      db.$client.close()
    }
  })

  test('R12: without primary model configured, overdue items do not trigger 1s polling loop', async () => {
    vi.useFakeTimers()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const db = makeDb()
    try {
      let nowMs = sh('2027-01-05', '12:00:00')
      let modelConfigured = false
      let genCalls = 0
      const ev = upsertProactiveEvent(db, {
        dedupKey: 'r12-overdue',
        eventKey: 'r12-overdue',
        source: 'calendar',
        category: 'generic',
        priority: 50,
        mergeWindowKey: '2027-01-05T11:00',
        title: 'Overdue',
        changeSummary: 'S',
        triggerAt: new Date(sh('2027-01-05', '11:00:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '12:05:00')).toISOString(),
        nowIso: new Date(sh('2027-01-05', '11:00:00')).toISOString(),
      }).row

      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        isModelConfigured: () => modelConfigured,
        generate: async () => {
          genCalls += 1
          return { action: 'send', title: 'Overdue', message: 'msg', reason: '' }
        },
      })

      scheduler.start()
      for (let i = 0; i < 10; i++) {
        nowMs += 60_000
        await vi.advanceTimersByTimeAsync(60_000)
      }

      const delays = setTimeoutSpy.mock.calls.map((c) => Number(c[1] ?? 0)).filter((d) => d > 0)
      assert.equal(genCalls, 0)
      assert.equal(delays.filter((d) => d <= 1000).length, 0)
      assert.ok(delays.length <= 12)
      assert.ok(delays.every((d) => d === MAX_SCHEDULER_DELAY_MS))

      // Restoring model config after expiry marks expired without calling model.
      modelConfigured = true
      await scheduler.runTick()
      assert.equal(genCalls, 0)
      assert.equal(getProactiveEventById(db, ev.id)?.status, 'expired')
      scheduler.stop()
    } finally {
      setTimeoutSpy.mockRestore()
      db.$client.close()
    }
  })

  test('edge invariants: same-timestamp tie rules, tx rollback, query plans, legacy upgrade, and origin revocation', async () => {
    const db = makeDb()
    try {
      // Legacy 3-table DB upgrade idempotency: run ensureProactiveTables twice on stripped schema.
      db.$client.exec(`DROP TABLE proactive_decisions`)
      ensureProactiveTables(db)
      ensureProactiveTables(db)

      // EXPLAIN QUERY PLAN for event_key lookups uses index, zero full table scans.
      const eventsPlan = db.$client
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM proactive_events WHERE event_key = ?')
        .all('interview:acme') as Array<{ detail?: string }>
      const decisionsPlan = db.$client
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM proactive_decisions WHERE event_key = ?')
        .all('interview:acme') as Array<{ detail?: string }>
      assert.ok(eventsPlan.every((r) => !String(r.detail ?? '').includes('SCAN ')))
      assert.ok(decisionsPlan.every((r) => !String(r.detail ?? '').includes('SCAN ')))

      // Same-timestamp conflict keeps original arrangement; cancel wins tie.
      const tieTs = '2027-01-02T10:00:00+08:00'
      await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'tie-1',
            rawText: '面试定在 1 月 10 日',
            text: '面试定在 1 月 10 日',
            sentAt: tieTs,
            timezone: TZ,
          },
          {
            sessionId: 's1',
            messageId: 'tie-2',
            rawText: '面试改到 1 月 11 日',
            text: '面试改到 1 月 11 日',
            sentAt: tieTs,
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete(req) {
            const txt = JSON.stringify(req.messages)
            return JSON.stringify({
              actions: [
                {
                  op: txt.includes('11 日') ? 'update' : 'add',
                  eventKey: 'interview:tie',
                  title: 'Tie',
                  summary: 'tie',
                  targetDate: txt.includes('11 日') ? '2027-01-11' : '2027-01-10',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date('2027-01-02T12:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      const tiePending = listProactiveEventsByEventKey(db, 'interview:tie').filter((r) => r.status === 'pending')
      assert.equal(tiePending.length, 1)
      const winnerDedupKey = tiePending[0]!.dedupKey
      await ingestDreamTranscript({
        db,
        records: [
          { sessionId: 's1', messageId: 'tie-3', rawText: '取消面试', text: '取消面试', sentAt: tieTs, timezone: TZ },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({ actions: [{ op: 'cancel', eventKey: 'interview:tie', reason: 'tie cancel' }] })
          },
        },
        model: 'test',
        now: new Date('2027-01-02T12:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(getProactiveEventByDedupKey(db, winnerDedupKey)?.status, 'cancelled')

      // Legacy cancelled row with missing sourceSentAt must not auto-reactivate.
      upsertProactiveEvent(db, {
        dedupKey: 'personal:legacy:2027-02-01',
        eventKey: 'legacy',
        sourceSentAt: null,
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-31T20:00',
        title: 'Legacy',
        changeSummary: 'old cancel',
        triggerAt: '2027-01-31T12:00:00.000Z',
        expiresAt: '2027-02-01T10:00:00.000Z',
        targetDate: '2027-02-01',
        status: 'cancelled',
      })
      const legacyAttempt = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-leg',
            rawText: '2027-02-01 面试',
            text: '2027-02-01 面试',
            sentAt: '2027-01-10T10:00:00+08:00',
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({
              actions: [
                {
                  op: 'add',
                  eventKey: 'legacy',
                  title: 'Legacy',
                  summary: 're-add',
                  targetDate: '2027-02-01',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date('2027-01-10T12:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      assert.equal(legacyAttempt.added, 0)
      assert.equal(getProactiveEventByDedupKey(db, 'personal:legacy:2027-02-01')?.status, 'cancelled')

      // Transaction rollback when replacement fails keeps original row pending and candidate intact.
      upsertProactiveEvent(db, {
        dedupKey: 'personal:rb:2027-01-10',
        eventKey: 'rb',
        sourceSentAt: '2027-01-02T09:00:00+08:00',
        sourceTimezone: TZ,
        source: 'dream',
        category: 'personal-date',
        priority: 100,
        mergeWindowKey: '2027-01-09T20:00',
        title: 'RB',
        changeSummary: 'initial',
        triggerAt: localDateTimeToUtcIso('2027-01-09', 20, 0, TZ),
        expiresAt: localDateTimeToUtcIso('2027-01-10', 18, 0, TZ),
        targetDate: '2027-01-10',
      })
      db.$client.exec(`CREATE TRIGGER fail_rb_insert BEFORE INSERT ON proactive_events
        WHEN NEW.dedup_key = 'personal:rb:2027-01-12'
        BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`)
      const rbRes = await ingestDreamTranscript({
        db,
        records: [
          {
            sessionId: 's1',
            messageId: 'm-rb-fail',
            rawText: '改到 1 月 12 日面试',
            text: '改到 1 月 12 日面试',
            sentAt: '2027-01-02T10:00:00+08:00',
            timezone: TZ,
          },
        ],
        client: {
          async chatComplete() {
            return JSON.stringify({
              actions: [
                {
                  op: 'update',
                  eventKey: 'rb',
                  title: 'RB',
                  summary: 'move',
                  targetDate: '2027-01-12',
                  recurrence: 'none',
                },
              ],
            })
          },
        },
        model: 'test',
        now: new Date('2027-01-02T11:00:00+08:00'),
        defaultTimeZone: TZ,
      })
      db.$client.exec(`DROP TRIGGER fail_rb_insert`)
      assert.ok(rbRes.error)
      assert.equal(getProactiveEventByDedupKey(db, 'personal:rb:2027-01-10')?.status, 'pending')

      // Origin revocation during desktop fallback discards old private IM draft.
      let nowMs = sh('2027-01-05', '12:00:00')
      recordLastConversationAt(db, 'desktop', nowMs - 10 * 60_000)
      let originAuthorized = true
      const seenMessages: string[] = []
      upsertProactiveEvent(db, {
        dedupKey: 'origin-revoke',
        eventKey: 'origin-revoke',
        source: 'calendar',
        category: 'generic',
        priority: 80,
        mergeWindowKey: '2027-01-05T12:00',
        title: 'Private',
        changeSummary: 'S',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      })
      let genCount = 0
      const scheduler = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        resolveTarget: () => ({ channel: 'qq', chatId: 'qq-priv', sessionId: 's-qq', chatKind: 'c2c' }),
        isTargetAuthorized: () => originAuthorized,
        generate: async () => {
          genCount += 1
          return {
            action: 'send',
            title: 'Private',
            message: genCount === 1 ? 'private-draft' : 'fresh-desktop',
            reason: '',
          }
        },
        deliver: async ({ target, deliveryId, text }) => {
          if (target.channel === 'qq')
            return { status: 'failed', channel: 'qq', reason: 'no-context', error: 'refused' }
          seenMessages.push(text)
          return { status: 'sent', deliveryId, channel: 'desktop', targetChatId: 'desktop', sessionId: 's-desk' }
        },
      })
      await scheduler.runTick()
      originAuthorized = false
      nowMs = sh('2027-01-05', '12:55:00')
      await scheduler.runTick()
      await scheduler.runTick()
      assert.equal(genCount, 2)
      assert.deepEqual(seenMessages, ['fresh-desktop'])
    } finally {
      db.$client.close()
    }
  })

  test('edge invariants: replay 100 updates, 10x avoidance draft cache hit, and writeback isolation', async () => {
    const db = makeDb()
    try {
      // 100 reschedules replay cleanly leaving only the final date pending.
      for (let i = 0; i < 100; i++) {
        const day = String(10 + (i % 5)).padStart(2, '0')
        const sentAt = new Date(Date.parse('2027-01-02T00:00:00Z') + i * 1000).toISOString()
        await ingestDreamTranscript({
          db,
          records: [
            {
              sessionId: 's1',
              messageId: `bulk-${i}`,
              rawText: `面试改到 2027-01-${day}`,
              text: `面试改到 2027-01-${day}`,
              sentAt,
              timezone: TZ,
            },
          ],
          client: {
            async chatComplete() {
              return JSON.stringify({
                actions: [
                  {
                    op: i === 0 ? 'add' : 'update',
                    eventKey: 'interview:bulk',
                    title: 'Bulk',
                    summary: `day ${day}`,
                    targetDate: `2027-01-${day}`,
                    recurrence: 'none',
                  },
                ],
              })
            },
          },
          model: 'test',
          now: new Date('2027-01-02T05:00:00Z'),
          defaultTimeZone: TZ,
        })
      }
      const bulkActive = listProactiveEventsByEventKey(db, 'interview:bulk').filter((r) => r.status === 'pending')
      assert.equal(bulkActive.length, 1)
      assert.equal(bulkActive[0]!.targetDate, '2027-01-14')

      // 10 consecutive avoidance rechecks reuse cached draft with 0 extra LLM calls.
      let nowMs = sh('2027-01-05', '12:00:00')
      let genCalls = 0
      upsertProactiveEvent(db, {
        dedupKey: 'avoid-10',
        eventKey: 'avoid-10',
        source: 'calendar',
        category: 'generic',
        priority: 80,
        mergeWindowKey: '2027-01-05T12:00',
        title: 'Avoid',
        changeSummary: 'S',
        triggerAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
        nowIso: new Date(nowMs).toISOString(),
      })
      let blocked = true
      const sched = makeSchedulerHarness(db, {
        getNow: () => nowMs,
        getSessionActivityState: () => ({ exists: true, busy: false, paused: blocked, hasActiveTasks: false }),
        generate: async () => {
          genCalls += 1
          blocked = true
          return { action: 'send', title: 'Avoid', message: 'cached-msg', reason: '' }
        },
        deliver: async ({ target, deliveryId }) => ({
          status: 'sent',
          deliveryId,
          channel: target.channel,
          targetChatId: target.chatId,
          sessionId: 's-1',
        }),
      })
      blocked = false
      await sched.runTick()
      for (let i = 0; i < 10; i++) {
        nowMs += 60_000
        await sched.runTick()
      }
      assert.equal(genCalls, 1)

      // Writeback throw on first pending row must not block second pending row.
      const db2 = makeDb()
      try {
        const ev = upsertProactiveEvent(db2, {
          dedupKey: 'wb-ev',
          eventKey: 'wb-ev',
          source: 'calendar',
          category: 'generic',
          priority: 50,
          mergeWindowKey: '2027-01-05T12:00',
          title: 'WB',
          changeSummary: 'S',
          triggerAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 3600_000).toISOString(),
          status: 'sent',
        }).row
        const { insertProactiveLedger, listPendingHistoryWritebacks } = await import('./store.ts')
        insertProactiveLedger(db2, {
          eventId: ev.id,
          action: 'sent',
          channel: 'wechat',
          sessionId: 's-bad',
          deliveryId: 'dlv-bad',
          messageText: 'bad',
          historyStatus: 'pending',
          createdAt: '2027-01-05T04:00:00.000Z',
        })
        insertProactiveLedger(db2, {
          eventId: ev.id,
          action: 'sent',
          channel: 'wechat',
          sessionId: 's-good',
          deliveryId: 'dlv-good',
          messageText: 'good',
          historyStatus: 'pending',
          createdAt: '2027-01-05T04:01:00.000Z',
        })
        const writtenIds: string[] = []
        const wbSched = makeSchedulerHarness(db2, {
          getNow: () => nowMs,
          isModelConfigured: () => false,
          appendProactiveMessage: async ({ deliveryId }) => {
            if (deliveryId === 'dlv-bad') throw new Error('boom')
            writtenIds.push(deliveryId)
            return { appended: true }
          },
        })
        await wbSched.runTick()
        assert.deepEqual(writtenIds, ['dlv-good'])
        assert.deepEqual(
          listPendingHistoryWritebacks(db2).map((r) => r.deliveryId),
          ['dlv-bad']
        )
      } finally {
        db2.$client.close()
      }
    } finally {
      db.$client.close()
    }
  })
})
