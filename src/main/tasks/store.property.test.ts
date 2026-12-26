import assert from 'node:assert/strict'
import { property, array, record, constantFrom, integer, string, option, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { ensureTasksTable, getTask, insertTask, listTasks, recoverInterruptedTasks, updateTask } from './store.ts'
import type { TaskStatus } from './store.ts'

// 不变量：tasks 表是任务终态的唯一账本。
// 1) 终态只由 dispatcher 写入，但恢复器只能改 running/queued，绝不能翻动已终结任务；
// 2) 恢复器幂等（重启两次不会重复发事件）；
// 3) 列表顺序恒为 created 升序，与更新次序无关。

const TERMINAL: TaskStatus[] = ['done', 'failed', 'aborted', 'interrupted']

test('恢复器只触碰 running/queued，终态原样保留，且第二次调用幂等', () => {
  fcAssert(
    property(
      array(constantFrom<TaskStatus>('queued', 'running', 'done', 'failed', 'aborted', 'interrupted'), {
        minLength: 1,
        maxLength: 12,
      }),
      (statuses) => {
        const db = createTestDb()
        ensureTasksTable(db)
        statuses.forEach((status, index) => {
          insertTask(db, {
            id: `t${index}`,
            title: `任务 ${index}`,
            status,
            createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`,
          })
        })
        const events: Array<{ taskId: string; status: string }> = []
        const recovered = recoverInterruptedTasks(db, (event) =>
          events.push({ taskId: event.taskId, status: event.status })
        )

        const expectedRecovered = statuses.filter((status) => status === 'running' || status === 'queued').length
        assert.equal(recovered, expectedRecovered)
        assert.equal(events.length, expectedRecovered)
        assert.ok(events.every((event) => event.status === 'interrupted'))
        statuses.forEach((status, index) => {
          const row = getTask(db, `t${index}`)
          assert.equal(row?.status, TERMINAL.includes(status) ? status : 'interrupted')
        })

        const secondEvents: unknown[] = []
        assert.equal(
          recoverInterruptedTasks(db, (event) => secondEvents.push(event)),
          0,
          '恢复必须幂等'
        )
        assert.equal(secondEvents.length, 0)
      }
    ),
    { numRuns: 60 }
  )
})

test('列表按 created 升序，不在每次更新后重排', () => {
  fcAssert(
    property(
      array(
        record({
          index: integer({ min: 0, max: 5 }),
          status: constantFrom<TaskStatus>('queued', 'running', 'done', 'failed', 'aborted', 'interrupted'),
          report: option(string({ maxLength: 20 }), { nil: undefined }),
        }),
        { minLength: 1, maxLength: 15 }
      ),
      (updates) => {
        const db = createTestDb()
        ensureTasksTable(db)
        for (let i = 0; i < 6; i++) {
          insertTask(db, {
            id: `t${i}`,
            title: `任务 ${i}`,
            status: 'queued',
            createdAt: `2026-01-01T00:00:0${i}Z`,
          })
        }
        const last = new Map<string, TaskStatus>()
        for (const update of updates) {
          updateTask(db, `t${update.index}`, { status: update.status, report: update.report })
          last.set(`t${update.index}`, update.status)
        }
        const rows = listTasks(db)
        assert.deepEqual(
          rows.map((row) => row.id),
          ['t0', 't1', 't2', 't3', 't4', 't5']
        )
        for (const row of rows) {
          if (last.has(row.id)) assert.equal(row.status, last.get(row.id))
        }
      }
    ),
    { numRuns: 60 }
  )
})
