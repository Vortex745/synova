import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDb } from '../db/test-db.ts'
import type { AppDb } from '../db/client.ts'
import { test } from 'vitest'
import type { ChatChunkEvent, ChatNoticeEvent, ChatTaskEvent } from '../../shared/protocol.ts'
import { getTask, insertTask, listSessionTasks, listTasks, updateTask } from './store.ts'
import { createTaskDispatcher, type TaskDispatcher } from './dispatcher.ts'
import { createRouter, type Router } from '../chat/router.ts'
import type { RunWorkerOptions } from './worker.ts'
import type { TaskWorkerOutcome } from './task-machine.ts'

// worker-fake 固定产物内容（独立于实现里的同一字面量，作为期望值来源）
const EXPECTED_ARTIFACT = "console.log('hello from worker');"

interface Harness {
  router: Router
  dispatcher: TaskDispatcher
  db: AppDb
  chunks: ChatChunkEvent[]
  notices: ChatNoticeEvent[]
  taskEvents: ChatTaskEvent[]
  /** 与 taskEvents 一一对应的事件到达时间（并行时间线断言用） */
  taskEventTimes: number[]
  workspaceRoot: string
  agentDir: string
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 't03-dispatch-'))
}

async function makeHarness(options?: {
  workerDelayMs?: number
  workerMode?: 'fake' | 'real'
  maxConcurrent?: number
  extraQueueCapacity?: number
  runWorker?: (options: RunWorkerOptions) => Promise<TaskWorkerOutcome>
}): Promise<Harness> {
  const dir = makeTempDir()
  const db = createTestDb()
  const chunks: ChatChunkEvent[] = []
  const notices: ChatNoticeEvent[] = []
  const taskEvents: ChatTaskEvent[] = []
  const taskEventTimes: number[] = []
  const workspaceRoot = join(dir, 'workspace')
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot,
    agentDir: dir,
    workerMode: options?.workerMode ?? 'fake',
    workerStreamDelayMs: options?.workerDelayMs,
    ...(options?.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
    ...(options?.extraQueueCapacity !== undefined ? { extraQueueCapacity: options.extraQueueCapacity } : {}),
    ...(options?.runWorker ? { runWorker: options.runWorker } : {}),
    onTaskEvent: (event) => {
      taskEvents.push(event)
      taskEventTimes.push(Date.now())
    },
    onNotice: (event) => notices.push(event),
  })
  const router = await createRouter({
    mode: 'fake',
    cwd: dir,
    agentDir: dir,
    onDispatchTask: (input) => dispatcher.handleDispatch(input),
    onInterruptTask: (taskId) => dispatcher.interrupt(taskId),
    onResumeTask: (taskId) => dispatcher.resume(taskId),
    onTaskStatus: (taskId) => listTasks(db, taskId),
    onChunk: (event) => chunks.push(event),
    onNotice: (event) => notices.push(event),
  })
  dispatcher.attachRouter(router)
  return { router, dispatcher, db, chunks, notices, taskEvents, taskEventTimes, workspaceRoot, agentDir: dir }
}

function untilDone(chunks: ChatChunkEvent[], messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (chunks.some((c) => c.messageId === messageId && c.done)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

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

function untilTaskEvent(taskEvents: ChatTaskEvent[], status: 'running' | 'done' | 'failed'): Promise<ChatTaskEvent> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = (): void => {
      const found = taskEvents.find((e) => e.status === status)
      if (found) resolve(found)
      else if (Date.now() - started > 10000) {
        reject(new Error(`timeout waiting for ${status} event, got: ${JSON.stringify(taskEvents)}`))
      } else setTimeout(check, 10)
    }
    check()
  })
}

function untilTaskEventCount(
  taskEvents: ChatTaskEvent[],
  status: 'running' | 'done' | 'failed',
  count: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = (): void => {
      if (taskEvents.filter((e) => e.status === status).length >= count) resolve()
      else if (Date.now() - started > 10000) {
        reject(new Error(`timeout waiting for ${count} ${status} events, got: ${JSON.stringify(taskEvents)}`))
      } else setTimeout(check, 10)
    }
    check()
  })
}

// 取某任务某状态事件的到达时间（与 taskEventTimes 按下标对应）
function eventTimeAt(h: Harness, taskId: string, status: 'running' | 'done' | 'failed'): number {
  const index = h.taskEvents.findIndex((e) => e.taskId === taskId && e.status === status)
  if (index < 0) throw new Error(`no ${status} event for ${taskId}`)
  return h.taskEventTimes[index]!
}

test('task status flows queued -> running -> done in the tasks table', async () => {
  const h = await makeHarness({ workerDelayMs: 100 })
  const { taskId } = h.dispatcher.handleDispatch({ title: '状态流转', prompt: '写一个 status.js 输出 ok' })

  // handleDispatch 同步返回后任务还是 queued（worker 异步启动）
  assert.equal(getTask(h.db, taskId)?.status, 'queued')

  await waitFor(() => getTask(h.db, taskId)?.status === 'running', 'task running')
  const doneEvent = await untilTaskEvent(h.taskEvents, 'done')
  assert.equal(doneEvent.taskId, taskId)
  assert.ok(doneEvent.report?.includes('status.js'), `report mentions the artifact, got: ${doneEvent.report}`)

  const row = getTask(h.db, taskId)
  assert.equal(row?.status, 'done')
  assert.ok(row?.report?.includes('status.js'))
  assert.ok(row?.created)
  assert.ok(row?.finished)
  h.router.dispose()
})

test('full dispatch loop: user message -> worker artifact -> tasks table -> router report', async () => {
  const h = await makeHarness()
  const userId = await h.router.send('写一个 hello.js 并运行')
  await untilDone(h.chunks, userId)

  const doneEvent = await untilTaskEvent(h.taskEvents, 'done')
  const taskId = doneEvent.taskId

  // Worker 产物文件落在 workspace/<taskId>/
  const artifact = join(h.workspaceRoot, taskId, 'hello.js')
  assert.ok(existsSync(artifact), `artifact must exist at ${artifact}`)
  assert.equal(readFileSync(artifact, 'utf8'), EXPECTED_ARTIFACT)

  const statuses = h.taskEvents.filter((e) => e.taskId === taskId).map((e) => e.status)
  assert.deepEqual(statuses, ['queued', 'running', 'done'])

  // tasks 表
  const row = getTask(h.db, taskId)
  assert.equal(row?.status, 'done')
  assert.ok(row?.report?.includes('hello.js'), `report mentions artifact, got: ${row?.report}`)
  assert.ok(row?.title.includes('hello.js'), `title derived from user text, got: ${row?.title}`)

  // Router 收到汇报后产生面向用户的回复（另一条 assistant 消息，含结果内容）
  await waitFor(() => {
    const textById = new Map<string, string>()
    const doneIds = new Set<string>()
    for (const c of h.chunks) {
      textById.set(c.messageId, (textById.get(c.messageId) ?? '') + c.delta)
      if (c.done) doneIds.add(c.messageId)
    }
    return [...doneIds].some((id) => id !== userId && (textById.get(id) ?? '').includes('hello.js'))
  }, 'router user-facing report after task completion')
  assert.equal(h.notices.length, 0)
  h.router.dispose()
})

test('worker reporting failed marks the task failed and the router tells the user', async () => {
  const h = await makeHarness()
  const userId = await h.router.send('做个 强制失败 的任务')
  await untilDone(h.chunks, userId)

  const failed = await untilTaskEvent(h.taskEvents, 'failed')
  const row = getTask(h.db, failed.taskId)
  assert.equal(row?.status, 'failed')
  assert.ok(row?.report?.includes('模拟失败'), `report carries failure text, got: ${row?.report}`)
  assert.ok(row?.finished)

  // 失败任务没有产物文件
  assert.ok(!existsSync(join(h.workspaceRoot, failed.taskId, 'task.js')))

  // Router 向用户转述失败
  await waitFor(() => {
    const textById = new Map<string, string>()
    const doneIds = new Set<string>()
    for (const c of h.chunks) {
      textById.set(c.messageId, (textById.get(c.messageId) ?? '') + c.delta)
      if (c.done) doneIds.add(c.messageId)
    }
    return [...doneIds].some((id) => id !== userId && (textById.get(id) ?? '').includes('模拟失败'))
  }, 'router user-facing failure report')
  h.router.dispose()
})

test('worker session ending in a stream error reports the real error, not just a missing report', async () => {
  const h = await makeHarness()
  const userId = await h.router.send('做个 错误收尾 的任务')
  await untilDone(h.chunks, userId)

  const failed = await untilTaskEvent(h.taskEvents, 'failed')
  const row = getTask(h.db, failed.taskId)
  assert.equal(row?.status, 'failed')
  assert.ok(row?.report?.includes('模拟错误'), `report must carry the underlying LLM error, got: ${row?.report}`)
  h.router.dispose()
})

test('worker report with a missing artifact is rejected and the task records the reason', async () => {
  const h = await makeHarness()
  const userId = await h.router.send('做个 产物校验 的任务')
  await untilDone(h.chunks, userId)

  const failed = await untilTaskEvent(h.taskEvents, 'failed')
  const row = getTask(h.db, failed.taskId)
  assert.equal(row?.status, 'failed')
  assert.ok(
    row?.report?.includes('汇报被拒绝'),
    `report must carry the artifact validation reason, got: ${row?.report}`
  )
  assert.ok(!existsSync(join(h.workspaceRoot, failed.taskId, 'missing.js')))
  h.router.dispose()
})

test('unconfigured real worker fails the task with a clear report', async () => {
  const h = await makeHarness({ workerMode: 'real' })
  const userId = await h.router.send('写一个 never.js')
  await untilDone(h.chunks, userId)

  const failed = await untilTaskEvent(h.taskEvents, 'failed')
  const row = getTask(h.db, failed.taskId)
  assert.equal(row?.status, 'failed')
  assert.ok(row?.report?.includes('未配置模型'), `session error path produces a clear report, got: ${row?.report}`)
  const statuses = h.taskEvents.filter((e) => e.taskId === failed.taskId).map((e) => e.status)
  assert.deepEqual(statuses, ['queued', 'failed'])
  h.router.dispose()
})

test('two concurrent dispatches both complete without interfering', async () => {
  const h = await makeHarness()
  const id1 = await h.router.send('写一个 alpha.js')
  const id2 = await h.router.send('写一个 beta.js')
  assert.notEqual(id1, id2)
  await untilDone(h.chunks, id1)
  await untilDone(h.chunks, id2)

  await waitFor(() => h.taskEvents.filter((e) => e.status === 'done').length >= 2, 'both tasks done')

  const taskIds = new Set(h.taskEvents.filter((e) => e.status === 'done').map((e) => e.taskId))
  assert.equal(taskIds.size, 2, 'two distinct tasks completed')
  for (const taskId of taskIds) {
    assert.equal(getTask(h.db, taskId)?.status, 'done')
  }
  // 两个产物文件都落了盘
  const files = readdirSync(h.workspaceRoot).flatMap((d) => readdirSync(join(h.workspaceRoot, d)))
  assert.ok(files.includes('alpha.js'), `alpha.js must exist, got: ${files.join(',')}`)
  assert.ok(files.includes('beta.js'), `beta.js must exist, got: ${files.join(',')}`)
  assert.equal(h.notices.length, 0)
  h.router.dispose()
})

test('two workers overlap in time and a user interjection during them is answered', async () => {
  const h = await makeHarness({ workerDelayMs: 50, maxConcurrent: 2 })
  await h.router.send('写一个 alpha.js') // run 1：派发任务 A，Worker A 立即开工
  await h.router.send('写一个 beta.js') // Router 忙 → 攒批缓冲，settled 后派发任务 B
  await untilTaskEventCount(h.taskEvents, 'running', 2)

  // 两个 Worker 都已开工期间用户插话：必须被接受并在下一轮得到回复
  const interjectionId = await h.router.send('现在进展如何？')
  await untilTaskEventCount(h.taskEvents, 'done', 2)
  await waitFor(() => h.chunks.some((c) => c.messageId === interjectionId && c.done), 'interjection answered')

  // 时间线交错：A 的 [start, end] 与 B 的 [start, end] 区间相交
  const [taskA, taskB] = h.taskEvents.filter((e) => e.status === 'done').map((e) => e.taskId)
  const startA = eventTimeAt(h, taskA!, 'running')
  const endA = eventTimeAt(h, taskA!, 'done')
  const startB = eventTimeAt(h, taskB!, 'running')
  const endB = eventTimeAt(h, taskB!, 'done')
  assert.ok(endA > startB, `worker A (end ${endA}) must still run when worker B starts (${startB})`)
  assert.ok(endB > startA, `worker B (end ${endB}) must still run after worker A started (${startA})`)

  // 插话有响应：回复内容覆盖插话文本
  const interjectionReply = h.chunks
    .filter((c) => c.messageId === interjectionId)
    .map((c) => c.delta)
    .join('')
  assert.ok(interjectionReply.includes('进展如何'), `interjection must get a covering reply, got: ${interjectionReply}`)
  assert.equal(getTask(h.db, taskA!)?.status, 'done')
  assert.equal(getTask(h.db, taskB!)?.status, 'done')
  assert.equal(h.notices.length, 0)
  h.router.dispose()
})

test('worker workspaces are isolated per task id and artifacts never cross', async () => {
  const h = await makeHarness()
  const { taskId: idA } = h.dispatcher.handleDispatch({ title: '隔离 A', prompt: '写一个 solo-a.js' })
  const { taskId: idB } = h.dispatcher.handleDispatch({ title: '隔离 B', prompt: '写一个 solo-b.js' })
  assert.notEqual(idA, idB)

  await untilTaskEventCount(h.taskEvents, 'done', 2)
  assert.equal(getTask(h.db, idA)?.status, 'done')
  assert.equal(getTask(h.db, idB)?.status, 'done')

  // 每个 Worker 的产物只落在自己的 workspace/<taskId>/ 里（即其 session cwd），互不包含
  const dirA = join(h.workspaceRoot, idA)
  const dirB = join(h.workspaceRoot, idB)
  assert.deepEqual(
    readdirSync(dirA).sort(),
    ['solo-a.js'],
    `task A dir must hold only its own artifact, got: ${readdirSync(dirA).join(',')}`
  )
  assert.deepEqual(
    readdirSync(dirB).sort(),
    ['solo-b.js'],
    `task B dir must hold only its own artifact, got: ${readdirSync(dirB).join(',')}`
  )
  assert.equal(readFileSync(join(dirA, 'solo-a.js'), 'utf8'), EXPECTED_ARTIFACT)
  assert.equal(readFileSync(join(dirB, 'solo-b.js'), 'utf8'), EXPECTED_ARTIFACT)
  assert.ok(!existsSync(join(dirA, 'solo-b.js')), 'A must not see B artifact')
  assert.ok(!existsSync(join(dirB, 'solo-a.js')), 'B must not see A artifact')
  assert.equal(h.notices.length, 0)
  h.router.dispose()
})

interface ManualWorker {
  options: RunWorkerOptions
  start: () => void
  resolve: (outcome: TaskWorkerOutcome) => void
  reject: (err: unknown) => void
}

function createManualRunner(): {
  runWorker: (options: RunWorkerOptions) => Promise<TaskWorkerOutcome>
  workers: ManualWorker[]
  runningCount: () => number
  maxConcurrentSeen: () => number
} {
  const workers: ManualWorker[] = []
  let active = 0
  let peak = 0
  return {
    workers,
    runningCount: () => active,
    maxConcurrentSeen: () => peak,
    runWorker: (options) =>
      new Promise<TaskWorkerOutcome>((resolve, reject) => {
        let settled = false
        active += 1
        peak = Math.max(peak, active)
        const finish = (fn: () => void): void => {
          fn()
          active -= 1
        }
        workers.push({
          options,
          start: () => {
            options.onStart?.()
          },
          resolve: (outcome) => {
            if (settled) return
            settled = true
            finish(() => resolve(outcome))
          },
          reject: (err) => {
            if (settled) return
            settled = true
            finish(() => reject(err))
          },
        })
      }),
  }
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function flushQueue(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await nextTurn()
}

function terminalEventsOf(events: ChatTaskEvent[], taskId: string): ChatTaskEvent[] {
  return events.filter(
    (e) => e.taskId === taskId && (e.status === 'done' || e.status === 'failed' || e.status === 'aborted')
  )
}

test('queue holds 1 running + 8 waiting and rejects the 10th without a task row; chat still answers', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const accepted: string[] = []
    for (let i = 0; i < 9; i += 1) {
      const { taskId } = h.dispatcher.handleDispatch({
        title: `任务 ${i + 1}`,
        prompt: `写一个 q${i + 1}.js`,
        sessionId: 'sess-queue',
      })
      accepted.push(taskId)
      assert.equal(getTask(h.db, taskId)?.status, 'queued', 'handleDispatch returns while row is still queued')
    }
    assert.equal(runner.workers.length, 0, 'no worker is initialized synchronously during handleDispatch')

    await flushQueue()
    assert.equal(runner.workers.length, 1, 'only 1 worker starts when default capacity is 1')
    runner.workers[0]!.start()
    assert.equal(getTask(h.db, accepted[0]!)?.status, 'running')
    for (const id of accepted.slice(1)) {
      assert.equal(getTask(h.db, id)?.status, 'queued', 'waiting tasks stay queued in SQLite')
      assert.equal(existsSync(join(h.workspaceRoot, id)), false, 'waiting tasks must not create workspace dirs')
    }

    assert.throws(
      () => h.dispatcher.handleDispatch({ title: '第 10 项', prompt: '写一个 q10.js', sessionId: 'sess-queue' }),
      /后台任务已满，请稍后重试或取消排队任务/
    )
    assert.equal(listTasks(h.db).length, 9, 'rejected 10th task creates no row')

    const replyId = await h.router.send('现在进展如何？')
    await untilDone(h.chunks, replyId)

    runner.workers[0]!.resolve({ status: 'done', report: 'first done' })
    await flushQueue()
    assert.equal(runner.workers.length, 2, 'finishing one task schedules the next queued task on a later turn')
    runner.workers[1]!.start()
    runner.workers[1]!.resolve({ status: 'done', report: 'done 1' })

    for (let i = 2; i < 9; i += 1) {
      await waitFor(() => runner.workers.length > i, `worker ${i} spawned`)
      const w = runner.workers[i]!
      w.start()
      w.resolve({ status: 'done', report: `done ${i}` })
    }
    await waitFor(() => listTasks(h.db).every((r) => r.status === 'done'), 'all 9 tasks done')
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('dispatch_task tool reports queue-full receipt and queued receipt otherwise', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    h.dispatcher.handleDispatch({ title: '占位', prompt: '写一个 hold.js' })
    for (let i = 0; i < 8; i += 1) h.dispatcher.handleDispatch({ title: `等待 ${i}`, prompt: `写一个 w${i}.js` })
    await flushQueue()
    const running = runner.workers[0]!

    const fullReplyId = await h.router.send('再写一个 overflow.js')
    await untilDone(h.chunks, fullReplyId)
    await waitFor(() => {
      const t = h.chunks
        .filter((c) => c.messageId === fullReplyId)
        .map((c) => c.delta)
        .join('')
      return t.includes('后台任务已满，请稍后重试或取消排队任务')
    }, 'router relays queue full receipt')
    assert.equal(listTasks(h.db).length, 9)
    running.start()
    running.resolve({ status: 'done', report: 'hold done' })
    await waitFor(() => runner.workers.length === 2, 'next queued worker starts')
    runner.workers[1]!.start()
    const queuedReplyId = await h.router.send('再写一个 accepted.js')
    await untilDone(h.chunks, queuedReplyId)
    await waitFor(() => {
      const t = h.chunks
        .filter((c) => c.messageId === queuedReplyId)
        .map((c) => c.delta)
        .join('')
      return t.includes('任务已排队（id:')
    }, 'router relays queued receipt when accepted')
    for (const w of runner.workers) w.resolve({ status: 'done', report: 'done' })
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('cancelling a queued item removes it from queue without creating worker or directory', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const first = h.dispatcher.handleDispatch({ title: '先跑', prompt: '写一个 first.js', sessionId: 'sess-a' })
    const second = h.dispatcher.handleDispatch({ title: '排队', prompt: '写一个 second.js', sessionId: 'sess-a' })
    await flushQueue()
    assert.equal(runner.workers.length, 1)

    const cancelRes = await h.dispatcher.interrupt(second.taskId, 'sess-a')
    assert.equal(cancelRes.ok, true)
    assert.equal(getTask(h.db, second.taskId)?.status, 'aborted')
    assert.equal(
      existsSync(join(h.workspaceRoot, second.taskId)),
      false,
      'cancelled queued task never creates a directory'
    )
    assert.deepEqual(
      h.taskEvents.filter((e) => e.taskId === second.taskId).map((e) => e.status),
      ['queued', 'aborted']
    )

    runner.workers[0]!.start()
    runner.workers[0]!.resolve({ status: 'done', report: 'ok' })
    await flushQueue()
    assert.equal(runner.workers.length, 1, 'cancelled queued item is never started later')
    assert.equal(getTask(h.db, first.taskId)?.status, 'done')
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('continuous cancels, init failure and immediate completion each release exactly one slot', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const ids = Array.from(
      { length: 6 },
      (_, i) => h.dispatcher.handleDispatch({ title: `t${i}`, prompt: `写一个 s${i}.js` }).taskId
    )
    await flushQueue()
    assert.equal(runner.workers.length, 1)

    await h.dispatcher.interrupt(ids[5]!, undefined)
    const w0 = runner.workers[0]!
    w0.options.signal?.addEventListener('abort', () => {
      w0.resolve({ status: 'aborted', report: '' })
    })
    await h.dispatcher.interrupt(ids[0]!)
    await flushQueue()

    await waitFor(() => runner.workers.length === 2, 'second worker spawned after abort settles')
    assert.deepEqual(
      h.taskEvents.filter((e) => e.taskId === ids[0]).map((e) => e.status),
      ['queued', 'aborted']
    )
    runner.workers[1]!.reject(new Error('init boom'))
    await flushQueue()
    assert.deepEqual(
      h.taskEvents.filter((e) => e.taskId === ids[1]).map((e) => e.status),
      ['queued', 'failed']
    )

    await waitFor(() => runner.workers.length === 3, 'third worker spawned after init failure')
    runner.workers[2]!.start()
    runner.workers[2]!.resolve({ status: 'done', report: 'fast' })
    for (let i = 2; i < 5; i += 1) {
      await waitFor(() => runner.workers.length > i, `remaining worker ${i} spawned`)
      runner.workers[i]!.start()
      runner.workers[i]!.resolve({ status: 'done', report: 'ok' })
    }
    await flushQueue()

    assert.equal(runner.maxConcurrentSeen(), 1, 'never more than 1 worker active at once')
    for (const id of ids) {
      assert.equal(terminalEventsOf(h.taskEvents, id).length, 1, `task ${id} has exactly one terminal event`)
    }
    assert.equal(
      h.taskEvents.some((e) => e.taskId === ids[0] && e.status === 'running'),
      false
    )
    assert.equal(
      h.taskEvents.some((e) => e.taskId === ids[1] && e.status === 'running'),
      false
    )
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('resume reuses taskId, keeps turns and archive, queues FIFO once, keeps old status when full, and fails explicitly if archive vanishes', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  const seedResumable = (id: string, turns: number): string => {
    const dir = join(h.agentDir, 'workers', id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.jsonl')
    writeFileSync(file, '{"type":"session","id":"x"}\n')
    insertTask(h.db, {
      id,
      title: `续跑 ${id}`,
      status: 'aborted',
      createdAt: '2026-01-01T00:00:00.000Z',
      prompt: '继续写文件',
      sessionId: 'sess-r',
    })
    updateTask(h.db, id, { turnsUsed: turns, sessionFile: 'session.jsonl' })
    return file
  }
  try {
    h.dispatcher.handleDispatch({ title: '占位运行', prompt: '写一个 hold.js', sessionId: 'sess-r' })
    await flushQueue()
    assert.equal(runner.workers.length, 1)

    seedResumable('resume-1', 4)
    const r1 = await h.dispatcher.resume('resume-1', { sessionId: 'sess-r' })
    assert.equal(r1.ok, true)
    const r2 = await h.dispatcher.resume('resume-1', { sessionId: 'sess-r' })
    assert.equal(r2.ok, false, 'double resume enqueues only once')

    const nextNew = h.dispatcher.handleDispatch({ title: '后排新任务', prompt: '写一个 later.js', sessionId: 'sess-r' })

    seedResumable('resume-vanish', 2)
    assert.equal((await h.dispatcher.resume('resume-vanish', { sessionId: 'sess-r' })).ok, true)
    seedResumable('resume-full', 3)

    runner.workers[0]!.start()
    for (let i = 0; i < 5; i += 1) {
      h.dispatcher.handleDispatch({ title: `填充 ${i}`, prompt: `写一个 f${i}.js`, sessionId: 'sess-other' })
    }
    assert.equal(listTasks(h.db).filter((t) => t.status === 'queued' || t.status === 'running').length, 9)
    const fullResume = await h.dispatcher.resume('resume-full', { sessionId: 'sess-r' })
    assert.equal(fullResume.ok, false, 'resume rejected when queue is full')
    assert.equal(getTask(h.db, 'resume-full')?.status, 'aborted', 'full queue leaves previous status untouched')

    const vanishedFile = join(h.agentDir, 'workers', 'resume-vanish', 'session.jsonl')
    rmSync(vanishedFile)

    runner.workers[0]!.start()
    runner.workers[0]!.resolve({ status: 'done', report: 'hold done' })

    await waitFor(() => runner.workers.length >= 2, 'resume-1 starts after running task finishes')
    assert.equal(runner.workers[1]!.options.taskId, 'resume-1', 'FIFO: resume-1 was enqueued before later new task')
    assert.equal(runner.workers[1]!.options.resumeSessionFile, join(h.agentDir, 'workers', 'resume-1', 'session.jsonl'))
    assert.equal(runner.workers[1]!.options.initialTurns, 4, 'turnsUsed preserved on resume')
    runner.workers[1]!.start()
    runner.workers[1]!.resolve({ status: 'done', report: 'resumed ok' })

    await waitFor(() => runner.workers.length >= 3, 'next task starts')
    assert.equal(runner.workers[2]!.options.taskId, nextNew.taskId, 'FIFO order preserved after resume')

    const pump = setInterval(() => {
      for (const w of runner.workers) {
        w.start()
        w.resolve({ status: 'done', report: 'ok' })
      }
    }, 10)
    try {
      await waitFor(
        () => listTasks(h.db).every((t) => t.status !== 'queued' && t.status !== 'running'),
        'all queued and running tasks settled'
      )
    } finally {
      clearInterval(pump)
    }
    assert.equal(
      runner.workers.some((w) => w.options.taskId === 'resume-vanish'),
      false,
      'missing archive at dequeue never falls back to a fresh worker run'
    )
    assert.match(getTask(h.db, 'resume-vanish')?.report ?? '', /存档/)
    for (const t of listTasks(h.db)) {
      if (t.id === 'resume-full') {
        assert.equal(t.status, 'aborted')
        assert.equal(h.taskEvents.filter((e) => e.taskId === t.id).length, 0)
        continue
      }
      assert.equal(terminalEventsOf(h.taskEvents, t.id).length, 1, `single terminal event for ${t.id}`)
    }
    assert.equal(terminalEventsOf(h.taskEvents, 'resume-1')[0]?.status, 'done')
    assert.equal(terminalEventsOf(h.taskEvents, 'resume-1').length, 1)
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('cancelling a queued resume keeps sessionFile and turns so it can be resumed again', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const dir = join(h.agentDir, 'workers', 'rq-1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl'), '{"type":"session","id":"x"}\n')
    insertTask(h.db, {
      id: 'rq-1',
      title: '排队的续跑',
      status: 'interrupted',
      createdAt: '2026-01-01T00:00:00.000Z',
      prompt: '继续',
      sessionId: 'sess-rq',
    })
    updateTask(h.db, 'rq-1', { turnsUsed: 5, sessionFile: 'session.jsonl' })

    h.dispatcher.handleDispatch({ title: '占用', prompt: '写一个 hold2.js', sessionId: 'sess-rq' })
    await flushQueue()
    assert.equal((await h.dispatcher.resume('rq-1', { sessionId: 'sess-rq' })).ok, true)
    assert.equal(getTask(h.db, 'rq-1')?.status, 'queued')

    const cancel = await h.dispatcher.interrupt('rq-1', 'sess-rq')
    assert.equal(cancel.ok, true)
    const row = getTask(h.db, 'rq-1')
    assert.equal(row?.status, 'aborted')
    assert.equal(row?.turnsUsed, 5)
    assert.equal(row?.sessionFile, 'session.jsonl')

    assert.equal((await h.dispatcher.resume('rq-1', { sessionId: 'sess-rq' })).ok, true)
    await h.dispatcher.interrupt('rq-1', 'sess-rq')
    assert.equal(getTask(h.db, 'rq-1')?.status, 'aborted')
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('interrupt, resume and status queries are scoped to the initiating session', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const a = h.dispatcher.handleDispatch({ title: 'A 的任务', prompt: '写一个 a.js', sessionId: 'sess-A' })
    const b = h.dispatcher.handleDispatch({ title: 'B 的任务', prompt: '写一个 b.js', sessionId: 'sess-B' })

    const crossCancel = await h.dispatcher.interrupt(b.taskId, 'sess-A')
    assert.equal(crossCancel.ok, false)
    assert.match(crossCancel.message, /任务不存在/)
    assert.equal(getTask(h.db, b.taskId)?.status, 'queued')

    const aLocalCancel = await h.dispatcher.interrupt(undefined, 'sess-A')
    assert.equal(aLocalCancel.ok, true)
    assert.equal(getTask(h.db, a.taskId)?.status, 'aborted')
    assert.equal(getTask(h.db, b.taskId)?.status, 'queued')

    assert.deepEqual(
      listSessionTasks(h.db, 'sess-A').map((t) => t.id),
      [a.taskId]
    )
    assert.deepEqual(listSessionTasks(h.db, 'sess-A', b.taskId), [])
  } finally {
    await h.dispatcher.interruptSessionTasks('sess-B')
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('interruptSessionTasks removes session waiting items first then stops running items', async () => {
  const runner = createManualRunner()
  const h = await makeHarness({ runWorker: runner.runWorker })
  try {
    const a1 = h.dispatcher.handleDispatch({ title: 'A1', prompt: '写一个 a1.js', sessionId: 'sess-A' }).taskId
    const a2 = h.dispatcher.handleDispatch({ title: 'A2', prompt: '写一个 a2.js', sessionId: 'sess-A' }).taskId
    const b1 = h.dispatcher.handleDispatch({ title: 'B1', prompt: '写一个 b1.js', sessionId: 'sess-B' }).taskId
    await flushQueue()
    assert.equal(runner.workers.length, 1)
    runner.workers[0]!.start()

    const stopping = h.dispatcher.interruptSessionTasks('sess-A')
    runner.workers[0]!.resolve({ status: 'aborted', report: '' })
    const stopped = await stopping
    assert.equal(stopped, 2, 'counts both removed queued item and stopped running item')
    assert.equal(getTask(h.db, a1)?.status, 'aborted')
    assert.equal(getTask(h.db, a2)?.status, 'aborted')
    assert.equal(getTask(h.db, b1)?.status, 'queued', 'other session queue item untouched')
    assert.equal(
      h.taskEvents.some((e) => e.taskId === a2 && e.status === 'running'),
      false
    )

    await waitFor(() => runner.workers.length >= 2, 'session B item now runs')
    runner.workers[1]!.start()
    runner.workers[1]!.resolve({ status: 'done', report: 'b1 ok' })
    await waitFor(() => getTask(h.db, b1)?.status === 'done', 'b1 done')
  } finally {
    for (const w of runner.workers) w.resolve({ status: 'aborted', report: '' })
    h.router.dispose()
  }
})

test('session task queries stay fast over 10,000 history rows', () => {
  const db = createTestDb()
  const now = Date.now()
  const stmt = db.$client.prepare('INSERT INTO tasks (id, title, status, created, prompt) VALUES (?, ?, ?, ?, ?)')
  db.$client.exec('BEGIN')
  try {
    for (let i = 0; i < 10_000; i += 1) {
      stmt.run(
        `hist-${i}`,
        `历史 ${i}`,
        i % 5 === 0 ? 'done' : i % 3 === 0 ? 'failed' : 'done',
        new Date(now - (10_000 - i) * 1000).toISOString(),
        'p'
      )
    }
    db.$client.exec('COMMIT')
  } catch (err) {
    db.$client.exec('ROLLBACK')
    throw err
  }
  for (let i = 0; i < 5; i += 1) {
    const id = `cur-${i}`
    insertTask(db, {
      id,
      title: id,
      status: i < 2 ? 'running' : 'done',
      createdAt: new Date(now + i * 1000).toISOString(),
      sessionId: 'sess-target',
    })
  }
  const start = performance.now()
  for (let i = 0; i < 50; i += 1) {
    listSessionTasks(db, 'sess-target')
  }
  const elapsedMs = (performance.now() - start) / 50
  assert.ok(elapsedMs < 100, `average session query over 10k rows took ${elapsedMs.toFixed(2)} ms (budget 100 ms)`)
  assert.equal(listSessionTasks(db, 'sess-target').length, 5)
  db.$client.close()
})

test('crashed executor reporting interrupted after start records interrupted with archive and releases slot to next task', async () => {
  const dir = makeTempDir()
  const db = createTestDb()
  const events: ChatTaskEvent[] = []
  const startedIds: string[] = []
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: join(dir, 'workspace'),
    agentDir: dir,
    workerMode: 'fake',
    onTaskEvent: (e) => events.push(e),
    onNotice: () => {},
    runWorker: async (opts) => {
      startedIds.push(opts.taskId)
      if (opts.taskId === firstId) {
        opts.onStart?.()
        const sdir = join(dir, 'workers', opts.taskId)
        mkdirSync(sdir, { recursive: true })
        writeFileSync(join(sdir, 's.jsonl'), '{"type":"session"}\n')
        opts.onTurnProgress?.({ turnsUsed: 2, sessionFile: join(sdir, 's.jsonl') })
        return { status: 'interrupted', report: 'Worker 进程退出时未收到最终结果' }
      }
      opts.onStart?.()
      return { status: 'done', report: 'next task ok' }
    },
  })
  const firstId = dispatcher.handleDispatch({ title: '会中断的任务', prompt: 'p1', sessionId: 'sess-i' }).taskId
  const secondId = dispatcher.handleDispatch({ title: '下一个任务', prompt: 'p2', sessionId: 'sess-i' }).taskId
  await waitFor(() => getTask(db, secondId)?.status === 'done', 'next task runs after interrupted task')
  assert.deepEqual(startedIds, [firstId, secondId], 'FIFO order preserved across interrupted crash')
  const r1 = getTask(db, firstId)
  assert.equal(r1?.status, 'interrupted')
  assert.match(r1?.report ?? '', /未收到最终结果/)
  assert.equal(r1?.turnsUsed, 2)
  assert.equal(r1?.sessionFile, 's.jsonl')
  assert.equal(dispatcher.canResumeTask(r1!), true, 'archive checked and resumable')
  assert.deepEqual(
    events.filter((e) => e.taskId === firstId).map((e) => e.status),
    ['queued', 'running', 'interrupted']
  )
  const lastEvent = events.filter((e) => e.taskId === firstId).at(-1)
  assert.equal(lastEvent?.resumable, true)
  db.$client.close()
})

test('dispatcher shutdown stops accepting and refilling, aborts active work and waits for settle once', async () => {
  const dir = makeTempDir()
  const db = createTestDb()
  let releaseFirst!: () => void
  const firstPromise = new Promise<void>((r) => {
    releaseFirst = r
  })
  let spawnCount = 0
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: join(dir, 'workspace'),
    agentDir: dir,
    workerMode: 'fake',
    onTaskEvent: () => {},
    onNotice: () => {},
    runWorker: async (opts) => {
      spawnCount += 1
      opts.onStart?.()
      opts.signal?.addEventListener('abort', () => releaseFirst())
      await firstPromise
      return { status: 'aborted', report: '已中止' }
    },
  })
  const id1 = dispatcher.handleDispatch({ title: '运行项', prompt: 'a' }).taskId
  const id2 = dispatcher.handleDispatch({ title: '排队项', prompt: 'b' }).taskId
  await waitFor(() => spawnCount === 1, 'first task started')
  const shutting = dispatcher.shutdown()
  assert.throws(() => dispatcher.handleDispatch({ title: '不会收2', prompt: 'd' }), /已停止接单/)
  releaseFirst()
  await shutting
  assert.equal(spawnCount, 1, 'queued item never spawned after shutdown')
  assert.equal(getTask(db, id1)?.status, 'aborted')
  assert.equal(getTask(db, id2)?.status, 'queued', 'never-started item left queued for restart recovery')
  await dispatcher.shutdown()
  db.$client.close()
})
