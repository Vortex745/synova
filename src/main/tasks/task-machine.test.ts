import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { createActor, waitFor } from 'xstate'
import { createTaskMachine, type TaskWorkerOutcome } from './task-machine.ts'

describe('taskMachine', () => {
  it('progresses queued -> running -> done and finalizes once', async () => {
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
      canResumeFile: () => true,
      onStarted: () => events.push('running'),
      onResumeStarted: () => events.push('resumed'),
      onTurnProgress: ({ turnsUsed }) => events.push(`turn:${turnsUsed}`),
      onFinalize: ({ status, report }) => events.push(`${status}:${report ?? ''}`),
    })

    const actor = createActor(machine, {
      input: { taskId: 't1', title: 'Task 1', prompt: 'do it', initialStatus: 'queued' },
    })
    actor.start()
    assert.deepEqual(actor.getSnapshot().value, { executing: 'queued' })

    actor.send({ type: 'WORKER_STARTED' })
    assert.deepEqual(actor.getSnapshot().value, { executing: 'running' })
    actor.send({ type: 'TURN_PROGRESS', turnsUsed: 2, sessionFile: 's.jsonl' })

    resolveWorker({ status: 'done', report: 'all good' })
    await waitFor(actor, (s) => s.status === 'done')

    assert.equal(actor.getSnapshot().value, 'done')
    assert.deepEqual(events, ['running', 'turn:2', 'done:all good'])

    // Post-final INTERRUPT / RESUME are ignored
    actor.send({ type: 'INTERRUPT' })
    actor.send({ type: 'RESUME', resumeSessionFile: 's.jsonl', initialTurns: 2, prompt: 'again' })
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
      canResumeFile: () => true,
      onStarted: vi.fn<() => void>(),
      onResumeStarted: vi.fn<() => void>(),
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: ({ status }) => finalized.push(status),
    })

    const actor = createActor(machine, {
      input: { taskId: 't2', title: 'Race', prompt: 'race', initialStatus: 'queued' },
    })
    actor.start()
    actor.send({ type: 'WORKER_STARTED' })
    // Compete in the same tick
    actor.send({ type: 'INTERRUPT' })
    resolveWorker({ status: 'done', report: 'late done' })
    await Promise.resolve()
    assert.equal(seenAborted, true)
    assert.equal(actor.getSnapshot().value, 'aborting')

    resolveSettled()
    await waitFor(actor, (s) => s.matches('aborted'))
    assert.deepEqual(finalized, ['aborted'])
  })

  it('interrupting while queued settles directly to aborted without emitting running', async () => {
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
      canResumeFile: () => true,
      onStarted: started,
      onResumeStarted: vi.fn<() => void>(),
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: ({ status }) => finalized.push(status),
    })

    const actor = createActor(machine, {
      input: { taskId: 't3', title: 'Queued abort', prompt: 'p', initialStatus: 'queued' },
    })
    actor.start()
    actor.send({ type: 'INTERRUPT' })
    await waitFor(actor, (s) => s.matches('aborted'))

    assert.equal(started.mock.calls.length, 0)
    assert.deepEqual(finalized, ['aborted'])
  })

  it('allows RESUME only when resume file guard passes and preserves initialTurns', async () => {
    const resumedTurns: number[] = []
    let resolveWorker!: (outcome: TaskWorkerOutcome) => void
    const machine = createTaskMachine({
      runWorker: ({ context }) => {
        resumedTurns.push(context.turnsUsed)
        return new Promise<TaskWorkerOutcome>((resolve) => {
          resolveWorker = resolve
        })
      },
      awaitWorkerSettled: async () => {},
      canResumeFile: (path) => path.endsWith('.jsonl'),
      onStarted: vi.fn<() => void>(),
      onResumeStarted: vi.fn<() => void>(),
      onTurnProgress: vi.fn<() => void>(),
      onFinalize: vi.fn<() => void>(),
    })

    const actor = createActor(machine, {
      input: { taskId: 't4', title: 'Resume', prompt: 'p', initialStatus: 'interrupted' },
    })
    actor.start()
    assert.equal(actor.getSnapshot().value, 'interrupted')

    // Missing/invalid file rejected by guard
    actor.send({ type: 'RESUME', resumeSessionFile: '', initialTurns: 3, prompt: 'p' })
    assert.equal(actor.getSnapshot().value, 'interrupted')
    assert.equal(resumedTurns.length, 0)

    // Valid .jsonl resumes into executing.running with turns preserved
    actor.send({ type: 'RESUME', resumeSessionFile: '/tmp/s.jsonl', initialTurns: 3, prompt: 'p' })
    assert.deepEqual(actor.getSnapshot().value, { executing: 'running' })
    assert.deepEqual(resumedTurns, [3])

    resolveWorker({ status: 'done', report: 'ok' })
    await waitFor(actor, (s) => s.status === 'done')
    assert.equal(actor.getSnapshot().value, 'done')
  })
})
