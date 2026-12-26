import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { ChatChunkEvent, ChatNoticeEvent, ChatTaskEvent } from '../../shared/protocol.ts'
import { createTestDb } from '../db/test-db.ts'
import { createRouter } from '../chat/router.ts'
import { readActivePauseCheckpoint } from '../chat/checkpoint.ts'
import { createTaskDispatcher } from './dispatcher.ts'
import { getTask, listTasks, recoverInterruptedTasks, updateTask } from './store.ts'
import { computeResumeTurnBudget, RESUMABLE_LONG_TRIGGER, WORKER_RESUMED_ARTIFACT } from './worker.ts'

function waitFor(predicate: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = (): void => {
      if (predicate()) resolve()
      else if (Date.now() - started > timeoutMs) reject(new Error(`timeout waiting for ${what}`))
      else setTimeout(check, 10)
    }
    check()
  })
}

test('computeResumeTurnBudget keeps remaining turns and guarantees at least 4 turns', () => {
  assert.equal(computeResumeTurnBudget(12, 3), 9)
  assert.equal(computeResumeTurnBudget(12, 8), 4)
  assert.equal(computeResumeTurnBudget(12, 10), 4)
  assert.equal(computeResumeTurnBudget(12, 15), 4)
})

test('aborted worker writes pause checkpoint and dispatcher.resume completes it with report injection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-resume-'))
  const db = createTestDb()
  const chunks: ChatChunkEvent[] = []
  const notices: ChatNoticeEvent[] = []
  const taskEvents: ChatTaskEvent[] = []
  const workspaceRoot = join(dir, 'workspace')

  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot,
    agentDir: dir,
    workerMode: 'fake',
    workerStreamDelayMs: 25,
    onTaskEvent: (event) => taskEvents.push(event),
    onNotice: (event) => notices.push(event),
  })
  const router = await createRouter({
    mode: 'fake',
    cwd: dir,
    agentDir: dir,
    onDispatchTask: (input) => dispatcher.handleDispatch(input),
    onInterruptTask: (taskId) => dispatcher.interrupt(taskId),
    onTaskStatus: (taskId) => listTasks(db, taskId),
    onChunk: (event) => chunks.push(event),
    onNotice: (event) => notices.push(event),
  })
  dispatcher.attachRouter(router)

  try {
    const { taskId } = dispatcher.handleDispatch({
      title: '可恢复任务',
      prompt: `执行 ${RESUMABLE_LONG_TRIGGER} first.js`,
    })
    await waitFor(() => existsSync(join(workspaceRoot, taskId, 'first.js')), 'first artifact created')

    const stopRes = await dispatcher.interrupt(taskId)
    assert.equal(stopRes.ok, true)

    const abortedRow = getTask(db, taskId)
    assert.equal(abortedRow?.status, 'aborted')
    assert.ok(abortedRow?.sessionFile, 'aborted task records sessionFile')
    assert.ok((abortedRow?.turnsUsed ?? 0) >= 1, 'aborted task records turnsUsed')

    // 事件带 resumable=true 且 Worker jsonl 尾部落了暂停存档
    const abortedEvent = taskEvents.find((e) => e.taskId === taskId && e.status === 'aborted')
    assert.equal(abortedEvent?.resumable, true)
    const workerSessionDir = join(dir, 'workers', taskId)
    const sessionFiles = readdirSync(workerSessionDir).filter((f) => f.endsWith('.jsonl'))
    assert.equal(sessionFiles.length, 1)
    const smBeforeResume = SessionManager.open(join(workerSessionDir, sessionFiles[0]!))
    assert.ok(readActivePauseCheckpoint(smBeforeResume), 'pause checkpoint persisted in worker session')

    // 从断点续跑：复用同一 session 文件，写入最终产物并把结果注回 Router
    const resumeRes = await dispatcher.resume(taskId)
    assert.equal(resumeRes.ok, true)

    // 运行中再次续跑被拒绝（防双跑重入）
    const doubleResume = await dispatcher.resume(taskId)
    assert.equal(doubleResume.ok, false)

    await waitFor(() => getTask(db, taskId)?.status === 'done', 'resumed worker done', 15000)
    assert.ok(existsSync(join(workspaceRoot, taskId, WORKER_RESUMED_ARTIFACT)), 'resumed artifact written')
    assert.ok(existsSync(join(workspaceRoot, taskId, 'first.js')), 'pre-pause artifact preserved')

    // 确认结果注回 Router
    await waitFor(
      () => chunks.some((c) => c.delta.includes(WORKER_RESUMED_ARTIFACT)),
      'router receives resumed task report'
    )

    // 同一 session 文件追加了续跑历史，未产生第二个 jsonl
    const sessionFilesAfter = readdirSync(workerSessionDir).filter((f) => f.endsWith('.jsonl'))
    assert.equal(sessionFilesAfter.length, 1)
    assert.equal(notices.length, 0)
  } finally {
    router.dispose()
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('interrupted task from restart recovery is marked resumable and can be resumed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-restart-resume-'))
  const db = createTestDb()
  const taskEvents: ChatTaskEvent[] = []
  const workspaceRoot = join(dir, 'workspace')

  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot,
    agentDir: dir,
    workerMode: 'fake',
    workerStreamDelayMs: 25,
    onTaskEvent: (event) => taskEvents.push(event),
    onNotice: () => {},
  })

  try {
    const { taskId } = dispatcher.handleDispatch({
      title: '重启中断任务',
      prompt: `执行 ${RESUMABLE_LONG_TRIGGER} crash.js`,
    })
    await waitFor(() => existsSync(join(workspaceRoot, taskId, 'crash.js')), 'pre-crash artifact')
    await dispatcher.interrupt(taskId)

    // 模拟崩溃重启现场：把库状态改回 running，由 recoverInterruptedTasks 恢复成 interrupted
    updateTask(db, taskId, { status: 'running', finishedAt: null })
    const recoveredEvents: ChatTaskEvent[] = []
    const count = recoverInterruptedTasks(db, (ev) => recoveredEvents.push(ev), {
      canResume: (row) => dispatcher.canResumeTask({ ...row, status: 'interrupted' }),
    })
    assert.equal(count, 1)
    assert.equal(recoveredEvents[0]?.status, 'interrupted')
    assert.equal(recoveredEvents[0]?.resumable, true)

    // 不传 taskId 时默认续跑最近一个可续跑任务
    const resumed = await dispatcher.resume()
    assert.equal(resumed.ok, true)
    await waitFor(() => getTask(db, taskId)?.status === 'done', 'recovered task finished', 15000)
    assert.ok(existsSync(join(workspaceRoot, taskId, WORKER_RESUMED_ARTIFACT)))
  } finally {
    db.$client.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
