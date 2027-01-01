import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { createDb } from '../db/client.ts'
import { createAutomationRunner } from './runner.ts'
import {
  ensureAutomationsTables,
  getAutomationRule,
  listAutomationRuns,
  listHiddenAutomationSessionIds,
  saveAutomationRule,
} from './store.ts'

function makeDb() {
  const db = createDb(new DatabaseSync(':memory:'))
  ensureAutomationsTables(db)
  return db
}

describe('automation runner', () => {
  it('runs across multiple bound sessions, expands skills, caps summary/push body, isolates IM failure, and preserves nextRunAt', async () => {
    const db = makeDb()
    const clock = new Date(2026, 0, 10, 9, 0, 0).getTime()
    const sentMessages: Array<{ targetChatId: string; text: string }> = []
    const receivedTurns: Array<{ prompt: string; sessionId: string }> = []
    let stateChanges = 0
    let finishedRunningFlag = true

    try {
      const rule = saveAutomationRule(
        db,
        {
          name: '日报',
          prompt: '生成今日日报',
          skillIds: ['skill-a'],
          sessionIds: ['sess-1', 'sess-2'],
          schedule: { kind: 'daily', hour: 10, minute: 0 },
          pushTargets: [
            { channel: 'wechat', chatId: 'wx-ok', label: '微信好' },
            { channel: 'qq', chatId: 'qq-fail', chatKind: 'c2c', label: 'QQ 失败' },
            { channel: 'qq', chatId: 'qq-throw', chatKind: 'group', label: 'QQ 抛错' },
          ],
        },
        clock
      )
      const originalNextRunAt = rule.nextRunAt
      const longOutput = 'A'.repeat(9000)

      const runner = createAutomationRunner({
        db,
        now: () => clock,
        hasSession: () => true,
        expandSkills: (prompt, ids) => `[skills:${ids.join(',')}] ${prompt}`,
        runTurn: async ({ prompt, sessionId }) => {
          receivedTurns.push({ prompt, sessionId })
          return { sessionId, messageId: `m-${sessionId}`, text: `  ${longOutput}  `, stopReason: 'stop' }
        },
        pushImText: async (target, text) => {
          sentMessages.push({ targetChatId: target.chatId, text })
          if (target.chatId === 'qq-fail') return { ok: false, error: 'quota exceeded' }
          if (target.chatId === 'qq-throw') throw new Error('socket closed')
          return { ok: true }
        },
        onStateChanged: () => {
          stateChanges += 1
        },
        onRunFinished: () => {
          finishedRunningFlag = runner.isRunning(rule.id)
        },
      })

      const run = await runner.run(rule, 'manual')
      assert.ok(run)
      assert.deepEqual(receivedTurns, [
        { prompt: '[skills:skill-a] 生成今日日报', sessionId: 'sess-1' },
        { prompt: '[skills:skill-a] 生成今日日报', sessionId: 'sess-2' },
      ])
      const allRuns = listAutomationRuns(db)
      assert.equal(allRuns.length, 2)
      assert.deepEqual(
        allRuns.map((r) => r.sessionId).sort((a, b) => (a ?? '').localeCompare(b ?? '')),
        ['sess-1', 'sess-2']
      )
      assert.equal(listHiddenAutomationSessionIds(db).size, 0)
      assert.equal(run.status, 'done')
      assert.equal(run.error, null)
      assert.equal(run.summary.length, 600)
      assert.equal(finishedRunningFlag, false)
      assert.equal(runner.getActiveCount(), 0)
      assert.ok(stateChanges >= 4)

      assert.equal(sentMessages.length, 6)
      assert.equal(sentMessages[0]!.text, `【自动化】日报\n${'A'.repeat(8000)}`)
      assert.deepEqual(
        run.imDelivery.map((d) => ({ chatId: d.chatId, status: d.status, error: d.error })),
        [
          { chatId: 'wx-ok', status: 'sent', error: undefined },
          { chatId: 'qq-fail', status: 'failed', error: 'quota exceeded' },
          { chatId: 'qq-throw', status: 'failed', error: 'socket closed' },
        ]
      )

      const updatedRule = getAutomationRule(db, rule.id)!
      assert.equal(updatedRule.consecutiveFailures, 0)
      assert.equal(updatedRule.nextRunAt, originalNextRunAt)
      assert.equal(updatedRule.lastRunAt, new Date(clock).toISOString())
    } finally {
      db.$client.close()
    }
  })

  it('fails closed when target session is deleted, handles stop reasons, and resets consecutiveFailures on recovery', async () => {
    const db = makeDb()
    const existing = new Set(['sess-ok'])
    let turnCalls = 0
    let mode: 'error-empty' | 'aborted' | 'throw' | 'ok' = 'error-empty'

    try {
      const deletedRule = saveAutomationRule(db, {
        name: '已删会话',
        prompt: 'p',
        sessionIds: ['sess-deleted'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })
      const mixedRule = saveAutomationRule(db, {
        name: '混合会话',
        prompt: 'p',
        sessionIds: ['sess-ok', 'sess-deleted'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })
      const execRule = saveAutomationRule(db, {
        name: '状态测试',
        prompt: 'p',
        sessionIds: ['sess-ok'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })

      const runner = createAutomationRunner({
        db,
        hasSession: (sid) => existing.has(sid),
        runTurn: async ({ sessionId }) => {
          turnCalls += 1
          if (mode === 'error-empty') return { sessionId, messageId: 'm', text: '   ', stopReason: 'error' }
          if (mode === 'aborted') return { sessionId, messageId: 'm', text: 'partial', stopReason: 'aborted' }
          if (mode === 'throw') throw new Error('boom')
          return { sessionId, messageId: 'm', text: 'recovered', stopReason: 'stop' }
        },
      })

      const deletedRun = await runner.run(deletedRule, 'scheduled')
      assert.equal(deletedRun?.status, 'failed')
      assert.ok(deletedRun?.error?.includes('目标会话已删除'))
      assert.equal(turnCalls, 0)
      assert.equal(getAutomationRule(db, deletedRule.id)?.consecutiveFailures, 1)

      mode = 'ok'
      await runner.run(mixedRule, 'scheduled')
      assert.equal(turnCalls, 1)
      const mixedRuns = listAutomationRuns(db).filter((r) => r.automationId === mixedRule.id)
      assert.equal(mixedRuns.length, 2)
      assert.equal(mixedRuns.find((r) => r.sessionId === 'sess-ok')?.status, 'done')
      assert.equal(mixedRuns.find((r) => r.sessionId === 'sess-deleted')?.status, 'failed')
      assert.equal(getAutomationRule(db, mixedRule.id)?.consecutiveFailures, 1)

      mode = 'error-empty'
      const r1 = await runner.run(execRule, 'manual')
      assert.equal(r1?.status, 'failed')
      assert.equal(r1?.error, '模型执行失败')
      assert.equal(getAutomationRule(db, execRule.id)?.consecutiveFailures, 1)

      mode = 'aborted'
      const r2 = await runner.run(execRule, 'manual')
      assert.equal(r2?.status, 'failed')
      assert.equal(r2?.error, '运行已中止')
      assert.equal(getAutomationRule(db, execRule.id)?.consecutiveFailures, 2)

      mode = 'throw'
      const r3 = await runner.run(execRule, 'manual')
      assert.equal(r3?.status, 'failed')
      assert.equal(r3?.error, 'boom')
      assert.equal(getAutomationRule(db, execRule.id)?.consecutiveFailures, 3)

      mode = 'ok'
      const r4 = await runner.run(execRule, 'manual')
      assert.equal(r4?.status, 'done')
      assert.equal(getAutomationRule(db, execRule.id)?.consecutiveFailures, 0)
    } finally {
      db.$client.close()
    }
  })

  it('enforces per-rule concurrency of 1 and global maxConcurrent limit', async () => {
    const db = makeDb()
    const resolvers: Array<() => void> = []

    try {
      const ruleA = saveAutomationRule(db, {
        name: 'A',
        prompt: 'a',
        sessionIds: ['s-a'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })
      const ruleB = saveAutomationRule(db, {
        name: 'B',
        prompt: 'b',
        sessionIds: ['s-b'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })
      const ruleC = saveAutomationRule(db, {
        name: 'C',
        prompt: 'c',
        sessionIds: ['s-c'],
        schedule: { kind: 'interval', everyMinutes: 10 },
      })

      const runner = createAutomationRunner({
        db,
        hasSession: () => true,
        maxConcurrent: 2,
        runTurn: ({ sessionId }) =>
          new Promise((resolve) => {
            resolvers.push(() => resolve({ sessionId, messageId: 'm', text: 'ok', stopReason: 'stop' }))
          }),
      })

      const pA = runner.run(ruleA, 'scheduled')
      assert.equal(await runner.run(ruleA, 'manual'), null)
      assert.equal(runner.isRunning(ruleA.id), true)
      assert.equal(runner.getActiveCount(), 1)

      const pB = runner.run(ruleB, 'scheduled')
      assert.equal(runner.getActiveCount(), 2)
      assert.equal(await runner.run(ruleC, 'scheduled'), null)

      for (const done of resolvers) done()
      assert.equal((await pA)?.status, 'done')
      assert.equal((await pB)?.status, 'done')
      assert.equal(runner.getActiveCount(), 0)
    } finally {
      db.$client.close()
    }
  })
})
