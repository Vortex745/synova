import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it, vi } from 'vitest'
import type { AutomationRuleView, AutomationRunTrigger } from '../../shared/protocol.ts'
import { createDb } from '../db/client.ts'
import type { AutomationRunner } from './runner.ts'
import { createAutomationScheduler, MAX_TIMEOUT_MS, MISFIRE_GRACE_MS } from './scheduler.ts'
import {
  ensureAutomationsTables,
  getAutomationRule,
  saveAutomationRule,
  toggleAutomationRule,
  updateAutomationNextRunAt,
} from './store.ts'

afterEach(() => {
  vi.useRealTimers()
})

function makeDb() {
  const db = createDb(new DatabaseSync(':memory:'))
  ensureAutomationsTables(db)
  return db
}

function makeFakeRunner() {
  const calls: Array<{ ruleId: string; trigger: AutomationRunTrigger; seenNextRunAt: string | null }> = []
  const active = new Set<string>()
  const runner: AutomationRunner = {
    async run(rule: AutomationRuleView, trigger: AutomationRunTrigger) {
      calls.push({ ruleId: rule.id, trigger, seenNextRunAt: rule.nextRunAt })
      active.add(rule.id)
      await Promise.resolve()
      active.delete(rule.id)
      return null
    },
    isRunning: (ruleId) => active.has(ruleId),
    getActiveCount: () => active.size,
  }
  return { runner, calls, active }
}

describe('automation scheduler', () => {
  it('schedules no idle timer when no enabled rules exist and clears timer when last rule is disabled', () => {
    vi.useFakeTimers()
    const base = new Date(2026, 0, 10, 9, 0, 0).getTime()
    vi.setSystemTime(base)

    const db = makeDb()
    const { runner } = makeFakeRunner()
    const scheduler = createAutomationScheduler({ db, runner, now: () => Date.now() })

    try {
      scheduler.start()
      assert.equal(scheduler.getNextScheduledAt(), null)
      assert.equal(vi.getTimerCount(), 0)

      const rule = saveAutomationRule(
        db,
        { name: 'r1', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 10 } },
        base
      )
      scheduler.reschedule()
      assert.equal(scheduler.getNextScheduledAt(), base + 10 * 60_000)
      assert.equal(vi.getTimerCount(), 1)

      toggleAutomationRule(db, rule.id, false, base + 1000)
      scheduler.reschedule()
      assert.equal(scheduler.getNextScheduledAt(), null)
      assert.equal(vi.getTimerCount(), 0)
    } finally {
      scheduler.stop()
      db.$client.close()
    }
  })

  it('caps single timer at MAX_TIMEOUT_MS, advances nextRunAt before triggering, and fires once when due', async () => {
    vi.useFakeTimers()
    const base = new Date(2026, 0, 10, 9, 0, 0).getTime()
    vi.setSystemTime(base)

    const db = makeDb()
    const { runner, calls } = makeFakeRunner()
    const scheduler = createAutomationScheduler({ db, runner, now: () => Date.now() })

    try {
      const rule = saveAutomationRule(
        db,
        { name: 'long-wait', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 5 } },
        base
      )
      scheduler.start()
      assert.equal(scheduler.getNextScheduledAt(), base + 5 * 60_000)

      // 推进 1 个 MAX_TIMEOUT_MS (60s) 仍未到期，不应触发
      await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS)
      assert.equal(calls.length, 0)

      // 推进至 5 分钟整点，应触发一次并立即前推 nextRunAt
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.ruleId, rule.id)
      assert.equal(calls[0]!.trigger, 'scheduled')
      const expectedNext = new Date(base + 10 * 60_000).toISOString()
      assert.equal(calls[0]!.seenNextRunAt, expectedNext)
      assert.equal(getAutomationRule(db, rule.id)?.nextRunAt, expectedNext)
    } finally {
      scheduler.stop()
      db.$client.close()
    }
  })

  it('repairs null nextRunAt, triggers within misfire grace, skips stale backlog, and ignores calls after stop', async () => {
    vi.useFakeTimers()
    const base = new Date(2026, 0, 10, 12, 0, 0).getTime()
    vi.setSystemTime(base)

    const db = makeDb()
    const { runner, calls } = makeFakeRunner()
    const scheduler = createAutomationScheduler({ db, runner, now: () => Date.now() })

    try {
      const repaired = saveAutomationRule(
        db,
        { name: 'repair', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 10 } },
        base
      )
      updateAutomationNextRunAt(db, repaired.id, null, base)

      const withinGrace = saveAutomationRule(
        db,
        { name: 'grace', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 15 } },
        base
      )
      updateAutomationNextRunAt(db, withinGrace.id, new Date(base - 60_000).toISOString(), base)

      const stale = saveAutomationRule(
        db,
        { name: 'stale', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 15 } },
        base
      )
      updateAutomationNextRunAt(db, stale.id, new Date(base - MISFIRE_GRACE_MS - 1_000).toISOString(), base)

      scheduler.start()
      await Promise.resolve()

      assert.equal(getAutomationRule(db, repaired.id)?.nextRunAt, new Date(base + 10 * 60_000).toISOString())
      assert.equal(getAutomationRule(db, stale.id)?.nextRunAt, new Date(base + 15 * 60_000).toISOString())
      assert.deepEqual(
        calls.map((c) => c.ruleId),
        [withinGrace.id]
      )

      // onSystemResume 再次唤醒时不会重复触发
      scheduler.onSystemResume()
      await Promise.resolve()
      assert.equal(calls.length, 1)

      scheduler.stop()
      assert.equal(vi.getTimerCount(), 0)
      updateAutomationNextRunAt(db, withinGrace.id, new Date(base - 1_000).toISOString(), base)
      scheduler.onSystemResume()
      await Promise.resolve()
      assert.equal(calls.length, 1)
    } finally {
      scheduler.stop()
      db.$client.close()
    }
  })

  it('respects maxConcurrent across due rules', async () => {
    vi.useFakeTimers()
    const base = new Date(2026, 0, 10, 15, 0, 0).getTime()
    vi.setSystemTime(base)

    const db = makeDb()
    const started: string[] = []
    const runner: AutomationRunner = {
      async run(rule) {
        started.push(rule.id)
        return null
      },
      isRunning: (id) => started.includes(id),
      getActiveCount: () => started.length,
    }
    const scheduler = createAutomationScheduler({ db, runner, maxConcurrent: 1, now: () => Date.now() })

    try {
      const r1 = saveAutomationRule(
        db,
        { name: '1', prompt: 'p', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 5 } },
        base
      )
      const r2 = saveAutomationRule(
        db,
        { name: '2', prompt: 'p', sessionIds: ['s2'], schedule: { kind: 'interval', everyMinutes: 5 } },
        base
      )
      updateAutomationNextRunAt(db, r1.id, new Date(base - 1000).toISOString(), base)
      updateAutomationNextRunAt(db, r2.id, new Date(base - 1000).toISOString(), base)

      scheduler.start()
      assert.deepEqual(started, [r1.id])
      assert.equal(getAutomationRule(db, r2.id)?.nextRunAt, new Date(base + 5 * 60_000).toISOString())
    } finally {
      scheduler.stop()
      db.$client.close()
    }
  })
})
