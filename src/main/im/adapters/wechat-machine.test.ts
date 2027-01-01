import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { createActor } from 'xstate'
import { createWechatMachine, projectWechatLoginState, projectWechatRuntimeStatus } from './wechat-machine.ts'

describe('wechatMachine', () => {
  it('runs idle -> requesting -> qrReady -> scanned -> verifyCodeRequired -> confirmed -> connected', () => {
    let cleanupCount = 0
    const machine = createWechatMachine({
      onRunQrLogin: () => () => {
        cleanupCount += 1
      },
      onSessionExpired: vi.fn<() => void>(),
      onStopBot: vi.fn<() => void>(),
      onLogout: vi.fn<() => void>(),
    })
    const actor = createActor(machine)
    actor.start()

    actor.send({ type: 'START_QR_LOGIN' })
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'requesting')
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).state, 'connecting')

    actor.send({ type: 'QR_URL_READY', qrUrl: 'https://wx.qr/1' })
    assert.deepEqual(projectWechatLoginState(actor.getSnapshot()), {
      phase: 'qr_ready',
      qrUrl: 'https://wx.qr/1',
      message: '请使用手机微信扫描二维码',
    })

    actor.send({ type: 'QR_SCANNED' })
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'scanned')
    assert.equal(projectWechatLoginState(actor.getSnapshot()).qrUrl, 'https://wx.qr/1')

    actor.send({ type: 'VERIFY_CODE_NEEDED', isRetry: false })
    const verifyView = projectWechatLoginState(actor.getSnapshot())
    assert.equal(verifyView.phase, 'verify_code_required')
    assert.equal(verifyView.isRetry, false)

    actor.send({ type: 'QR_CONFIRMED', accountId: 'acc-1', userId: 'wx-user' })
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'confirmed')
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).configured, true)
    assert.equal(cleanupCount, 1)

    actor.send({ type: 'POLL_STARTED' })
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).state, 'connected')
    actor.stop()
  })

  it('atomically transitions both connection and qrLogin on SESSION_EXPIRED', () => {
    const onSessionExpired = vi.fn<() => void>()
    const machine = createWechatMachine({
      onRunQrLogin: () => () => {},
      onSessionExpired,
      onStopBot: vi.fn<() => void>(),
      onLogout: vi.fn<() => void>(),
    })
    const actor = createActor(machine)
    actor.start()

    actor.send({ type: 'START', hasCredentials: true, accountId: 'a', userId: 'u' })
    actor.send({ type: 'POLL_STARTED' })
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).state, 'connected')

    actor.send({ type: 'SESSION_EXPIRED' })
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).state, 'relogin_required')
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'expired')
    assert.equal(onSessionExpired.mock.calls.length, 1)
    actor.stop()
  })

  it('aborts active QR login driver when STOP or LOGOUT occurs during verifyCodeRequired', () => {
    let cleanups = 0
    const onStopBot = vi.fn<() => void>()
    const onLogout = vi.fn<() => void>()
    const machine = createWechatMachine({
      onRunQrLogin: () => () => {
        cleanups += 1
      },
      onSessionExpired: vi.fn<() => void>(),
      onStopBot,
      onLogout,
    })
    const actor = createActor(machine)
    actor.start()

    actor.send({ type: 'START_QR_LOGIN' })
    actor.send({ type: 'VERIFY_CODE_NEEDED', isRetry: true })
    actor.send({ type: 'STOP' })
    assert.equal(cleanups, 1)
    assert.equal(onStopBot.mock.calls.length, 1)
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'idle')
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).state, 'disconnected')

    actor.send({ type: 'START_QR_LOGIN' })
    actor.send({ type: 'VERIFY_CODE_NEEDED', isRetry: false })
    actor.send({ type: 'LOGOUT' })
    assert.equal(cleanups, 2)
    assert.equal(onLogout.mock.calls.length, 1)
    assert.equal(projectWechatLoginState(actor.getSnapshot()).phase, 'idle')
    assert.equal(projectWechatRuntimeStatus(actor.getSnapshot()).configured, false)
    actor.stop()
  })
})
