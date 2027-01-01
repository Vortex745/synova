import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { createActor, waitFor } from 'xstate'
import {
  createDeleteUndoMachine,
  createDesktopLifecycleMachine,
  type DesktopAcquireResult,
  type DesktopTarget,
} from './session-hub-machine.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('desktopLifecycleMachine', () => {
  it('coalesces interleaved S1 -> S2 -> S1 while acquiring, releases stale routers, and pushes history once', async () => {
    const resolvers: Array<{ target: DesktopTarget; resolve: (r: DesktopAcquireResult) => void }> = []
    const released: string[] = []
    const commits: Array<{ sessionId: string; pushHistory: boolean }> = []
    const machine = createDesktopLifecycleMachine({
      acquire: (target) =>
        new Promise<DesktopAcquireResult>((resolve) => {
          resolvers.push({ target, resolve })
        }),
      isActiveIdle: () => true,
      releaseDesktopHolder: (id) => released.push(id),
      onCommit: ({ sessionId, pushHistory }) => commits.push({ sessionId, pushHistory }),
      onPushCurrentHistory: () => {},
    })

    const actor = createActor(machine)
    actor.start()

    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S1' })
    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S2' })
    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S1' })

    assert.equal(actor.getSnapshot().value, 'acquiring')
    assert.equal(resolvers.length, 1)

    // Matching output S1 settles directly into ready and pushes once
    resolvers[0]!.resolve({ sessionId: 'S1', didSwitch: true })
    await waitFor(actor, (s) => s.matches('ready'))
    assert.deepEqual(commits, [{ sessionId: 'S1', pushHistory: true }])
    assert.deepEqual(released, [])

    // Now test diverging queued target: acquiring S1, user queues S2, S1 resolves -> S1 released, S2 acquired
    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S1' }) // no-op (already pushed)
    assert.equal(resolvers.length, 1)

    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S3' })
    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S2' })
    resolvers[1]!.resolve({ sessionId: 'S3', didSwitch: true })
    await waitFor(actor, () => resolvers.length === 3)
    assert.deepEqual(released, ['S1', 'S3'])
    resolvers[2]!.resolve({ sessionId: 'S2', didSwitch: true })
    await waitFor(actor, (s) => s.matches('ready'))
    assert.equal(actor.getSnapshot().context.activeSessionId, 'S2')
    assert.deepEqual(commits, [
      { sessionId: 'S1', pushHistory: true },
      { sessionId: 'S2', pushHistory: true },
    ])
  })

  it('recovers cleanly from failed acquire on subsequent ENSURE or SWITCH_SESSION', async () => {
    let attempt = 0
    const machine = createDesktopLifecycleMachine({
      acquire: async (target) => {
        attempt += 1
        if (attempt === 1) throw new Error('boom')
        return { sessionId: target.kind === 'resume' ? target.sessionId : 'S-ok', didSwitch: true }
      },
      isActiveIdle: () => true,
      releaseDesktopHolder: () => {},
      onCommit: () => {},
      onPushCurrentHistory: () => {},
    })

    const actor = createActor(machine)
    actor.start()
    actor.send({ type: 'ENSURE' })
    await waitFor(actor, (s) => s.matches('failed'))
    assert.equal(actor.getSnapshot().context.lastError, 'boom')

    actor.send({ type: 'SWITCH_SESSION', sessionId: 'S-recovered' })
    await waitFor(actor, (s) => s.matches('ready'))
    assert.equal(actor.getSnapshot().context.activeSessionId, 'S-recovered')
  })

  it('ignores REBUILD_IF_IDLE while busy or acquiring and lets SWITCH_SESSION win', async () => {
    let idle = false
    const acquires: DesktopTarget[] = []
    const machine = createDesktopLifecycleMachine({
      acquire: async (target) => {
        acquires.push(target)
        return { sessionId: target.kind === 'resume' ? target.sessionId : 'S1', didSwitch: false }
      },
      isActiveIdle: () => idle,
      releaseDesktopHolder: () => {},
      onCommit: () => {},
      onPushCurrentHistory: () => {},
    })

    const actor = createActor(machine)
    actor.start()
    actor.send({ type: 'ENSURE' })
    await waitFor(actor, (s) => s.matches('ready'))

    actor.send({ type: 'REBUILD_IF_IDLE', configRevision: 2 })
    assert.equal(actor.getSnapshot().value, 'ready')
    assert.equal(acquires.length, 1)

    idle = true
    actor.send({ type: 'REBUILD_IF_IDLE', configRevision: 2 })
    await waitFor(actor, (s) => s.matches('ready') && s.context.configRevision === 2)
    assert.equal(acquires.length, 2)
  })
})

describe('deleteUndoMachine', () => {
  const input = {
    id: 's1',
    fileName: 's1.jsonl',
    originalPath: '/a/s1.jsonl',
    stagedPath: '/a/.pending-delete/s1.jsonl',
    wasCurrent: false,
    undoMs: 5000,
  }

  it('restores on UNDO before 5000ms and cancels timer', async () => {
    vi.useFakeTimers()
    const onCommit = vi.fn<() => void>()
    const onRestore = vi.fn<() => void>()
    const actor = createActor(createDeleteUndoMachine({ onCommit, onRestore }), { input })
    actor.start()

    await vi.advanceTimersByTimeAsync(4999)
    actor.send({ type: 'UNDO' })
    assert.equal(actor.getSnapshot().value, 'restored')
    assert.equal(onRestore.mock.calls.length, 1)

    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(onCommit.mock.calls.length, 0)
  })

  it('auto-commits at 5000ms and makes repeated FLUSH idempotent', async () => {
    vi.useFakeTimers()
    const commits: boolean[] = []
    const actorA = createActor(
      createDeleteUndoMachine({ onCommit: (_in, sync) => commits.push(sync), onRestore: () => {} }),
      { input }
    )
    actorA.start()
    await vi.advanceTimersByTimeAsync(5000)
    assert.equal(actorA.getSnapshot().value, 'committed')
    assert.deepEqual(commits, [false])

    commits.length = 0
    const actorB = createActor(
      createDeleteUndoMachine({ onCommit: (_in, sync) => commits.push(sync), onRestore: () => {} }),
      { input }
    )
    actorB.start()
    actorB.send({ type: 'FLUSH' })
    actorB.send({ type: 'FLUSH' })
    assert.equal(actorB.getSnapshot().value, 'committed')
    assert.deepEqual(commits, [true])
  })
})

describe('desktopLifecycleMachine switch cancelPending sync', () => {
  it('passes cancelPending intent to beforeReleaseDesktop on direct and queued switch targets', async () => {
    const resolvers: Array<{ target: DesktopTarget; resolve: (r: DesktopAcquireResult) => void }> = []
    const hookCalls: Array<{ sessionId: string; cancelPending: boolean }> = []
    const machine = createDesktopLifecycleMachine({
      acquire: (target) =>
        new Promise<DesktopAcquireResult>((resolve) => {
          resolvers.push({ target, resolve })
        }),
      isActiveIdle: () => true,
      releaseDesktopHolder: () => {},
      beforeReleaseDesktop: (sessionId, cancelPending) => {
        hookCalls.push({ sessionId, cancelPending })
      },
      onCommit: () => {},
      onPushCurrentHistory: () => {},
    })
    const actor = createActor(machine).start()

    actor.send({ type: 'ENSURE' })
    resolvers[0]!.resolve({ sessionId: 'INIT', didSwitch: false })
    await waitFor(actor, (s) => s.matches('ready'))

    actor.send({ type: 'SWITCH_SESSION', sessionId: 'A', cancelPending: true } as never)
    assert.deepEqual(hookCalls, [{ sessionId: 'INIT', cancelPending: true }])

    actor.send({ type: 'SWITCH_SESSION', sessionId: 'B', cancelPending: true } as never)
    resolvers[1]!.resolve({ sessionId: 'A', didSwitch: true })
    await waitFor(actor, () => resolvers.length === 3)
    assert.deepEqual(hookCalls.at(-1), { sessionId: 'A', cancelPending: true })
    resolvers[2]!.resolve({ sessionId: 'B', didSwitch: true })
    await waitFor(actor, (s) => s.matches('ready'))
  })
})
