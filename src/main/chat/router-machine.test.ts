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

  it('FAIL_RUN errors only currentIds, keeps remaining buffer, and pumps it in order', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: { id: 'm1', text: 'm1', source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'm2', text: 'm2', source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'm3', text: 'm3', source: 'desktop' } })
    h.actor.send({ type: 'FAIL_RUN', message: 'boom' })

    assert.deepEqual(h.errored, [{ allIds: ['m1'], freshIds: ['m1'], message: 'boom' }])
    assert.deepEqual(h.completed, [], 'buffered follow-ups must never be completed as if answered on failure')
    assert.deepEqual(
      h.started.map((s) => s.items.map((i) => i.id)),
      [['m1'], ['m2']],
      'FAIL_RUN immediately continues with next queued batch instead of dropping it'
    )
    assert.deepEqual(
      h.actor.getSnapshot().context.pendingBuffer.map((i) => i.id),
      ['m3']
    )
    assert.equal(h.actor.getSnapshot().context.doneIds.has('m2'), false)

    h.actor.send({ type: 'MESSAGE_END_STOP' })
    h.actor.send({ type: 'AGENT_SETTLED' })
    assert.deepEqual(
      h.started[2]?.items.map((i) => i.id),
      ['m3']
    )
    assert.equal(h.actor.getSnapshot().context.pendingBuffer.length, 0)
  })

  it('desktop source items pump strictly one by one in FIFO order with their own images', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: { id: 'a', text: 'A', source: 'desktop' } })
    const img = { type: 'image', data: 'AAAA', mimeType: 'image/png' } as never
    h.actor.send({ type: 'SEND', item: { id: 'b', text: 'B', images: [img], source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'c', text: 'C', source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'd', text: 'D', source: 'desktop' } })

    for (let step = 0; step < 4; step += 1) {
      assert.deepEqual(
        h.started.map((s) => s.items.map((i) => i.id)),
        step === 0 ? [['a']] : ['a', 'b', 'c', 'd'].slice(0, step + 1).map((x) => [x]),
        'each desktop turn must run separately in send order'
      )
      h.actor.send({ type: 'MESSAGE_END_STOP' })
      h.actor.send({ type: 'AGENT_SETTLED' })
    }
    assert.deepEqual(
      h.started[1]?.items.map((i) => i.id),
      ['b']
    )
    assert.equal(h.started[1]?.items[0]?.images?.length, 1, 'images stay attached to their own item')
    assert.equal(h.started[2]?.items[0]?.images, undefined)
    assert.equal(h.actor.getSnapshot().context.pendingBuffer.length, 0)
  })

  it('non-desktop items merge only with contiguous same-source items and never cross sources', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: { id: 'd0', text: 'd0', source: 'desktop' } })
    const seq: Array<[string, string | undefined]> = [
      ['q1', 'qq'],
      ['q2', 'qq'],
      ['d1', 'desktop'],
      ['q3', 'qq'],
      ['w1', 'wechat'],
      ['w2', 'wechat'],
    ]
    for (const [id, source] of seq) {
      h.actor.send({ type: 'SEND', item: { id, text: id, source } as BufferedItem })
    }
    for (let step = 0; step < 6; step += 1) {
      h.actor.send({ type: 'MESSAGE_END_STOP' })
      h.actor.send({ type: 'AGENT_SETTLED' })
    }
    assert.deepEqual(
      h.started.map((s) => s.items.map((i) => i.id)),
      [['d0'], ['q1', 'q2'], ['d1'], ['q3'], ['w1', 'w2']]
    )
  })

  it('CANCEL_PENDING with source filter removes only matching waiting items and aborts their ids once', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: { id: 'cur', text: 'cur', source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'db1', text: 'db1', source: 'desktop' } })
    h.actor.send({ type: 'SEND', item: { id: 'qq1', text: 'qq1', source: 'qq' } })
    h.actor.send({ type: 'SEND', item: { id: 'db2', text: 'db2', source: 'desktop' } })

    h.actor.send({ type: 'CANCEL_PENDING', source: 'desktop' } as never)
    assert.deepEqual(
      h.actor.getSnapshot().context.pendingBuffer.map((i) => i.id),
      ['qq1']
    )
    assert.deepEqual(h.completed, [{ ids: ['db1', 'db2'], stopReason: 'aborted' }])
    assert.equal(h.actor.getSnapshot().context.doneIds.has('db1'), true)
    assert.equal(h.actor.getSnapshot().context.doneIds.has('qq1'), false)
    assert.equal(
      h.actor.getSnapshot().context.currentIds.includes('cur'),
      true,
      'in-flight answer is not cancelled by CANCEL_PENDING'
    )

    h.actor.send({ type: 'MESSAGE_END_STOP' })
    h.actor.send({ type: 'AGENT_SETTLED' })
    assert.deepEqual(
      h.started.at(-1)?.items.map((i) => i.id),
      ['qq1']
    )
    assert.equal(
      h.completed.filter((c) => c.ids.some((id) => id === 'db1' || id === 'db2')).length,
      1,
      'cancelled ids are never finalized a second time'
    )
  })

  it('FAIL_RUN during compaction keeps remaining messages and pumps them after COMPACTION_END', () => {
    const h = makeHarness()
    h.actor.send({ type: 'SEND', item: { id: 'm1', text: 'm1', source: 'desktop' } })
    h.actor.send({ type: 'COMPACTION_START', seq: 3 })
    h.actor.send({ type: 'SEND', item: { id: 'm2', text: 'm2', source: 'desktop' } })
    h.actor.send({ type: 'FAIL_RUN', message: 'compact race' })

    assert.deepEqual(h.completed, [])
    assert.deepEqual(
      h.errored.map((e) => e.allIds),
      [['m1']]
    )
    assert.deepEqual(
      h.actor.getSnapshot().context.pendingBuffer.map((i) => i.id),
      ['m2']
    )
    assert.equal(h.started.length, 1, 'must not start a new prompt while compaction is still running')

    h.actor.send({ type: 'COMPACTION_END', tokensBefore: 5000 })
    assert.deepEqual(
      h.started[1]?.items.map((i) => i.id),
      ['m2']
    )
  })
})
