import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { createActor } from 'xstate'
import {
  createRouterLoopMachine,
  type BufferedItem,
  type CompleteIdsPayload,
  type ErrorIdsPayload,
  type SavePauseCheckpointPayload,
  type StartRunPayload,
} from './router-machine.ts'

function makeHarness() {
  const started: StartRunPayload[] = []
  const completed: CompleteIdsPayload[] = []
  const errored: ErrorIdsPayload[] = []
  const notices: string[] = []
  const closedThinking: string[] = []
  const checkpoints: SavePauseCheckpointPayload[] = []
  const compactionEvents: Array<{ phase: 'start' | 'end'; seq: number | null; tokensBefore?: number; error?: string }> =
    []
  const onCloseActiveTools = vi.fn<() => void>()
  const onSettledIdle = vi.fn<() => void>()
  const onDisposeResources = vi.fn<() => void>()

  const machine = createRouterLoopMachine({
    onStartRun: (p) => started.push(p),
    onCompleteIds: (p) => completed.push(p),
    onErrorIds: (p) => errored.push(p),
    onEmitNotice: (m) => notices.push(m),
    onCloseThinking: (k) => closedThinking.push(k),
    onCloseActiveTools,
    onSavePauseCheckpoint: (p) => checkpoints.push(p),
    onSettledIdle,
    onEmitCompactionStart: (seq) => compactionEvents.push({ phase: 'start', seq }),
    onEmitCompactionEnd: (p) => compactionEvents.push({ phase: 'end', ...p }),
    onDisposeResources,
  })
  const actor = createActor(machine)
  actor.start()
  return {
    actor,
    started,
    completed,
    errored,
    notices,
    closedThinking,
    checkpoints,
    compactionEvents,
    onCloseActiveTools,
    onSettledIdle,
    onDisposeResources,
  }
}

const item = (id: string, text = id): BufferedItem => ({ id, text })

describe('routerLoopMachine', () => {
  it('handles idle SEND -> MESSAGE_END_STOP -> AGENT_SETTLED -> idle', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1', 'hello') })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'streaming', compaction: 'idle' } })
    assert.deepEqual(
      h.started.map((s) => s.items.map((i) => i.id)),
      [['m1']]
    )

    h.actor.send({ type: 'MESSAGE_END_STOP' })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'awaitingSettle', compaction: 'idle' } })
    assert.deepEqual(h.completed, [{ ids: ['m1'], stopReason: 'stop' }])

    h.actor.send({ type: 'AGENT_SETTLED' })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'idle', compaction: 'idle' } })
    assert.equal(h.onSettledIdle.mock.calls.length, 1)
    assert.equal(h.onCloseActiveTools.mock.calls.length, 1)
  })

  it('batches 3 sends during streaming and pumps them synchronously on AGENT_SETTLED', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'SEND', item: item('m2') })
    h.actor.send({ type: 'SEND', item: item('m3') })
    h.actor.send({ type: 'SEND', item: item('m4') })
    assert.equal(h.started.length, 1)
    assert.deepEqual(
      h.actor.getSnapshot().context.pendingBuffer.map((i) => i.id),
      ['m2', 'm3', 'm4']
    )

    h.actor.send({ type: 'MESSAGE_END_STOP' })
    h.actor.send({ type: 'AGENT_SETTLED' })

    // No idle gap: pumped directly into streaming with one merged startRun
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'streaming', compaction: 'idle' } })
    assert.equal(h.started.length, 2)
    assert.deepEqual(
      h.started[1]?.items.map((i) => i.id),
      ['m2', 'm3', 'm4']
    )
    assert.equal(h.actor.getSnapshot().context.pendingBuffer.length, 0)
    assert.equal(h.onSettledIdle.mock.calls.length, 0)
  })

  it('waits while compacting on AGENT_SETTLED and pumps synchronously on COMPACTION_END', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'COMPACTION_START', seq: 7 })
    h.actor.send({ type: 'SEND', item: item('m2') })
    h.actor.send({ type: 'AGENT_SETTLED' })

    // run is idle while compaction is still compacting; m2 stays buffered
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'idle', compaction: 'compacting' } })
    assert.equal(h.started.length, 1)

    h.actor.send({ type: 'COMPACTION_END', tokensBefore: 12000 })
    // Synchronously raised PUMP transitions run to streaming in the same step
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'streaming', compaction: 'idle' } })
    assert.equal(h.started.length, 2)
    assert.deepEqual(
      h.started[1]?.items.map((i) => i.id),
      ['m2']
    )
    assert.deepEqual(h.compactionEvents, [
      { phase: 'start', seq: 7 },
      { phase: 'end', seq: 7, tokensBefore: 12000, error: undefined },
    ])
  })

  it('Finding #1 regression: ignores FAIL_RUN after DISPOSE so zero terminal or notice events fire', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'SEND', item: item('m2') })
    h.actor.send({ type: 'SEND', item: item('m3') })
    h.actor.send({ type: 'COMPACTION_START', seq: 1 })
    h.actor.send({ type: 'DISPOSE' })

    assert.equal(h.actor.getSnapshot().value, 'disposed')
    assert.equal(h.onDisposeResources.mock.calls.length, 1)

    // Late microtask promise rejection arrives after dispose
    h.actor.send({ type: 'FAIL_RUN', message: 'late stream error' })
    assert.equal(h.completed.length, 0)
    assert.equal(h.errored.length, 0)
    assert.equal(h.notices.length, 0)
    assert.equal(h.onCloseActiveTools.mock.calls.length, 0)
  })

  it('records stoppedDuring=tool and closes active tools and thinking when STOP_RUN interrupts toolExecuting', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'THINKING_START', key: 'm1:0' })
    h.actor.send({ type: 'TOOL_EXEC_START' })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'toolExecuting', compaction: 'idle' } })

    h.actor.send({ type: 'STOP_RUN' })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'stopping', compaction: 'idle' } })

    h.actor.send({ type: 'AGENT_SETTLED' })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'idle', compaction: 'idle' } })
    assert.equal(h.onCloseActiveTools.mock.calls.length, 1)
    assert.deepEqual(h.closedThinking, ['m1:0'])
    assert.deepEqual(h.completed, [{ ids: ['m1'], stopReason: 'aborted' }])
    assert.deepEqual(h.checkpoints, [{ stoppedDuring: 'tool', partialChars: 0 }])
  })

  it('guarantees NoDoubleFinal across duplicate terminal events', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'MESSAGE_END_STOP' })
    h.actor.send({ type: 'MESSAGE_END_STOP' })
    h.actor.send({ type: 'MESSAGE_END_ERROR', message: 'duplicate err' })
    h.actor.send({ type: 'AGENT_SETTLED' })

    assert.equal(h.completed.length, 1)
    assert.equal(h.errored.length, 0)
    assert.equal(h.actor.getSnapshot().context.doneIds.has('m1'), true)
  })

  it('FAIL_RUN errors currentIds, completes pendingBuffer, and recovers for next SEND', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: item('m1') })
    h.actor.send({ type: 'SEND', item: item('m2') })
    h.actor.send({ type: 'FAIL_RUN', message: 'boom' })

    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'idle', compaction: 'idle' } })
    assert.deepEqual(h.errored, [{ allIds: ['m1'], freshIds: ['m1'], message: 'boom' }])
    assert.deepEqual(h.completed, [{ ids: ['m2'], stopReason: 'stop' }])
    assert.equal(h.actor.getSnapshot().context.pendingBuffer.length, 0)

    h.actor.send({ type: 'SEND', item: item('m3') })
    assert.deepEqual(h.actor.getSnapshot().value, { active: { run: 'streaming', compaction: 'idle' } })
    assert.deepEqual(
      h.started[1]?.items.map((i) => i.id),
      ['m3']
    )
  })
})
