import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { createActor, waitFor } from 'xstate'
import { computeQqReconnectDelayMs, createQqMachine, projectQqRuntimeStatus } from './qq-machine.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('qqMachine', () => {
  it('applies exponential backoff capped at 30000ms and cancels timer on STOP', async () => {
    vi.useFakeTimers()
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6].map((a) => computeQqReconnectDelayMs(a)),
      [1000, 2000, 4000, 8000, 16000, 30000, 30000]
    )

    let fetchCount = 0
    const machine = createQqMachine({
      fetchGateway: async () => {
        fetchCount += 1
        throw new Error('network down')
      },
      openSocket: () => () => {},
      startHeartbeat: () => () => {},
    })
    const actor = createActor(machine)
    actor.start()
    actor.send({ type: 'CONFIGURE', appId: '1', appSecret: 'sec' })
    actor.send({ type: 'START' })

    await vi.advanceTimersByTimeAsync(0)
    assert.equal(fetchCount, 1)
    assert.equal(actor.getSnapshot().value, 'backoffWait')
    assert.equal(projectQqRuntimeStatus(actor.getSnapshot()).state, 'connecting')

    await vi.advanceTimersByTimeAsync(999)
    assert.equal(fetchCount, 1)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(fetchCount, 2)
    assert.equal(actor.getSnapshot().value, 'backoffWait')

    await vi.advanceTimersByTimeAsync(2000)
    assert.equal(fetchCount, 3)

    // STOP during backoffWait immediately cancels pending retry
    actor.send({ type: 'STOP' })
    assert.equal(actor.getSnapshot().value, 'disconnected')
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(fetchCount, 3)
    actor.stop()
  })

  it('preserves sessionId/lastSeq on OP7 reconnect and clears them on OP9 invalid session', async () => {
    const seenOpenArgs: Array<{ sessionId: string | null; lastSeq: number | null }> = []
    let socketClosed = 0
    let heartbeatStopped = 0
    const machine = createQqMachine({
      fetchGateway: async () => ({ gatewayUrl: 'wss://mock.qq' }),
      openSocket: ({ sessionId, lastSeq }) => {
        seenOpenArgs.push({ sessionId, lastSeq })
        return () => {
          socketClosed += 1
        }
      },
      startHeartbeat: () => () => {
        heartbeatStopped += 1
      },
    })
    vi.useFakeTimers()
    const actor = createActor(machine)
    actor.start()
    actor.send({ type: 'CONFIGURE', appId: '100', appSecret: 'secret' })
    actor.send({ type: 'START' })
    await vi.advanceTimersByTimeAsync(0)

    actor.send({ type: 'GATEWAY_HELLO', heartbeatIntervalMs: 30_000 })
    actor.send({ type: 'GATEWAY_SEQ', seq: 42 })
    actor.send({ type: 'GATEWAY_READY', sessionId: 'sess-a' })
    assert.deepEqual(actor.getSnapshot().value, { online: 'connected' })
    assert.equal(projectQqRuntimeStatus(actor.getSnapshot()).state, 'connected')

    // OP7 keeps sessionId and lastSeq for RESUME
    actor.send({ type: 'GATEWAY_OP7_RECONNECT' })
    assert.equal(socketClosed, 1)
    assert.equal(heartbeatStopped, 1)
    await vi.advanceTimersByTimeAsync(1000)
    assert.deepEqual(seenOpenArgs.at(-1), { sessionId: 'sess-a', lastSeq: 42 })

    // OP9 clears sessionId and lastSeq for fresh IDENTIFY
    actor.send({ type: 'GATEWAY_OP9_INVALID_SESSION' })
    assert.equal(actor.getSnapshot().context.sessionId, null)
    assert.equal(actor.getSnapshot().context.lastSeq, null)
    await vi.advanceTimersByTimeAsync(2000)
    assert.deepEqual(seenOpenArgs.at(-1), { sessionId: null, lastSeq: null })
    actor.stop()
  })

  it('rejects START without credentials and cleans up sockets/timers when stopped in every active phase', async () => {
    let socketCleanups = 0
    let heartbeatCleanups = 0
    let resolveGateway!: (v: { gatewayUrl: string }) => void
    const machine = createQqMachine({
      fetchGateway: () =>
        new Promise((resolve) => {
          resolveGateway = resolve
        }),
      openSocket: () => () => {
        socketCleanups += 1
      },
      startHeartbeat: () => () => {
        heartbeatCleanups += 1
      },
    })
    const actor = createActor(machine)
    actor.start()

    actor.send({ type: 'START' })
    assert.equal(actor.getSnapshot().value, 'disconnected')
    assert.equal(actor.getSnapshot().context.error, '尚未配置 QQ 机器人 AppID/AppSecret')

    // Stop while fetchingGateway ignores late gateway resolution
    actor.send({ type: 'CONFIGURE', appId: '1', appSecret: 'sec' })
    actor.send({ type: 'START' })
    assert.equal(actor.getSnapshot().value, 'fetchingGateway')
    actor.send({ type: 'STOP' })
    resolveGateway({ gatewayUrl: 'wss://stale' })
    await Promise.resolve()
    assert.equal(actor.getSnapshot().value, 'disconnected')
    assert.equal(socketCleanups, 0)

    // Stop while handshaking cleans up socket
    actor.send({ type: 'START' })
    resolveGateway({ gatewayUrl: 'wss://live' })
    await waitFor(actor, (s) => s.matches({ online: 'handshaking' }))
    assert.deepEqual(actor.getSnapshot().value, { online: 'handshaking' })
    actor.send({ type: 'STOP' })
    assert.equal(socketCleanups, 1)

    // Stop while connected cleans up both socket and heartbeat
    actor.send({ type: 'START' })
    resolveGateway({ gatewayUrl: 'wss://live2' })
    await waitFor(actor, (s) => s.matches({ online: 'handshaking' }))
    actor.send({ type: 'GATEWAY_READY', sessionId: 's2' })
    assert.deepEqual(actor.getSnapshot().value, { online: 'connected' })
    actor.send({ type: 'STOP' })
    assert.equal(socketCleanups, 2)
    assert.equal(heartbeatCleanups, 1)
    actor.stop()
  })
})
