import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import {
  cancelEventsByKey,
  deleteSessionLastEndedAt,
  ensureProactiveTables,
  getCalendarCache,
  getEarliestWakeAt,
  getLastConversationAt,
  getLedgerByDeliveryId,
  getProactiveEventByDedupKey,
  getProactiveEventById,
  getSessionLastEndedAt,
  hasSourceMessageEvent,
  insertProactiveLedger,
  listActionableEvents,
  listEventsByStatus,
  listPendingHistoryWritebacks,
  listProactiveEventsByEventKey,
  listRecentSentSummaries,
  recordLastConversationAt,
  recordSessionLastEndedAt,
  recoverInterruptedProactiveState,
  rescheduleEventByKey,
  updateLedgerHistoryStatus,
  updateProactiveEvent,
  upsertCalendarCache,
  upsertProactiveEvent,
} from './store.ts'
import { PROACTIVE_TERMINAL_STATUSES, type UpsertProactiveEventInput } from './types.ts'

function createProactiveTestDb(): AppDb {
  const db = createDb(new DatabaseSync(':memory:'))
  db.$client.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  ensureProactiveTables(db)
  return db
}

function makeEventInput(overrides: Partial<UpsertProactiveEventInput> = {}): UpsertProactiveEventInput {
  return {
    dedupKey: 'bday:alice:2027-01-05',
    eventKey: 'bday:alice',
    sourceMessageId: 'msg-1',
    sourceSentAt: '2027-01-01T08:00:00.000Z',
    sourceTimezone: 'Asia/Shanghai',
    source: 'memory',
    category: 'personal',
    priority: 100,
    mergeWindowKey: 'desktop:2027-01-04T20:00',
    tenseSwitchAt: '2027-01-05T00:00:00.000Z',
    allowModelSkip: false,
    title: 'Alice 生日',
    changeSummary: '新增生日提醒',
    payloadJson: JSON.stringify({ who: 'Alice' }),
    triggerAt: '2027-01-04T12:00:00.000Z',
    expiresAt: '2027-01-05T14:30:00.000Z',
    recurrence: 'yearly',
    targetDate: '2027-01-05',
    status: 'pending',
    nowIso: '2027-01-01T08:00:00.000Z',
    ...overrides,
  }
}

describe('proactive store', () => {
  test('ensureProactiveTables is idempotent and calendar cache upserts cleanly', () => {
    const db = createProactiveTestDb()
    try {
      ensureProactiveTables(db)
      assert.equal(getCalendarCache(db, 2027), undefined)

      upsertCalendarCache(db, {
        year: 2027,
        payloadJson: JSON.stringify({ year: 2027, days: [] }),
        sourceUrl: 'https://example.com/2027.json',
        fetchedAt: '2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-02T00:00:00.000Z',
      })
      upsertCalendarCache(db, {
        year: 2027,
        payloadJson: JSON.stringify({ year: 2027, days: [{ name: '元旦', date: '2027-01-01', isOffDay: true }] }),
        sourceUrl: 'https://example.com/2027-v2.json',
        fetchedAt: '2027-01-01T01:00:00.000Z',
        expiresAt: '2027-01-02T01:00:00.000Z',
      })

      const cached = getCalendarCache(db, 2027)
      assert.ok(cached)
      assert.equal(cached.sourceUrl, 'https://example.com/2027-v2.json')
      assert.match(cached.payloadJson, /元旦/)
    } finally {
      db.$client.close()
    }
  })

  test('dedup upsert never resurrects terminal or in-flight events and preserves retryCount', () => {
    const db = createProactiveTestDb()
    try {
      for (const status of [...PROACTIVE_TERMINAL_STATUSES, 'generating', 'delivering'] as const) {
        const key = `event:${status}`
        const first = upsertProactiveEvent(db, makeEventInput({ dedupKey: key, eventKey: key, status }))
        assert.equal(first.inserted, true)
        const retry = upsertProactiveEvent(
          db,
          makeEventInput({
            dedupKey: key,
            eventKey: key,
            status: 'pending',
            title: 'should not overwrite',
            sourceSentAt: '2027-01-01T12:00:00.000Z',
          })
        )
        assert.equal(retry.inserted, false)
        assert.equal(retry.updated, false)
        assert.equal(retry.row.status, status)
        assert.equal(retry.row.title, 'Alice 生日')
      }

      const retrying = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'event:retry',
          eventKey: 'event:retry',
          status: 'retry_wait',
          retryCount: 2,
          nextRetryAt: '2027-01-04T12:10:00.000Z',
          nextCheckAt: '2027-01-04T12:10:00.000Z',
        })
      )
      const updated = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'event:retry',
          eventKey: 'event:retry',
          status: 'pending',
          retryCount: 0,
          nextCheckAt: '2027-01-04T12:00:00.000Z',
          title: 'Alice 生日（更新）',
          sourceSentAt: '2027-01-01T09:00:00.000Z',
        })
      )
      assert.equal(updated.updated, true)
      assert.equal(updated.row.id, retrying.row.id)
      assert.equal(updated.row.status, 'retry_wait')
      assert.equal(updated.row.retryCount, 2)
      assert.equal(updated.row.nextCheckAt, '2027-01-04T12:10:00.000Z')
      assert.equal(updated.row.title, 'Alice 生日（更新）')

      const stale = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'event:retry',
          eventKey: 'event:retry',
          title: 'stale update',
          sourceSentAt: '2027-01-01T07:00:00.000Z',
        })
      )
      assert.equal(stale.updated, false)
      assert.equal(stale.row.title, 'Alice 生日（更新）')

      assert.equal(hasSourceMessageEvent(db, 'msg-1'), true)
      assert.equal(hasSourceMessageEvent(db, 'msg-1', 'event:retry'), true)
      assert.equal(hasSourceMessageEvent(db, 'msg-1', 'event:missing'), false)
    } finally {
      db.$client.close()
    }
  })

  test('rescheduleEventByKey and cancelEventsByKey guard against stale sourceSentAt and keep sent events intact', () => {
    const db = createProactiveTestDb()
    try {
      const original = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'trip:2027-01-10',
          eventKey: 'trip',
          sourceSentAt: '2027-01-01T10:00:00.000Z',
          status: 'pending',
        })
      )

      const staleReschedule = rescheduleEventByKey(db, {
        eventKey: 'trip',
        sourceSentAt: '2027-01-01T09:00:00.000Z',
        nextEvent: makeEventInput({
          dedupKey: 'trip:2027-01-11',
          eventKey: 'trip',
          sourceSentAt: '2027-01-01T09:00:00.000Z',
        }),
      })
      assert.equal(staleReschedule.applied, false)
      assert.equal(staleReschedule.reason, 'stale')
      assert.equal(getProactiveEventById(db, original.row.id)?.status, 'pending')

      const validReschedule = rescheduleEventByKey(db, {
        eventKey: 'trip',
        sourceSentAt: '2027-01-01T11:00:00.000Z',
        nextEvent: makeEventInput({
          dedupKey: 'trip:2027-01-12',
          eventKey: 'trip',
          sourceSentAt: '2027-01-01T11:00:00.000Z',
          targetDate: '2027-01-12',
        }),
      })
      assert.equal(validReschedule.applied, true)
      assert.deepEqual(validReschedule.cancelledIds, [original.row.id])
      assert.equal(getProactiveEventById(db, original.row.id)?.status, 'cancelled')
      assert.equal(validReschedule.event?.dedupKey, 'trip:2027-01-12')

      // Mark the rescheduled event as sent, then reschedule again to a newer date with a later sourceSentAt.
      updateProactiveEvent(db, validReschedule.event!.id, { status: 'sent' })
      const afterSentReschedule = rescheduleEventByKey(db, {
        eventKey: 'trip',
        sourceSentAt: '2027-01-01T12:00:00.000Z',
        nextEvent: makeEventInput({
          dedupKey: 'trip:2027-01-15',
          eventKey: 'trip',
          sourceSentAt: '2027-01-01T12:00:00.000Z',
          targetDate: '2027-01-15',
        }),
      })
      assert.equal(afterSentReschedule.applied, true)
      assert.deepEqual(afterSentReschedule.cancelledIds, [])
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-12')?.status, 'sent')
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-15')?.status, 'pending')

      const staleCancel = cancelEventsByKey(db, {
        eventKey: 'trip',
        sourceSentAt: '2027-01-01T11:30:00.000Z',
        reason: 'old cancel',
      })
      assert.equal(staleCancel.stale, true)
      assert.equal(staleCancel.cancelledCount, 0)
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-15')?.status, 'pending')

      const validCancel = cancelEventsByKey(db, {
        eventKey: 'trip',
        sourceSentAt: '2027-01-01T13:00:00.000Z',
        reason: 'user cancelled',
      })
      assert.equal(validCancel.stale, false)
      assert.equal(validCancel.cancelledCount, 1)
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-15')?.status, 'cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-15')?.changeSummary, 'user cancelled')
      assert.equal(getProactiveEventByDedupKey(db, 'trip:2027-01-12')?.status, 'sent')
      assert.equal(listProactiveEventsByEventKey(db, 'trip').length, 3)
    } finally {
      db.$client.close()
    }
  })

  test('actionable queries, earliest wake time, and crash recovery behave as expected', () => {
    const db = createProactiveTestDb()
    try {
      const low = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'k-low',
          eventKey: 'k-low',
          priority: 10,
          triggerAt: '2027-01-01T10:00:00.000Z',
          nextCheckAt: '2027-01-01T10:00:00.000Z',
        })
      )
      const high = upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'k-high',
          eventKey: 'k-high',
          priority: 90,
          triggerAt: '2027-01-01T10:05:00.000Z',
          nextCheckAt: '2027-01-01T10:05:00.000Z',
        })
      )
      upsertProactiveEvent(
        db,
        makeEventInput({
          dedupKey: 'k-future',
          eventKey: 'k-future',
          priority: 50,
          triggerAt: '2027-01-01T12:00:00.000Z',
          nextCheckAt: '2027-01-01T12:00:00.000Z',
        })
      )
      const gen = upsertProactiveEvent(
        db,
        makeEventInput({ dedupKey: 'k-gen', eventKey: 'k-gen', status: 'generating', retryCount: 1 })
      )
      const del = upsertProactiveEvent(
        db,
        makeEventInput({ dedupKey: 'k-del', eventKey: 'k-del', status: 'delivering' })
      )

      assert.equal(getEarliestWakeAt(db), '2027-01-01T10:00:00.000Z')
      const actionable = listActionableEvents(db, '2027-01-01T10:30:00.000Z')
      assert.deepEqual(
        actionable.map((e) => e.id),
        [high.row.id, low.row.id]
      )
      assert.equal(listEventsByStatus(db, []).length, 0)

      const recovery = recoverInterruptedProactiveState(db, '2027-01-01T11:00:00.000Z')
      assert.deepEqual(recovery, { recoveredGenerating: 1, markedUncertain: 1 })
      const recoveredGen = getProactiveEventById(db, gen.row.id)!
      assert.equal(recoveredGen.status, 'pending')
      assert.equal(recoveredGen.retryCount, 1)
      assert.equal(recoveredGen.nextCheckAt, '2027-01-01T11:00:00.000Z')
      assert.equal(getProactiveEventById(db, del.row.id)?.status, 'uncertain')
    } finally {
      db.$client.close()
    }
  })

  test('ledger tracks deliveryId, pending writebacks, and recent sent summaries', () => {
    const db = createProactiveTestDb()
    try {
      const ev = upsertProactiveEvent(db, makeEventInput({ dedupKey: 'ev-1', eventKey: 'ev-1' })).row
      const sentPending = insertProactiveLedger(db, {
        eventId: ev.id,
        mergedEventIds: ['ev-2'],
        action: 'sent',
        channel: 'wechat',
        targetChatId: 'chat-1',
        messageText: '明天是 Alice 的生日',
        deliveryId: 'dlv-1',
        historyStatus: 'pending',
        createdAt: '2027-01-04T12:00:00.000Z',
      })
      insertProactiveLedger(db, {
        eventId: ev.id,
        action: 'skipped',
        channel: 'desktop',
        reason: 'quiet_hours',
        createdAt: '2027-01-04T12:01:00.000Z',
      })
      insertProactiveLedger(db, {
        eventId: ev.id,
        action: 'sent',
        channel: 'desktop',
        sessionId: 'sess-1',
        messageText: '冬至快乐',
        deliveryId: 'dlv-2',
        historyStatus: 'written',
        createdAt: '2027-01-04T13:00:00.000Z',
      })

      assert.equal(getLedgerByDeliveryId(db, 'dlv-1')?.id, sentPending.id)
      assert.deepEqual(
        listPendingHistoryWritebacks(db).map((row) => row.id),
        [sentPending.id]
      )
      assert.deepEqual(
        listRecentSentSummaries(db, '2027-01-04T00:00:00.000Z', 10).map((row) => row.deliveryId),
        ['dlv-2', 'dlv-1']
      )
      assert.equal(listRecentSentSummaries(db, '2027-01-04T12:30:00.000Z', 10).length, 1)

      const written = updateLedgerHistoryStatus(db, sentPending.id, 'written', 'sess-9')
      assert.equal(written?.historyStatus, 'written')
      assert.equal(written?.sessionId, 'sess-9')
      assert.equal(listPendingHistoryWritebacks(db).length, 0)
    } finally {
      db.$client.close()
    }
  })

  test('persistent timing helpers advance monotonically and prune ended session map', () => {
    const db = createProactiveTestDb()
    try {
      assert.equal(getLastConversationAt(db, 'desktop'), null)
      recordLastConversationAt(db, 'desktop', 2000)
      recordLastConversationAt(db, 'desktop', 1000)
      assert.equal(getLastConversationAt(db, 'desktop'), 2000)
      recordLastConversationAt(db, 'wechat', 5000)
      assert.equal(getLastConversationAt(db, 'wechat'), 5000)
      assert.equal(getLastConversationAt(db, 'desktop'), 2000)

      assert.equal(getSessionLastEndedAt(db, 's-1'), null)
      recordSessionLastEndedAt(db, 's-1', 3000)
      recordSessionLastEndedAt(db, 's-1', 2500)
      assert.equal(getSessionLastEndedAt(db, 's-1'), 3000)
      deleteSessionLastEndedAt(db, 's-1')
      assert.equal(getSessionLastEndedAt(db, 's-1'), null)

      for (let i = 0; i < 210; i++) {
        recordSessionLastEndedAt(db, `s-${i}`, 1000 + i)
      }
      assert.equal(getSessionLastEndedAt(db, 's-0'), null)
      assert.equal(getSessionLastEndedAt(db, 's-209'), 1209)
    } finally {
      db.$client.close()
    }
  })
})
