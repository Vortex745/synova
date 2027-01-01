import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { createActor, createMachine } from 'xstate'
import { createStateInspector, formatStateValue } from './inspector.ts'

function makeToggleMachine() {
  return createMachine({
    id: 'toggle',
    initial: 'off',
    states: {
      off: { on: { FLIP: 'on' } },
      on: { on: { FLIP: 'off' } },
    },
  })
}

describe('state inspector', () => {
  it('formats parallel and nested snapshot values compactly', () => {
    assert.equal(formatStateValue('idle'), 'idle')
    assert.equal(
      formatStateValue({ active: { run: 'streaming', compaction: 'compacting' } }),
      'active(run=streaming,compaction=compacting)'
    )
    assert.equal(formatStateValue({}), '')
    assert.equal(formatStateValue(null), '')
  })

  it('retains only the latest 200 transitions per actor in chronological order', () => {
    let tick = 1_000
    const inspector = createStateInspector({
      traceEnabled: false,
      now: () => tick++,
    })
    const actor = createActor(makeToggleMachine(), { id: 'ring-test', inspect: inspector.inspect })
    actor.start()
    for (let i = 0; i < 250; i++) {
      actor.send({ type: 'FLIP' })
    }
    actor.stop()

    const history = inspector.getHistory('ring-test')
    assert.equal(history.length, 200)
    // First retained transition is index 50 (0-based): off -> on (timestamp 1050)
    assert.equal(history[0]?.timestamp, 1_050)
    assert.equal(history[0]?.fromState, 'off')
    assert.equal(history[0]?.toState, 'on')
    // Last transition is index 249: on -> off (timestamp 1249)
    assert.equal(history[199]?.timestamp, 1_249)
    assert.equal(history[199]?.fromState, 'on')
    assert.equal(history[199]?.toState, 'off')
  })

  it('never logs sensitive event payloads or context fields when traceEnabled is true', () => {
    const debug = vi.fn<(...params: unknown[]) => void>()
    const inspector = createStateInspector({
      traceEnabled: true,
      logger: {
        debug,
        info: vi.fn<(...params: unknown[]) => void>(),
        warn: vi.fn<(...params: unknown[]) => void>(),
        error: vi.fn<(...params: unknown[]) => void>(),
      },
    })
    const machine = createMachine({
      id: 'secret-flow',
      initial: 'idle',
      context: { apiKey: 'sk-ctx-secret', token: 'tok-ctx', prompt: 'private-ctx' },
      states: {
        idle: { on: { GO: 'running' } },
        running: { on: { DONE: 'idle' } },
      },
    })
    const actor = createActor(machine, { id: 'sec-1', inspect: inspector.inspect })
    actor.start()
    actor.send({
      type: 'GO',
      apiKey: 'sk-secret',
      token: 'tok',
      prompt: 'private',
    })
    actor.stop()

    assert.equal(debug.mock.calls.length, 1)
    const logged = JSON.stringify(debug.mock.calls)
    for (const secret of ['sk-secret', 'tok', 'private', 'sk-ctx-secret', 'tok-ctx', 'private-ctx']) {
      assert.equal(logged.includes(secret), false, `log must not leak ${secret}`)
    }
    const history = JSON.stringify(inspector.getHistory('sec-1'))
    assert.equal(history.includes('sk-secret'), false)
    assert.equal(history.includes('private'), false)
  })

  it('does not call logger.debug when traceEnabled is false and ignores self-transitions with same state value', () => {
    const debug = vi.fn<(...params: unknown[]) => void>()
    const inspector = createStateInspector({
      traceEnabled: false,
      logger: {
        debug,
        info: vi.fn<(...params: unknown[]) => void>(),
        warn: vi.fn<(...params: unknown[]) => void>(),
        error: vi.fn<(...params: unknown[]) => void>(),
      },
    })
    const machine = createMachine({
      id: 'noop-test',
      initial: 'idle',
      states: {
        idle: {
          on: {
            PING: { actions: () => {} },
            GO: 'done',
          },
        },
        done: { type: 'final' },
      },
    })
    const actor = createActor(machine, { id: 'quiet-1', inspect: inspector.inspect })
    actor.start()
    actor.send({ type: 'PING' })
    actor.send({ type: 'GO' })
    actor.stop()

    assert.equal(debug.mock.calls.length, 0)
    const history = inspector.getHistory('quiet-1')
    assert.equal(history.length, 1)
    assert.equal(history[0]?.eventType, 'GO')
  })

  it('clears actor history and removes id from listActorIds', () => {
    const inspector = createStateInspector({ traceEnabled: false })
    const actor = createActor(makeToggleMachine(), { id: 'cleanup-1', inspect: inspector.inspect })
    actor.start()
    actor.send({ type: 'FLIP' })
    actor.stop()

    assert.deepEqual(inspector.listActorIds(), ['cleanup-1'])
    inspector.clearActor('cleanup-1')
    assert.deepEqual(inspector.listActorIds(), [])
    assert.deepEqual(inspector.getHistory('cleanup-1'), [])
  })
})
