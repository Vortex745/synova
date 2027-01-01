import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { createActor, waitFor } from 'xstate'
import { createTaskMachine, type TaskWorkerOutcome } from './task-machine.ts'

describe('taskMachine', () => {
  it('progresses initializing -> running (only after WORKER_STARTED) -> done and finalizes once', async () => {
    const events: string[] = []
    let resolveWorker!: (outcome: TaskWorkerOutcome) => void
    let workerDone = new Promise<void>(() => {})
    const machine = createTaskMachine({
      runWorker: () => {
        const p = new Promise<TaskWorkerOutcome>((resolve) => {
          resolveWorker = resolve
        })
        workerDone = p.then(
          () => {},
          () => {}
        )
        return p
      },
      awaitWorkerSettled: () => workerDone,
      onStarted: () => events.push('running'),
      onTurnProgress: ({ turnsUsed }) => events.push(`turn:${turnsUsed}`),
      onFinalize: ({ status, report }) => events.push(`${status}:${report ?? ''}`),
    })

    const actor = createActor(machine, {
      input: { taskId: 't1', title: 'Task 1', prompt: 'do it' },
    })
    actor.start()
    assert.deepEqual(actor.getSnapshot().value, { executing: 'initializing' })

    actor.send({ type: 'WORKER_STARTED' })
    assert.deepEqual(actor.getSnapshot().value, { executing: 'running' })
    actor.send({ type: 'TURN_PROGRESS', turnsUsed: 2, sessionFile: 's.jsonl' })

    resolveWorker({ status: 'done', report: 'all good' })
    await waitFor(actor, (s) => s.status === 'done')

    assert.equal(actor.getSnapshot().value, 'done')
    assert.deepEqual(events, ['running', 'turn:2', 'done:all good'])

    actor.send({ type: 'INTERRUPT' })
    actor.send({ type: 'WORKER_STARTED' })
    assert.equal(actor.getSnapshot().value, 'done')
    assert.deepEqual(events, ['running', 'turn:2', 'done:all good'])
  })

  it('race regression: INTERRUPT competing with worker done resolves to exactly one terminal state', async () => {
    const finalized: string[] = []
    let resolveWorker!: (outcome: TaskWorkerOutcome) => void
    let resolveSettled!: () => void
    let seenAborted = false
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    const machine = createTaskMachine({
      runWorker: ({ signal }) => {
        signal.addEventListener('abort', () => {
          seenAborted = true
        })
        return new Promise<TaskWorkerOutcome>((resolve) => {
          resolveWorker = resolve
        })
      },
      awaitWorkerSettled: () => settled,
      onStarted: vi.fn<() => void>(),
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: ({ status }) => finalized.push(status),
    })

    const actor = createActor(machine, {
      input: { taskId: 't2', title: 'Race', prompt: 'race' },
    })
    actor.start()
    actor.send({ type: 'WORKER_STARTED' })
    actor.send({ type: 'INTERRUPT' })
    resolveWorker({ status: 'done', report: 'late done' })
    await Promise.resolve()
    assert.equal(seenAborted, true)
    assert.equal(actor.getSnapshot().value, 'aborting')

    resolveSettled()
    await waitFor(actor, (s) => s.matches('aborted'))
    assert.deepEqual(finalized, ['aborted'])
  })

  it('interrupting during initialization never emits running and settles to aborted', async () => {
    const started = vi.fn<() => void>()
    const finalized: string[] = []
    let resolveSettled!: () => void
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    const machine = createTaskMachine({
      runWorker: ({ signal }) =>
        new Promise<TaskWorkerOutcome>((resolve) => {
          signal.addEventListener('abort', () => {
            resolveSettled()
            resolve({ status: 'aborted' })
          })
        }),
      awaitWorkerSettled: () => settled,
      onStarted: started,
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: ({ status }) => finalized.push(status),
    })

    const actor = createActor(machine, {
      input: { taskId: 't3', title: 'Init abort', prompt: 'p' },
    })
    actor.start()
    assert.deepEqual(actor.getSnapshot().value, { executing: 'initializing' })
    actor.send({ type: 'INTERRUPT' })
    await waitFor(actor, (s) => s.matches('aborted'))

    assert.equal(started.mock.calls.length, 0)
    assert.deepEqual(finalized, ['aborted'])
  })

  it('resume input preserves turns and archive and starts running only on WORKER_STARTED', async () => {
    const seen: Array<{ turnsUsed: number; resumeSessionFile?: string }> = []
    const started = vi.fn<() => void>()
    let resolveWorker!: (outcome: TaskWorkerOutcome) => void
    const machine = createTaskMachine({
      runWorker: ({ context }) => {
        seen.push({ turnsUsed: context.turnsUsed, resumeSessionFile: context.resumeSessionFile })
        return new Promise<TaskWorkerOutcome>((resolve) => {
          resolveWorker = resolve
        })
      },
      awaitWorkerSettled: async () => {},
      onStarted: started,
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: vi.fn<() => void>(),
    })

    const actor = createActor(machine, {
      input: {
        taskId: 't4',
        title: 'Resume',
        prompt: 'continue',
        resumeSessionFile: '/tmp/s.jsonl',
        initialTurns: 3,
      },
    })
    actor.start()
    assert.deepEqual(actor.getSnapshot().value, { executing: 'initializing' })
    assert.equal(started.mock.calls.length, 0)
    assert.deepEqual(seen, [{ turnsUsed: 3, resumeSessionFile: '/tmp/s.jsonl' }])

    actor.send({ type: 'WORKER_STARTED' })
    assert.deepEqual(actor.getSnapshot().value, { executing: 'running' })
    assert.equal(started.mock.calls.length, 1)

    resolveWorker({ status: 'done', report: 'ok' })
    await waitFor(actor, (s) => s.status === 'done')
    assert.equal(actor.getSnapshot().value, 'done')
  })
})

describe('taskMachine interrupted outcome', () => {
  it('maps interrupted outcome from executor to interrupted state and single finalize', async () => {
    const finalized: Array<{ status: string; report?: string }> = []
    const machine = createTaskMachine({
      runWorker: async () => ({ status: 'interrupted', report: '进程异常退出' }),
      awaitWorkerSettled: async () => {},
      onStarted: () => {},
      onTurnProgress: () => {},
      onFinalize: ({ status, report }) => finalized.push({ status, report }),
    })
    const actor = createActor(machine, {
      input: { taskId: 'ti1', title: 'T', prompt: 'p' },
    })
    actor.start()
    actor.send({ type: 'WORKER_STARTED' })
    await waitFor(actor, (s) => s.status === 'done')
    assert.equal(actor.getSnapshot().value, 'interrupted')
    assert.deepEqual(finalized, [{ status: 'interrupted', report: '进程异常退出' }])
  })
})
