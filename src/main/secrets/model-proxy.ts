import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

export interface ProxyTarget {
  baseUrl: string
  apiKey: string
}

export interface ProxyTokenLease {
  readonly token: string
  readonly baseUrl: string
  readonly revoke: () => void
}

export interface ModelProxy {
  start(): Promise<void>
  issueLease(target: ProxyTarget): ProxyTokenLease
  activeLeaseCount(): number
  close(): Promise<void>
}

function scrubSecret(text: string, secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length < 4) return text
  return text.split(trimmed).join('***')
}

function normalizeUpstreamBase(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || undefined
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function buildUpstreamUrl(baseUrl: string, reqUrl: string): string {
  const base = normalizeUpstreamBase(baseUrl)
  const rawPath = reqUrl || '/'
  const stripped = rawPath.startsWith('/v1/') ? rawPath.slice(3) : rawPath === '/v1' ? '' : rawPath
  if (!stripped || stripped === '/') return base
  return `${base}${stripped.startsWith('/') ? stripped : `/${stripped}`}`
}

const SKIP_REQUEST_HEADERS = new Set(['host', 'authorization', 'content-length', 'connection', 'transfer-encoding'])
const SKIP_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection'])

export function createModelProxy(options: { fetchImpl?: typeof fetch } = {}): ModelProxy {
  const fetchImpl = options.fetchImpl ?? fetch
  const leases = new Map<string, ProxyTarget>()
  let server: Server | null = null
  let port = 0
  let startPromise: Promise<void> | null = null

  const findLease = (presented: string | undefined): ProxyTarget | undefined => {
    if (!presented) return undefined
    for (const [token, target] of leases.entries()) {
      if (tokensEqual(token, presented)) return target
    }
    return undefined
  }

  const sendJson = (res: ServerResponse, status: number, body: Record<string, unknown>): void => {
    if (res.writableEnded) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(text)),
    })
    res.end(text)
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const token = extractBearerToken(req.headers.authorization)
    const target = findLease(token)
    if (!target) {
      sendJson(res, 401, { error: { message: 'Invalid or revoked worker proxy token' } })
      return
    }

    const abortController = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) abortController.abort()
    }
    res.on('close', onClose)

    try {
      const method = req.method ?? 'POST'
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(req)
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(req.headers)) {
        const lower = name.toLowerCase()
        if (SKIP_REQUEST_HEADERS.has(lower) || value === undefined) continue
        headers[lower] = Array.isArray(value) ? value.join(', ') : value
      }
      if (target.apiKey.trim()) {
        headers.authorization = `Bearer ${target.apiKey.trim()}`
      }

      const upstreamUrl = buildUpstreamUrl(target.baseUrl, req.url ?? '/')
      const upstream = await fetchImpl(upstreamUrl, {
        method,
        headers,
        body: body && body.length > 0 ? new Uint8Array(body) : undefined,
        signal: abortController.signal,
      })

      const outHeaders: Record<string, string> = {}
      upstream.headers.forEach((value, key) => {
        if (SKIP_RESPONSE_HEADERS.has(key.toLowerCase())) return
        outHeaders[key] = value
      })
      res.writeHead(upstream.status, outHeaders)

      if (!upstream.body) {
        res.end()
        return
      }
      const stream = Readable.fromWeb(upstream.body as NodeReadableStream<Uint8Array>)
      await new Promise<void>((resolve, reject) => {
        stream.on('error', reject)
        res.on('error', reject)
        res.on('finish', resolve)
        stream.pipe(res)
      })
    } catch (err) {
      if (!abortController.signal.aborted && !res.headersSent) {
        const raw = err instanceof Error ? err.message : String(err)
        sendJson(res, 502, {
          error: { message: `Model proxy upstream error: ${scrubSecret(raw, target.apiKey)}` },
        })
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      res.off('close', onClose)
    }
  }

  const start = async (): Promise<void> => {
    if (server && port > 0) return
    if (startPromise) return startPromise
    startPromise = new Promise<void>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void handleRequest(req, res)
      })
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject)
        const addr = srv.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('Model proxy failed to bind TCP port'))
          return
        }
        server = srv
        port = addr.port
        resolve()
      })
    })
    return startPromise
  }

  return {
    start,
    issueLease: (target) => {
      if (!port) throw new Error('Model proxy not started')
      const token = `svp_${randomBytes(24).toString('base64url')}`
      leases.set(token, { baseUrl: normalizeUpstreamBase(target.baseUrl), apiKey: target.apiKey })
      return {
        token,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        revoke: () => {
          leases.delete(token)
        },
      }
    },
    activeLeaseCount: () => leases.size,
    close: async () => {
      leases.clear()
      const srv = server
      server = null
      port = 0
      startPromise = null
      if (!srv) return
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    },
  }
}
