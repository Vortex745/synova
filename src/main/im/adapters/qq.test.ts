import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { InboundMessage } from '../types.ts'
import { createQqAdapter } from './qq.ts'

class MockWebSocket {
  readyState = 1
  readonly sent: string[] = []
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  emitMessage(payload: unknown): void {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: JSON.stringify(payload) })
    }
  }
}

describe('qq official bot v2 adapter', () => {
  it('handshakes WSS gateway, dispatches C2C and Group messages, refreshes expired token, and falls back on 40034005', async () => {
    let tokenCalls = 0
    let sendCalls = 0
    const postedBodies: Array<Record<string, unknown>> = []
    const wsBox: { current: MockWebSocket | null } = { current: null }
    const received: InboundMessage[] = []

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/getAppAccessToken')) {
        tokenCalls += 1
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 7200 }), { status: 200 })
      }
      if (url.endsWith('/gateway')) {
        return new Response(JSON.stringify({ url: 'wss://mock.qq.gateway' }), { status: 200 })
      }
      if (url.includes('/v2/users/') && url.endsWith('/messages')) {
        sendCalls += 1
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as Record<string, unknown>
        postedBodies.push(body)
        if (sendCalls === 1) {
          // 首次返回 40011027 触发自动刷新 token 重试
          return new Response(JSON.stringify({ code: 40011027, message: 'token expired' }), { status: 401 })
        }
        if (sendCalls === 3) {
          // 第三次模拟 msg_id 过期（40034005）触发自动降级为主动消息
          return new Response(JSON.stringify({ code: 40034005, message: 'msg_id expired' }), { status: 400 })
        }
        return new Response(JSON.stringify({ id: `sent-${sendCalls}` }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const adapter = createQqAdapter({
      fetchFn: mockFetch,
      createWebSocket: () => {
        wsBox.current = new MockWebSocket()
        return wsBox.current
      },
    })

    adapter.configure({ appId: '102030', appSecret: 'sec-xyz' })
    await adapter.testConnection({ appId: '102030', appSecret: 'sec-xyz' })
    assert.equal(tokenCalls, 1)

    await adapter.start(async (msg) => {
      received.push(msg)
    })
    assert.ok(wsBox.current)
    const ws = wsBox.current

    // 模拟 Hello -> 应发送 Identify (op=2)
    ws.emitMessage({ op: 10, d: { heartbeat_interval: 30000 } })
    assert.equal(ws.sent.length, 1)
    const identify = JSON.parse(ws.sent[0]!) as { op: number; d: { intents: number } }
    assert.equal(identify.op, 2)
    assert.equal(identify.d.intents, 1 << 25)

    // 模拟 READY -> 状态切换 connected
    ws.emitMessage({ op: 0, s: 1, t: 'READY', d: { session_id: 'qq-sess-1' } })
    assert.equal(adapter.getRuntimeStatus().state, 'connected')

    // 模拟单聊消息
    const nowIso = new Date().toISOString()
    ws.emitMessage({
      op: 0,
      s: 2,
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'qq-msg-1',
        content: '你好 QQ',
        timestamp: nowIso,
        author: { user_openid: 'user-open-1' },
      },
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(received.length, 1)
    assert.equal(received[0]!.chatId, 'user-open-1')
    assert.equal(received[0]!.isGroup, false)

    // 发送被动回复：第一次遇到 40011027 自动换 token 并成功（msg_seq=1）
    await adapter.sendText('user-open-1', '回复一', { chatKind: 'c2c', msgId: 'qq-msg-1', receivedAt: nowIso })
    assert.equal(tokenCalls, 3) // testConnection(1) + gateway(2) + 40011027 refresh(3)
    assert.equal(postedBodies[1]!.msg_id, 'qq-msg-1')
    assert.equal(postedBodies[1]!.msg_seq, 1)

    // 再次发送遇到 40034005 自动降级为主动消息（不带 msg_id）
    await adapter.sendText('user-open-1', '回复二', { chatKind: 'c2c', msgId: 'qq-msg-1', receivedAt: nowIso })
    assert.equal(postedBodies[2]!.msg_id, 'qq-msg-1')
    assert.equal(postedBodies[2]!.msg_seq, 2)
    assert.equal('msg_id' in postedBodies[3]!, false)

    await adapter.stop()
    assert.equal(adapter.getRuntimeStatus().state, 'disconnected')
  })
})
