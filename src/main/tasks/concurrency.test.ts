import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import type { ChatTaskEvent } from '../../shared/protocol.ts'
import {
  createAdaptiveConcurrencyController,
  DEFAULT_FREE_MEMORY_RESERVE_MB,
  DEFAULT_WORKER_MEMORY_MB,
  isRateLimitReport,
} from './concurrency.ts'
import { createTaskDispatcher, type TaskWorkerRunner } from './dispatcher.ts'
import { getTask } from './store.ts'
import type { TaskWorkerOutcome } from './task-machine.ts'

function createDeferredRunner() {
  const started: Array<{
    taskId: string
    resolve: (outcome: TaskWorkerOutcome) => void
  }> = []
  let active = 0
  let peak = 0
  const runWorker: TaskWorkerRunner = ({ taskId, onStart }) => {
    active += 1
    if (active > peak) peak = active
    onStart?.()
    return new Promise<TaskWorkerOutcome>((resolve) => {
      started.push({
        taskId,
        resolve: (outcome) => {
          active -= 1
          resolve(outcome)
        },
      })
    })
  }
  return {
    runWorker,
    started,
    getActive: () => active,
    getPeak: () => peak,
  }
}

async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setTimeout(r, 15))
}

function makeHarness(options?: {
  concurrencyController?: ReturnType<typeof createAdaptiveConcurrencyController>
  maxConcurrent?: number
  runWorker?: TaskWorkerRunner
}) {
  const dir = mkdtempSync(join(tmpdir(), 'synova-conc-'))
  const db = createTestDb()
  const events: ChatTaskEvent[] = []
  const dispatcher = createTaskDispatcher({
    db,
    workspaceRoot: join(dir, 'workspace'),
    agentDir: dir,
    workerMode: 'fake',
    ...(options?.concurrencyController ? { concurrencyController: options.concurrencyController } : {}),
    ...(options?.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
    ...(options?.runWorker ? { runWorker: options.runWorker } : {}),
    onTaskEvent: (e) => events.push(e),
    onNotice: () => {},
  })
  return {
    db,
    events,
    dispatcher,
    cleanup: async () => {
      await dispatcher.shutdown()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('createAdaptiveConcurrencyController', () => {
  test('scales 1 -> 2 -> 3 by free RAM headroom and never starves slot 0', () => {
    let freeMB = 200
    const ctrl = createAdaptiveConcurrencyController({
      getFreeMemoryMB: () => freeMB,
      perWorkerMemoryMB: DEFAULT_WORKER_MEMORY_MB,
      reserveMemoryMB: DEFAULT_FREE_MEMORY_RESERVE_MB,
      maxCap: 3,
    })

    // 极低内存仍保底放行第 1 个任务，避免死锁
    assert.equal(ctrl.canStartNext(0), true)
    assert.equal(ctrl.canStartNext(1), false)

    // 刚好满足 reserve + 1 worker 时放行第 2 个，但挡住第 3 个
    freeMB = DEFAULT_FREE_MEMORY_RESERVE_MB + DEFAULT_WORKER_MEMORY_MB
    assert.equal(ctrl.canStartNext(1), true)
    // 第 2 个启动后剩余内存下降 320MB
    freeMB -= DEFAULT_WORKER_MEMORY_MB
    assert.equal(ctrl.canStartNext(2), false)

    // 宽裕内存最多放行至 3（收益拐点上限）
    freeMB = 8000
    assert.equal(ctrl.canStartNext(2), true)
    assert.equal(ctrl.canStartNext(3), false)
  })

  test('drops immediately to 1 on 429 rate limit and recovers gradually after cooldown', () => {
    let t = 1000
    const ctrl = createAdaptiveConcurrencyController({
      getFreeMemoryMB: () => 8000,
      maxCap: 3,
      rateLimitCooldownMs: 60_000,
      recoveryStreak: 2,
      now: () => t,
    })

    // 普通失败不影响并发帽值
    ctrl.recordOutcome({ ok: false, rateLimited: false })
    assert.equal(ctrl.getRateLimitCap(), 3)
    assert.equal(isRateLimitReport('ENOENT: file not found'), false)
    assert.equal(isRateLimitReport('LLM 429 Too Many Requests'), true)

    // 命中限流立刻退回 1
    ctrl.recordOutcome({ ok: false, rateLimited: true })
    assert.equal(ctrl.getRateLimitCap(), 1)
    assert.equal(ctrl.canStartNext(1), false)

    // 冷却期内成功不恢复
    ctrl.recordOutcome({ ok: true, rateLimited: false })
    ctrl.recordOutcome({ ok: true, rateLimited: false })
    assert.equal(ctrl.getRateLimitCap(), 1)

    // 冷却期满后连续 2 次成功恢复 +1 -> 2，再 2 次 -> 3
    t += 61_000
    ctrl.recordOutcome({ ok: true, rateLimited: false })
    assert.equal(ctrl.getRateLimitCap(), 1)
    ctrl.recordOutcome({ ok: true, rateLimited: false })
    assert.equal(ctrl.getRateLimitCap(), 2)
    assert.equal(ctrl.canStartNext(1), true)
    assert.equal(ctrl.canStartNext(2), false)

    ctrl.recordOutcome({ ok: true, rateLimited: false })
    ctrl.recordOutcome({ ok: true, rateLimited: false })
    assert.equal(ctrl.getRateLimitCap(), 3)
  })
})

describe('dispatcher adaptive concurrency, dependsOn, and exclusive', () => {
  test('runs independent tasks in parallel up to adaptive RAM ceiling and throttles on 429', async () => {
    const runner = createDeferredRunner()
    const ctrl = createAdaptiveConcurrencyController({
      getFreeMemoryMB: () => 8000,
      maxCap: 3,
      rateLimitCooldownMs: 60_000,
      recoveryStreak: 2,
    })
    const h = makeHarness({ concurrencyController: ctrl, runWorker: runner.runWorker })
    try {
      const ids = [1, 2, 3, 4].map((i) => h.dispatcher.handleDispatch({ title: `t${i}`, prompt: `p${i}` }).taskId)
      await flush()
      assert.equal(runner.started.length, 3, 'starts 3 tasks when RAM allows and caps at 3')
      assert.equal(getTask(h.db, ids[3]!)?.status, 'queued')

      // 第 1 个返回 429 -> 帽值跌回 1，剩余在跑任务结束后第 4 个只能单跑
      runner.started[0]!.resolve({ status: 'failed', report: '429 rate limit exceeded' })
      await flush()
      assert.equal(ctrl.getRateLimitCap(), 1)
      assert.equal(runner.started.length, 3, 'does not refill while 2 workers still active and cap=1')

      runner.started[1]!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(runner.started.length, 3, 'still waits until active < 1')

      runner.started[2]!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(runner.started.length, 4, 'starts 4th task once slot clears')
      runner.started[3]!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(getTask(h.db, ids[3]!)?.status, 'done')
    } finally {
      for (const w of runner.started) w.resolve({ status: 'aborted' })
      await h.cleanup()
    }
  })

  test('dependsOn avoids head-of-line blocking, rejects unknown ids, and cascades failures', async () => {
    const runner = createDeferredRunner()
    const h = makeHarness({ maxConcurrent: 2, runWorker: runner.runWorker })
    try {
      expect(() => h.dispatcher.handleDispatch({ title: 'bad', prompt: 'p', dependsOn: ['nonexistent-id'] })).toThrow(
        /前置依赖任务不存在/
      )

      const a = h.dispatcher.handleDispatch({ title: 'A', prompt: 'pa' }).taskId
      const b = h.dispatcher.handleDispatch({ title: 'B', prompt: 'pb', dependsOn: [a] }).taskId
      const c = h.dispatcher.handleDispatch({ title: 'C', prompt: 'pc' }).taskId
      const d = h.dispatcher.handleDispatch({ title: 'D', prompt: 'pd', dependsOn: [b] }).taskId
      await flush()

      // A 与互不依赖的 C 立即并行，B 不阻塞 C
      assert.deepEqual(runner.started.map((s) => s.taskId).sort(), [a, c].sort())
      assert.equal(getTask(h.db, b)?.status, 'queued')

      // A 失败 -> B 与链式依赖 D 立即级联失败，不悬挂在 queued
      runner.started.find((s) => s.taskId === a)!.resolve({ status: 'failed', report: 'boom' })
      await flush()
      assert.equal(getTask(h.db, b)?.status, 'failed')
      assert.match(getTask(h.db, b)?.report ?? '', /前置任务「A」未完成/)
      assert.equal(getTask(h.db, d)?.status, 'failed')
      assert.match(getTask(h.db, d)?.report ?? '', /前置任务「B」未完成/)

      runner.started.find((s) => s.taskId === c)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(getTask(h.db, c)?.status, 'done')

      // 成功路径：E 依赖已完成的 C -> C done 后 E 立即获准启动
      const e = h.dispatcher.handleDispatch({ title: 'E', prompt: 'pe', dependsOn: [c] }).taskId
      const f = h.dispatcher.handleDispatch({ title: 'F', prompt: 'pf', dependsOn: [e] }).taskId
      await flush()
      assert.equal(
        runner.started.some((s) => s.taskId === e),
        true
      )
      assert.equal(getTask(h.db, f)?.status, 'queued')
      runner.started.find((s) => s.taskId === e)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(
        runner.started.some((s) => s.taskId === f),
        true
      )
      runner.started.find((s) => s.taskId === f)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(getTask(h.db, f)?.status, 'done')
    } finally {
      for (const w of runner.started) w.resolve({ status: 'aborted' })
      await h.cleanup()
    }
  })

  test('exclusive task waits for active slots to drain and prevents concurrent overlap', async () => {
    const runner = createDeferredRunner()
    const h = makeHarness({ maxConcurrent: 3, runWorker: runner.runWorker })
    try {
      const a = h.dispatcher.handleDispatch({ title: 'A', prompt: 'pa' }).taskId
      await flush()
      assert.equal(runner.started.length, 1)

      const ex = h.dispatcher.handleDispatch({ title: 'EX', prompt: 'pex', exclusive: true }).taskId
      const b = h.dispatcher.handleDispatch({ title: 'B', prompt: 'pb' }).taskId
      await flush()

      // EX 等待 A 清空，且阻止后面的 B 越队并发
      assert.equal(runner.started.length, 1)
      assert.equal(getTask(h.db, ex)?.status, 'queued')
      assert.equal(getTask(h.db, b)?.status, 'queued')

      // A 结束 -> 仅启动 EX
      runner.started.find((s) => s.taskId === a)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.deepEqual(
        runner.started.map((s) => s.taskId),
        [a, ex]
      )
      assert.equal(getTask(h.db, b)?.status, 'queued')

      // EX 结束 -> 启动 B
      runner.started.find((s) => s.taskId === ex)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.deepEqual(
        runner.started.map((s) => s.taskId),
        [a, ex, b]
      )
      runner.started.find((s) => s.taskId === b)!.resolve({ status: 'done', report: 'ok' })
      await flush()
      assert.equal(getTask(h.db, b)?.status, 'done')
    } finally {
      for (const w of runner.started) w.resolve({ status: 'aborted' })
      await h.cleanup()
    }
  })
})
