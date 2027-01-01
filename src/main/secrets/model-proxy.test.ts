import { afterEach, describe, expect, test } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createModelProxy, type ModelProxy } from './model-proxy.ts'

const servers: Server[] = []
const proxies: ModelProxy[] = []

afterEach(async () => {
  while (proxies.length > 0) await proxies.pop()!.close()
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

describe('ModelProxy', () => {
  test('injects real API key, streams SSE, rejects missing/revoked tokens, and scrubs upstream error secrets', async () => {
    let seenAuth = ''
    let seenPath = ''
    const upstream = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '')
      seenPath = req.url ?? ''
      if (seenPath.endsWith('/sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: {"chunk":1}\n\n')
        setTimeout(() => {
          res.write('data: {"chunk":2}\n\n')
          res.end('data: [DONE]\n\n')
        }, 20)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    servers.push(upstream)
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const addr = upstream.address() as { port: number }

    const proxy = createModelProxy()
    proxies.push(proxy)
    await proxy.start()

    const lease = proxy.issueLease({
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: 'sk-real-super-secret',
    })
    expect(lease.token).not.toContain('sk-real-super-secret')
    expect(proxy.activeLeaseCount()).toBe(1)

    const unauthRes = await fetch(`${lease.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })
    expect(unauthRes.status).toBe(401)

    const sseRes = await fetch(`${lease.baseUrl}/sse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lease.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'x' }),
    })
    expect(sseRes.status).toBe(200)
    expect(seenAuth).toBe('Bearer sk-real-super-secret')
    expect(seenPath).toBe('/v1/sse')
    const sseText = await sseRes.text()
    expect(sseText).toContain('"chunk":1')
    expect(sseText).toContain('"chunk":2')

    lease.revoke()
    expect(proxy.activeLeaseCount()).toBe(0)
    const revokedRes = await fetch(`${lease.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lease.token}` },
      body: '{}',
    })
    expect(revokedRes.status).toBe(401)
  })

  test('scrubs real API key from upstream error messages', async () => {
    const proxy = createModelProxy({
      fetchImpl: async () => {
        throw new Error('upstream failed with Bearer sk-ultra-secret-12345')
      },
    })
    proxies.push(proxy)
    await proxy.start()

    const lease = proxy.issueLease({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ultra-secret-12345' })
    const res = await fetch(`${lease.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lease.token}` },
      body: '{}',
    })
    expect(res.status).toBe(502)
    const text = await res.text()
    expect(text).not.toContain('sk-ultra-secret-12345')
    expect(text).toContain('***')
  })
})
