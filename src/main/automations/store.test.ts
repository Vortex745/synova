import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { createDb } from '../db/client.ts'
import {
  archiveAutomationRun,
  buildAutomationsState,
  countActiveAutomationRules,
  countUnreadAutomationRuns,
  deleteAutomationRule,
  ensureAutomationsTables,
  finishAutomationRun,
  getAutomationRule,
  getAutomationRun,
  insertAutomationRun,
  listAutomationRules,
  listAutomationRuns,
  listHiddenAutomationSessionIds,
  markAllAutomationRunsRead,
  markAutomationRunRead,
  promoteAutomationSession,
  pruneOldArchivedRuns,
  recordRuleRunOutcome,
  recoverInterruptedAutomationRuns,
  saveAutomationRule,
  setAutomationRunSessionId,
  toggleAutomationRule,
} from './store.ts'

function makeDb() {
  const db = createDb(new DatabaseSync(':memory:'))
  ensureAutomationsTables(db)
  return db
}

describe('automations store', () => {
  it('supports rule CRUD, validation, normalization, toggle, and cascade delete', () => {
    const db = makeDb()
    try {
      const t0 = new Date(2026, 0, 10, 8, 0, 0).getTime()

      assert.throws(() =>
        saveAutomationRule(
          db,
          { name: '  ', prompt: 'hi', sessionIds: ['s1'], schedule: { kind: 'daily', hour: 9, minute: 0 } },
          t0
        )
      )
      assert.throws(() =>
        saveAutomationRule(
          db,
          { name: 'no-sess', prompt: 'hi', sessionIds: [], schedule: { kind: 'daily', hour: 9, minute: 0 } },
          t0
        )
      )
      assert.throws(() =>
        saveAutomationRule(
          db,
          { name: 'bad', prompt: 'hi', sessionIds: ['s1'], schedule: { kind: 'interval', everyMinutes: 1 } },
          t0
        )
      )
      assert.throws(() =>
        saveAutomationRule(
          db,
          {
            id: 'missing-id',
            name: 'bad',
            prompt: 'hi',
            sessionIds: ['s1'],
            schedule: { kind: 'daily', hour: 9, minute: 0 },
          },
          t0
        )
      )

      const created = saveAutomationRule(
        db,
        {
          name: '  早报  ',
          prompt: '  汇总新闻  ',
          skillIds: [' s1 ', 's1', '', 's2'],
          sessionIds: [' sess-a ', 'sess-a', '', 'sess-b'],
          schedule: { kind: 'daily', hour: 9, minute: 30 },
          pushTargets: [
            { channel: 'wechat', chatId: 'wx-1', label: '微信' },
            { channel: 'wechat', chatId: 'wx-1', label: '重复' },
            { channel: 'qq', chatId: 'q-g', chatKind: 'group', label: 'QQ 群' },
          ],
        },
        t0
      )

      assert.equal(created.name, '早报')
      assert.equal(created.prompt, '汇总新闻')
      assert.deepEqual(created.skillIds, ['s1', 's2'])
      assert.deepEqual(created.sessionIds, ['sess-a', 'sess-b'])
      assert.equal(created.enabled, true)
      assert.equal(created.pushTargets.length, 2)
      assert.equal(created.nextRunAt, new Date(2026, 0, 10, 9, 30, 0).toISOString())
      assert.equal(created.consecutiveFailures, 0)
      assert.equal(countActiveAutomationRules(db), 1)

      recordRuleRunOutcome(db, created.id, {
        status: 'failed',
        lastRunAt: new Date(t0 + 1000).toISOString(),
        nowMs: t0 + 1000,
      })

      const t1 = t0 + 5_000
      const updated = saveAutomationRule(
        db,
        {
          id: created.id,
          name: '早报 v2',
          prompt: '汇总技术新闻',
          sessionIds: ['sess-c'],
          schedule: { kind: 'interval', everyMinutes: 30 },
        },
        t1
      )
      assert.equal(updated.createdAt, created.createdAt)
      assert.deepEqual(updated.sessionIds, ['sess-c'])
      assert.equal(updated.consecutiveFailures, 1)
      assert.equal(updated.nextRunAt, new Date(t1 + 30 * 60_000).toISOString())

      const disabled = toggleAutomationRule(db, created.id, false, t1 + 1000)
      assert.equal(disabled.enabled, false)
      assert.equal(disabled.nextRunAt, null)
      assert.equal(countActiveAutomationRules(db), 0)

      const reenabled = toggleAutomationRule(db, created.id, true, t1 + 2000)
      assert.equal(reenabled.enabled, true)
      assert.equal(reenabled.nextRunAt, new Date(t1 + 2000 + 30 * 60_000).toISOString())

      assert.throws(() => toggleAutomationRule(db, 'missing', true))

      const run = insertAutomationRun(db, {
        automationId: created.id,
        automationName: reenabled.name,
        trigger: 'manual',
        startedAt: new Date(t1 + 3000).toISOString(),
      })
      assert.ok(getAutomationRun(db, run.id))
      assert.equal(deleteAutomationRule(db, created.id), true)
      assert.equal(deleteAutomationRule(db, created.id), false)
      assert.equal(getAutomationRule(db, created.id), undefined)
      assert.equal(getAutomationRun(db, run.id), undefined)
      assert.deepEqual(listAutomationRules(db), [])
    } finally {
      db.$client.close()
    }
  })

  it('tracks run states, unread/archive counts, hidden session promotion, crash recovery, and pruning', () => {
    const db = makeDb()
    try {
      const base = new Date(2026, 0, 10, 10, 0, 0).getTime()
      const rule = saveAutomationRule(
        db,
        { name: '巡检', prompt: 'check', sessionIds: ['sess-1'], schedule: { kind: 'interval', everyMinutes: 15 } },
        base
      )

      const r1 = insertAutomationRun(db, {
        automationId: rule.id,
        automationName: rule.name,
        trigger: 'scheduled',
        startedAt: new Date(base).toISOString(),
      })
      setAutomationRunSessionId(db, r1.id, 'sess-1')
      finishAutomationRun(db, r1.id, {
        status: 'done',
        summary: 'ok',
        error: null,
        imDelivery: [],
        finishedAt: new Date(base + 1000).toISOString(),
      })

      const r2 = insertAutomationRun(db, {
        automationId: rule.id,
        automationName: rule.name,
        trigger: 'manual',
        startedAt: new Date(base + 2000).toISOString(),
      })
      setAutomationRunSessionId(db, r2.id, 'sess-2')
      // r2 remains running

      const r3 = insertAutomationRun(db, {
        automationId: rule.id,
        automationName: rule.name,
        trigger: 'scheduled',
        startedAt: new Date(base + 3000).toISOString(),
      })
      finishAutomationRun(db, r3.id, {
        status: 'failed',
        summary: '',
        error: 'boom',
        imDelivery: [],
        finishedAt: new Date(base + 4000).toISOString(),
      })

      assert.equal(countUnreadAutomationRuns(db), 2)
      assert.deepEqual([...listHiddenAutomationSessionIds(db)].sort(), ['sess-1', 'sess-2'])

      const promoted = promoteAutomationSession(db, r1.id, base + 5000)
      assert.ok(promoted?.promotedAt)
      assert.deepEqual([...listHiddenAutomationSessionIds(db)], ['sess-2'])

      const read1 = markAutomationRunRead(db, r1.id, base + 6000)
      assert.equal(read1?.readAt, new Date(base + 6000).toISOString())
      const read1Again = markAutomationRunRead(db, r1.id, base + 9000)
      assert.equal(read1Again?.readAt, read1?.readAt)
      assert.equal(countUnreadAutomationRuns(db), 1)

      archiveAutomationRun(db, r3.id, true, base + 7000)
      assert.equal(countUnreadAutomationRuns(db), 0)
      archiveAutomationRun(db, r3.id, false, base + 8000)
      assert.equal(countUnreadAutomationRuns(db), 1)

      // 重启恢复只影响 running 行且幂等
      assert.equal(recoverInterruptedAutomationRuns(db, base + 10_000), 1)
      assert.equal(recoverInterruptedAutomationRuns(db, base + 11_000), 0)
      const recovered = getAutomationRun(db, r2.id)!
      assert.equal(recovered.status, 'failed')
      assert.equal(recovered.error, '应用重启，上次运行已中断')
      assert.equal(countUnreadAutomationRuns(db), 2)

      assert.equal(markAllAutomationRunsRead(db, base + 12_000), 2)
      assert.equal(countUnreadAutomationRuns(db), 0)

      const state = buildAutomationsState(db, [{ channel: 'wechat', chatId: 'u1', label: '微信 · u1' }])
      assert.equal(state.rules.length, 1)
      assert.equal(state.runs.length, 3)
      assert.equal(state.runs[0]!.id, r3.id)
      assert.equal(state.activeRuleCount, 1)
      assert.equal(state.pushTargets.length, 1)

      // pruneOldArchivedRuns 只裁剪已归档旧记录，保留未归档记录
      for (let i = 0; i < 4; i++) {
        const extra = insertAutomationRun(db, {
          automationId: rule.id,
          automationName: rule.name,
          trigger: 'scheduled',
          startedAt: new Date(base + 20_000 + i * 1000).toISOString(),
        })
        finishAutomationRun(db, extra.id, {
          status: 'done',
          summary: `arch-${i}`,
          error: null,
          imDelivery: [],
          finishedAt: new Date(base + 20_500 + i * 1000).toISOString(),
        })
        archiveAutomationRun(db, extra.id, true, base + 30_000 + i * 1000)
      }
      assert.equal(pruneOldArchivedRuns(db, 2), 2)
      const remaining = listAutomationRuns(db)
      assert.equal(remaining.filter((r) => r.archivedAt !== null).length, 2)
      assert.equal(remaining.filter((r) => r.archivedAt === null).length, 3)
    } finally {
      db.$client.close()
    }
  })

  it('migrates legacy automations table lacking session_ids_json column', () => {
    const db = createDb(new DatabaseSync(':memory:'))
    try {
      db.$client.exec(`CREATE TABLE automations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        skill_ids TEXT NOT NULL DEFAULT '[]',
        cwd TEXT,
        schedule_json TEXT NOT NULL,
        push_targets_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at TEXT,
        last_run_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`)
      ensureAutomationsTables(db)
      const saved = saveAutomationRule(db, {
        name: '迁移后规则',
        prompt: 'hello',
        sessionIds: ['sess-migrated'],
        schedule: { kind: 'daily', hour: 9, minute: 0 },
      })
      assert.deepEqual(saved.sessionIds, ['sess-migrated'])
    } finally {
      db.$client.close()
    }
  })
})
