import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  CHANNEL_AVOIDANCE_MS,
  computeEventTense,
  computeRetryDecision,
  evaluateDeliveryGate,
  groupMergeableEvents,
  isRetryableGenerationError,
  isWithinActiveHours,
  RECHECK_INTERVAL_MS,
  SESSION_IDLE_MS,
} from './policy.ts'
import type { ProactiveEventRow, SessionActivityState } from './types.ts'

const TZ = 'Asia/Shanghai'

function sh(dateStr: string, timeStr: string): number {
  return Date.parse(`${dateStr}T${timeStr}+08:00`)
}

function idleSession(lastEndedAtMs: number | null = null): SessionActivityState {
  return {
    exists: lastEndedAtMs !== null,
    busy: false,
    paused: false,
    hasActiveTasks: false,
    lastEndedAtMs,
  }
}

function makeEvent(overrides: Partial<ProactiveEventRow> = {}): ProactiveEventRow {
  return {
    id: overrides.id ?? 'ev-1',
    dedupKey: overrides.dedupKey ?? 'k-1',
    eventKey: overrides.eventKey ?? 'ek-1',
    sourceMessageId: null,
    sourceSentAt: null,
    sourceTimezone: TZ,
    source: 'calendar',
    category: 'generic',
    priority: 50,
    mergeWindowKey: '2027-01-05T09:00',
    tenseSwitchAt: '2027-01-05T00:00:00+08:00',
    allowModelSkip: true,
    title: 'Event 1',
    changeSummary: 'Summary',
    payloadJson: '{}',
    triggerAt: '2027-01-05T01:00:00.000Z',
    expiresAt: '2027-01-05T14:00:00.000Z',
    recurrence: 'none',
    targetDate: '2027-01-05',
    status: 'pending',
    retryCount: 0,
    nextRetryAt: null,
    nextCheckAt: '2027-01-05T01:00:00.000Z',
    mergedIntoId: null,
    groupId: null,
    deliveryId: null,
    fallbackChannel: null,
    decisionRevision: null,
    createdAt: '2027-01-05T00:00:00.000Z',
    updatedAt: '2027-01-05T00:00:00.000Z',
    ...overrides,
  }
}

describe('proactive policy', () => {
  test('quiet hours boundary checks 08:29 vs 08:30 vs 22:29 vs 22:30', () => {
    const r0829 = isWithinActiveHours(sh('2027-01-05', '08:29:00'), TZ)
    assert.equal(r0829.allowed, false)
    assert.equal(Date.parse(r0829.nextAllowedAt), sh('2027-01-05', '08:30:00'))

    assert.equal(isWithinActiveHours(sh('2027-01-05', '08:30:00'), TZ).allowed, true)
    assert.equal(isWithinActiveHours(sh('2027-01-05', '22:29:00'), TZ).allowed, true)

    const r2230 = isWithinActiveHours(sh('2027-01-05', '22:30:00'), TZ)
    assert.equal(r2230.allowed, false)
    assert.equal(Date.parse(r2230.nextAllowedAt), sh('2027-01-06', '08:30:00'))
  })

  test('blocks running, active tasks, and pause overrides idle timer', () => {
    const nowMs = sh('2027-01-05', '12:00:00')
    const expiresAt = new Date(sh('2027-01-05', '20:00:00')).toISOString()

    const busy = evaluateDeliveryGate({
      nowMs,
      timeZone: TZ,
      expiresAt,
      sessionState: { ...idleSession(nowMs - 2 * 3600_000), busy: true },
      lastConversationAtMs: null,
    })
    assert.equal(busy.allow, false)
    if (!busy.allow) {
      assert.equal(busy.reason, 'session-busy')
      assert.equal(Date.parse(busy.nextCheckAt), nowMs + RECHECK_INTERVAL_MS)
    }

    const withTask = evaluateDeliveryGate({
      nowMs,
      timeZone: TZ,
      expiresAt,
      sessionState: { ...idleSession(nowMs - 2 * 3600_000), hasActiveTasks: true },
      lastConversationAtMs: null,
    })
    assert.equal(withTask.allow, false)
    if (!withTask.allow) assert.equal(withTask.reason, 'session-busy')

    // Pause takes priority even when session ended long ago.
    const paused = evaluateDeliveryGate({
      nowMs,
      timeZone: TZ,
      expiresAt,
      sessionState: { ...idleSession(nowMs - 10 * 3600_000), paused: true },
      lastConversationAtMs: null,
    })
    assert.equal(paused.allow, false)
    if (!paused.allow) assert.equal(paused.reason, 'session-paused')
  })

  test('enforces 29m vs 30m session idle and 59m vs 60m channel avoidance', () => {
    const nowMs = sh('2027-01-05', '14:00:00')
    const expiresAt = new Date(sh('2027-01-05', '22:00:00')).toISOString()

    const s29 = evaluateDeliveryGate({
      nowMs,
      timeZone: TZ,
      expiresAt,
      sessionState: idleSession(nowMs - 29 * 60_000),
      lastConversationAtMs: null,
    })
    assert.equal(s29.allow, false)
    if (!s29.allow) {
      assert.equal(s29.reason, 'session-idle')
      assert.equal(Date.parse(s29.nextCheckAt), nowMs + 60_000)
    }

    assert.equal(
      evaluateDeliveryGate({
        nowMs,
        timeZone: TZ,
        expiresAt,
        sessionState: idleSession(nowMs - SESSION_IDLE_MS),
        lastConversationAtMs: null,
      }).allow,
      true
    )

    const c59 = evaluateDeliveryGate({
      nowMs,
      timeZone: TZ,
      expiresAt,
      sessionState: idleSession(null),
      lastConversationAtMs: nowMs - 59 * 60_000,
    })
    assert.equal(c59.allow, false)
    if (!c59.allow) {
      assert.equal(c59.reason, 'channel-avoidance')
      assert.equal(Date.parse(c59.nextCheckAt), nowMs + 60_000)
    }

    // Brand-new session (lastEndedAtMs === null) skips 30m session idle but passes once 60m channel avoidance clears.
    assert.equal(
      evaluateDeliveryGate({
        nowMs,
        timeZone: TZ,
        expiresAt,
        sessionState: idleSession(null),
        lastConversationAtMs: nowMs - CHANNEL_AVOIDANCE_MS,
      }).allow,
      true
    )
  })

  test('combined 19:00 talk + 19:50 task end allows earliest at 20:20', () => {
    const talkAt = sh('2027-01-05', '19:00:00')
    const taskEndedAt = sh('2027-01-05', '19:50:00')
    const expiresAt = new Date(sh('2027-01-05', '22:00:00')).toISOString()

    // At 20:00 channel avoidance cleared, session still needs 20 more min (capped at 15m recheck -> 20:15).
    const at2000 = evaluateDeliveryGate({
      nowMs: sh('2027-01-05', '20:00:00'),
      timeZone: TZ,
      expiresAt,
      sessionState: idleSession(taskEndedAt),
      lastConversationAtMs: talkAt,
    })
    assert.equal(at2000.allow, false)
    if (!at2000.allow) {
      assert.equal(at2000.reason, 'session-idle')
      assert.equal(Date.parse(at2000.nextCheckAt), sh('2027-01-05', '20:15:00'))
    }

    // At 20:19 still blocked with exact 20:20 wake.
    const at2019 = evaluateDeliveryGate({
      nowMs: sh('2027-01-05', '20:19:00'),
      timeZone: TZ,
      expiresAt,
      sessionState: idleSession(taskEndedAt),
      lastConversationAtMs: talkAt,
    })
    assert.equal(at2019.allow, false)
    if (!at2019.allow) assert.equal(Date.parse(at2019.nextCheckAt), sh('2027-01-05', '20:20:00'))

    assert.equal(
      evaluateDeliveryGate({
        nowMs: sh('2027-01-05', '20:20:00'),
        timeZone: TZ,
        expiresAt,
        sessionState: idleSession(taskEndedAt),
        lastConversationAtMs: talkAt,
      }).allow,
      true
    )
  })

  test('unlimited daily deliveries: 09:00 and 20:00 both allowed without daily cap', () => {
    assert.equal(
      evaluateDeliveryGate({
        nowMs: sh('2027-01-05', '09:00:00'),
        timeZone: TZ,
        expiresAt: new Date(sh('2027-01-05', '18:00:00')).toISOString(),
        sessionState: idleSession(null),
        lastConversationAtMs: null,
      }).allow,
      true
    )
    assert.equal(
      evaluateDeliveryGate({
        nowMs: sh('2027-01-05', '20:00:00'),
        timeZone: TZ,
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
        sessionState: idleSession(null),
        lastConversationAtMs: null,
      }).allow,
      true
    )
  })

  test('groups events strictly within 15m mergeWindowKey, skips expired, applies all-or-nothing allowModelSkip', () => {
    const nowMs = sh('2027-01-05', '20:05:00')
    const events: ProactiveEventRow[] = [
      makeEvent({
        id: 'morning',
        mergeWindowKey: '2027-01-05T09:00',
        priority: 40,
        allowModelSkip: true,
        triggerAt: new Date(sh('2027-01-05', '09:00:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
      }),
      makeEvent({
        id: 'evening-low',
        mergeWindowKey: '2027-01-05T20:00',
        priority: 50,
        allowModelSkip: true,
        triggerAt: new Date(sh('2027-01-05', '20:00:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
      }),
      makeEvent({
        id: 'evening-high',
        mergeWindowKey: '2027-01-05T20:00',
        priority: 90,
        allowModelSkip: false,
        triggerAt: new Date(sh('2027-01-05', '20:01:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '22:00:00')).toISOString(),
      }),
      makeEvent({
        id: 'expired-item',
        mergeWindowKey: '2027-01-05T20:00',
        priority: 100,
        allowModelSkip: false,
        triggerAt: new Date(sh('2027-01-05', '20:00:00')).toISOString(),
        expiresAt: new Date(sh('2027-01-05', '20:04:00')).toISOString(),
      }),
    ]

    const groups = groupMergeableEvents(events, nowMs)
    assert.equal(groups.length, 2)
    assert.equal(groups[0]!.mergeWindowKey, '2027-01-05T20:00')
    assert.equal(groups[0]!.primary.id, 'evening-high')
    assert.deepEqual(
      groups[0]!.siblings.map((s) => s.id),
      ['evening-low']
    )
    assert.equal(groups[0]!.allowModelSkip, false)
    assert.equal(groups[1]!.mergeWindowKey, '2027-01-05T09:00')
    assert.equal(groups[1]!.allowModelSkip, true)
  })

  test('computes tense, retry decisions (max 3 attempts), and retryable error classification', () => {
    const switchIso = new Date(sh('2027-01-06', '00:00:00')).toISOString()
    assert.equal(computeEventTense({ tenseSwitchAt: switchIso }, sh('2027-01-05', '20:00:00')), 'preview')
    assert.equal(computeEventTense({ tenseSwitchAt: switchIso }, sh('2027-01-06', '00:00:00')), 'current')

    const nowMs = sh('2027-01-05', '10:00:00')
    const later = new Date(sh('2027-01-05', '18:00:00')).toISOString()
    assert.deepEqual(computeRetryDecision({ retryCount: 0, nowMs, expiresAt: later }), {
      retry: true,
      nextRetryCount: 1,
      nextCheckAt: new Date(nowMs + RECHECK_INTERVAL_MS).toISOString(),
    })
    assert.deepEqual(computeRetryDecision({ retryCount: 1, nowMs, expiresAt: later }), {
      retry: true,
      nextRetryCount: 2,
      nextCheckAt: new Date(nowMs + RECHECK_INTERVAL_MS).toISOString(),
    })
    assert.deepEqual(computeRetryDecision({ retryCount: 2, nowMs, expiresAt: later }), {
      retry: false,
      terminalStatus: 'failed',
    })
    assert.deepEqual(
      computeRetryDecision({
        retryCount: 0,
        nowMs,
        expiresAt: new Date(nowMs + 10 * 60_000).toISOString(),
      }),
      { retry: false, terminalStatus: 'expired' }
    )

    assert.equal(isRetryableGenerationError(new Error('SiliconFlow 429 /chat/completions: rate limit')), true)
    assert.equal(isRetryableGenerationError(new Error('SiliconFlow 503 /chat/completions: overloaded')), true)
    assert.equal(isRetryableGenerationError(new Error('fetch failed')), true)
    assert.equal(isRetryableGenerationError(new Error('SiliconFlow 400 /chat/completions: bad request')), false)
    assert.equal(isRetryableGenerationError(new Error('SiliconFlow 401 /chat/completions: unauthorized')), false)
  })
})
