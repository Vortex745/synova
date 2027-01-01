import assert from 'node:assert/strict'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import { test } from 'vitest'
import type { ChatTaskEvent } from '../../shared/protocol.ts'
import { ensureTasksTable, getTask, insertTask, recoverInterruptedTasks, updateTask } from './store.ts'

function makeDb(): AppDb {
  const db = createTestDb()
  ensureTasksTable(db)
  return db
}

function seed(db: AppDb, id: string, title: string, status: string, sessionId?: string): void {
  insertTask(db, {
    id,
    title,
    status: status as never,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(sessionId ? { sessionId } : {}),
  })
}

test('running and queued tasks become interrupted with reason-specific reports; terminal states untouched', () => {
  const db = makeDb()
  seed(db, 'a', '运行中', 'running', 'sess-1')
  seed(db, 'b', '已完成', 'done')
  seed(db, 'c', '已失败', 'failed')
  seed(db, 'd', '排队中', 'queued', 'sess-1')
  seed(db, 'e', '已中止', 'aborted')

  const events: ChatTaskEvent[] = []
  const count = recoverInterruptedTasks(db, (event) => events.push(event))

  assert.equal(count, 2)
  const runningRecovered = getTask(db, 'a')
  const queuedRecovered = getTask(db, 'd')
  assert.equal(runningRecovered?.status, 'interrupted')
  assert.ok(runningRecovered?.finished, 'interrupted task is stamped as finished')
  assert.match(runningRecovered?.report ?? '', /执行中断/)
  assert.equal(queuedRecovered?.status, 'interrupted')
  assert.match(queuedRecovered?.report ?? '', /未确认启动/)
  for (const [id, status] of [
    ['b', 'done'],
    ['c', 'failed'],
    ['e', 'aborted'],
  ] as const) {
    assert.equal(getTask(db, id)?.status, status, `${status} task must be preserved as-is`)
  }
  assert.deepEqual(events, [
    {
      taskId: 'a',
      title: '运行中',
      status: 'interrupted',
      report: runningRecovered?.report,
      sessionId: 'sess-1',
    },
    {
      taskId: 'd',
      title: '排队中',
      status: 'interrupted',
      report: queuedRecovered?.report,
      sessionId: 'sess-1',
    },
  ])
})

test('recovery only flags resumable when archive exists and never marks tasks for auto execution', () => {
  const db = makeDb()
  seed(db, 'q1', '排队一', 'queued')
  seed(db, 'q2', '排队二', 'queued')
  seed(db, 'k', '已完成', 'done')
  updateTask(db, 'q1', { sessionFile: 's.jsonl', turnsUsed: 3 })

  const events: ChatTaskEvent[] = []
  const count = recoverInterruptedTasks(db, (event) => events.push(event), {
    canResume: (row) => Boolean(row.sessionFile),
  })

  assert.equal(count, 2)
  assert.deepEqual(events, [
    {
      taskId: 'q1',
      title: '排队一',
      status: 'interrupted',
      report: getTask(db, 'q1')?.report ?? undefined,
      resumable: true,
    },
    {
      taskId: 'q2',
      title: '排队二',
      status: 'interrupted',
      report: getTask(db, 'q2')?.report ?? undefined,
    },
  ])
  assert.equal(getTask(db, 'q1')?.turnsUsed, 3)
  assert.equal(getTask(db, 'k')?.status, 'done')
})

test('recovery is idempotent — a second run changes nothing and emits nothing', () => {
  const db = makeDb()
  seed(db, 'a', '运行中', 'running')

  const first: ChatTaskEvent[] = []
  assert.equal(
    recoverInterruptedTasks(db, (event) => first.push(event)),
    1
  )

  const second: ChatTaskEvent[] = []
  assert.equal(
    recoverInterruptedTasks(db, (event) => second.push(event)),
    0
  )
  assert.equal(second.length, 0)
  assert.equal(getTask(db, 'a')?.status, 'interrupted')
})
