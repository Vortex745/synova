import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, test, vi } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import { rolloverYearlyEvent } from './calendar-sensor.ts'
import { createProactiveScheduler, MAX_SCHEDULER_DELAY_MS } from './scheduler.ts'
import {
  ensureProactiveTables,
  getProactiveEventById,
  listPendingHistoryWritebacks,
  listProactiveEventsByEventKey,
  upsertProactiveEvent,
} from './store.ts'
import type { ProactiveTarget } from './types.ts'

function makeDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

afterEach(() => {
  vi.useRealTimers()
})

describe('proactive scheduler', () => {
  test('recovers interrupted generating -> pending and delivering -> uncertain on start', async () => {
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    const nowIso = new Date(nowMs).toISOString()

    const g = upsertProactiveEvent(db, {
      dedupKey: 'ev-gen',
      eventKey: 'ek-gen',
      source: 'calendar',
      category: 'generic',
      priority: 50,
      mergeWindowKey: '2027-01-05T12:00',
      title: 'G',
      changeSummary: 'S',
      triggerAt: nowIso,
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      status: 'generating',
      nowIso,
    }).row

    const d = upsertProactiveEvent(db, {
      dedupKey: 'ev-del',
      eventKey: 'ek-del',
      source: 'calendar',
      category: 'generic',
      priority: 50,
      mergeWindowKey: '2027-01-05T12:00',
      title: 'D',
      changeSummary: 'S',
      triggerAt: nowIso,
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      status: 'delivering',
      nowIso,
    }).row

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
      generate: async () => ({ action: 'send', title: 'T', message: 'msg', reason: '' }),
      deliver: async () => ({
        status: 'sent',
        deliveryId: 'x',
        channel: 'desktop',
        targetChatId: 'desktop',
        sessionId: 's',
      }),
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    scheduler.start()
    await scheduler.runTick()
    scheduler.stop()

    assert.equal(getProactiveEventById(db, g.id)?.status, 'pending')
    assert.equal(getProactiveEventById(db, d.id)?.status, 'uncertain')
  })

  test('crossing 22:30 during generation caches draft and defers to next 08:30 without re-generating', async () => {
    const db = makeDb()
    let nowMs = Date.parse('2027-01-05T22:29:00+08:00')
    let genCalls = 0
    const deliveredTexts: string[] = []

    const { row } = upsertProactiveEvent(db, {
      dedupKey: 'ev-quiet-cross',
      eventKey: 'ek-quiet-cross',
      source: 'calendar',
      category: 'generic',
      priority: 80,
      mergeWindowKey: '2027-01-05T22:00',
      allowModelSkip: false,
      title: 'Evening',
      changeSummary: 'Evening note',
      triggerAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(Date.parse('2027-01-06T12:00:00+08:00')).toISOString(),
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
      generate: async () => {
        genCalls += 1
        nowMs = Date.parse('2027-01-05T22:30:30+08:00')
        return { action: 'send', title: 'Evening', message: '早点休息，明天见。', reason: 'test' }
      },
      deliver: async ({ text }) => {
        deliveredTexts.push(text)
        return { status: 'sent', deliveryId: 'd-1', channel: 'desktop', targetChatId: 'desktop', sessionId: 's-1' }
      },
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    await scheduler.runTick()
    assert.equal(genCalls, 1)
    assert.equal(deliveredTexts.length, 0)
    const deferred = getProactiveEventById(db, row.id)!
    assert.equal(deferred.status, 'pending')
    assert.equal(Date.parse(deferred.nextCheckAt), Date.parse('2027-01-06T08:30:00+08:00'))

    nowMs = Date.parse('2027-01-06T08:30:00+08:00')
    await scheduler.runTick()
    assert.equal(genCalls, 1)
    assert.deepEqual(deliveredTexts, ['早点休息，明天见。'])
    assert.equal(getProactiveEventById(db, row.id)?.status, 'sent')
  })

  test('target revoked during generation discards draft and re-evaluates next tick', async () => {
    const db = makeDb()
    let nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    let currentTarget: ProactiveTarget = { channel: 'wechat', chatId: 'wx-1', sessionId: 's-wx' }
    let genCalls = 0
    const delivered: Array<{ channel: string; text: string }> = []

    const { row } = upsertProactiveEvent(db, {
      dedupKey: 'ev-revoke',
      eventKey: 'ek-revoke',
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
      isModelConfigured: () => true,
      scanCalendar: async () => {},
      resolveTarget: () => currentTarget,
      peekDesktopFallbackSessionId: () => null,
      getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
      getMaxChunkChars: () => 500,
      getMemorySnapshotText: () => undefined,
      getRecentDialogue: () => [],
      getResponsePreferences: () => undefined,
      generate: async () => {
        genCalls += 1
        if (genCalls === 1) {
          currentTarget = { channel: 'desktop', chatId: 'desktop', sessionId: null }
          return { action: 'send', title: 'T', message: 'stale-wx-draft', reason: '' }
        }
        return { action: 'send', title: 'T', message: 'fresh-desktop-draft', reason: '' }
      },
      deliver: async ({ target, text }) => {
        delivered.push({ channel: target.channel, text })
        return {
          status: 'sent',
          deliveryId: 'd-1',
          channel: target.channel,
          targetChatId: target.chatId,
          sessionId: 's-d',
        }
      },
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    await scheduler.runTick()
    assert.equal(genCalls, 1)
    assert.equal(delivered.length, 0)
    assert.equal(getProactiveEventById(db, row.id)?.status, 'pending')

    await scheduler.runTick()
    assert.equal(genCalls, 2)
    assert.deepEqual(delivered, [{ channel: 'desktop', text: 'fresh-desktop-draft' }])
  })

  test('IM explicit failure falls back to desktop reusing exact same text with zero extra LLM calls', async () => {
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    let genCalls = 0
    const attempts: Array<{ channel: string; text: string }> = []

    upsertProactiveEvent(db, {
      dedupKey: 'ev-fallback',
      eventKey: 'ek-fallback',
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
      isModelConfigured: () => true,
      scanCalendar: async () => {},
      resolveTarget: () => ({ channel: 'wechat', chatId: 'wx-1', sessionId: 's-wx' }),
      peekDesktopFallbackSessionId: () => null,
      getSessionActivityState: () => ({ exists: false, busy: false, paused: false, hasActiveTasks: false }),
      getMaxChunkChars: () => 500,
      getMemorySnapshotText: () => undefined,
      getRecentDialogue: () => [],
      getResponsePreferences: () => undefined,
      generate: async () => {
        genCalls += 1
        return { action: 'send', title: 'T', message: '同一份问候文案', reason: '' }
      },
      deliver: async ({ target, text }) => {
        attempts.push({ channel: target.channel, text })
        if (target.channel === 'wechat') {
          return { status: 'failed', channel: 'wechat', reason: 'no-context', error: 'missing ctx' }
        }
        return { status: 'sent', deliveryId: 'd-fb', channel: 'desktop', targetChatId: 'desktop', sessionId: 's-desk' }
      },
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    await scheduler.runTick()
    assert.equal(genCalls, 1)
    assert.deepEqual(attempts, [
      { channel: 'wechat', text: '同一份问候文案' },
      { channel: 'desktop', text: '同一份问候文案' },
    ])
  })

  test('IM sent with paused writeback defers writeback and flushes later without resending IM', async () => {
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    let imDeliveries = 0
    let paused = true
    const written: string[] = []
    const livePushed: string[] = []

    upsertProactiveEvent(db, {
      dedupKey: 'ev-wb',
      eventKey: 'ek-wb',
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
      isModelConfigured: () => true,
      scanCalendar: async () => {},
      resolveTarget: () => ({ channel: 'wechat', chatId: 'wx-1', sessionId: 's-wx' }),
      peekDesktopFallbackSessionId: () => null,
      getSessionActivityState: () => ({ exists: true, busy: false, paused: false, hasActiveTasks: false }),
      getMaxChunkChars: () => 500,
      getMemorySnapshotText: () => undefined,
      getRecentDialogue: () => [],
      getResponsePreferences: () => undefined,
      generate: async () => ({ action: 'send', title: 'T', message: 'IM 问候内容', reason: '' }),
      deliver: async () => {
        imDeliveries += 1
        return { status: 'sent', deliveryId: 'del-im-1', channel: 'wechat', targetChatId: 'wx-1', sessionId: 's-wx' }
      },
      appendProactiveMessage: async ({ deliveryId }) => {
        if (paused) return { appended: false, reason: 'paused' }
        written.push(deliveryId)
        return { appended: true }
      },
      pushLiveProactiveMessage: (_sid, did) => livePushed.push(did),
      rolloverYearly: () => {},
    })

    await scheduler.runTick()
    assert.equal(imDeliveries, 1)
    assert.equal(written.length, 0)
    assert.equal(listPendingHistoryWritebacks(db).length, 1)

    paused = false
    await scheduler.runTick()
    assert.equal(imDeliveries, 1)
    assert.deepEqual(written, ['del-im-1'])
    assert.deepEqual(livePushed, ['del-im-1'])
    assert.equal(listPendingHistoryWritebacks(db).length, 0)
  })

  test('yearly event rolls forward on sent and on expired', async () => {
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    const nowIso = new Date(nowMs).toISOString()

    upsertProactiveEvent(db, {
      dedupKey: 'personal:ev-sent:2027-01-05',
      eventKey: 'personal:ev-sent',
      source: 'dream',
      category: 'personal-date',
      priority: 100,
      mergeWindowKey: '2027-01-05T12:00',
      allowModelSkip: false,
      title: 'Annual Sent',
      changeSummary: 'S',
      triggerAt: nowIso,
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      recurrence: 'yearly',
      targetDate: '2027-01-05',
      nowIso,
    })

    upsertProactiveEvent(db, {
      dedupKey: 'personal:ev-exp:2027-01-05',
      eventKey: 'personal:ev-exp',
      source: 'dream',
      category: 'personal-date',
      priority: 100,
      mergeWindowKey: '2027-01-05T12:00',
      allowModelSkip: false,
      title: 'Annual Expired',
      changeSummary: 'S',
      triggerAt: new Date(nowMs - 7200_000).toISOString(),
      expiresAt: new Date(nowMs - 1000).toISOString(),
      recurrence: 'yearly',
      targetDate: '2027-01-05',
      nowIso,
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
      generate: async () => ({ action: 'send', title: 'Annual', message: '祝一切顺利。', reason: '' }),
      deliver: async () => ({
        status: 'sent',
        deliveryId: 'd-y',
        channel: 'desktop',
        targetChatId: 'desktop',
        sessionId: 's-y',
      }),
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: (ev, iso, tz) => {
        rolloverYearlyEvent(db, ev, iso, tz)
      },
    })

    await scheduler.runTick()
    const sentSeries = listProactiveEventsByEventKey(db, 'personal:ev-sent')
    assert.equal(sentSeries.length, 2)
    assert.equal(
      sentSeries.some((e) => e.targetDate === '2028-01-05' && e.status === 'pending'),
      true
    )

    const expSeries = listProactiveEventsByEventKey(db, 'personal:ev-exp')
    assert.equal(expSeries.length, 2)
    assert.equal(
      expSeries.some((e) => e.targetDate === '2028-01-05' && e.status === 'pending'),
      true
    )
  })

  test('uses a single persistent timer capped at <= 60s', async () => {
    vi.useFakeTimers()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const db = makeDb()
    const nowMs = Date.parse('2027-01-05T12:00:00+08:00')
    upsertProactiveEvent(db, {
      dedupKey: 'ev-far',
      eventKey: 'ek-far',
      source: 'calendar',
      category: 'generic',
      priority: 50,
      mergeWindowKey: '2027-01-06T12:00',
      title: 'Far Event',
      changeSummary: 'Far summary',
      triggerAt: new Date(nowMs + 24 * 3600_000).toISOString(),
      expiresAt: new Date(nowMs + 30 * 3600_000).toISOString(),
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
      generate: async () => ({ action: 'send', title: 'T', message: 'msg', reason: '' }),
      deliver: async () => ({
        status: 'sent',
        deliveryId: 'x',
        channel: 'desktop',
        targetChatId: 'desktop',
        sessionId: 's',
      }),
      appendProactiveMessage: async () => ({ appended: true }),
      pushLiveProactiveMessage: () => {},
      rolloverYearly: () => {},
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    const delays = setTimeoutSpy.mock.calls.map((c) => Number(c[1] ?? 0)).filter((d) => d > 0)
    assert.ok(delays.length >= 1)
    assert.ok(delays.every((d) => d <= MAX_SCHEDULER_DELAY_MS))
    scheduler.stop()
    setTimeoutSpy.mockRestore()
  })
})
