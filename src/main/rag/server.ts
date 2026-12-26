import { readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { ragRemoveDocRequestSchema, ragSearchTestRequestSchema } from '../ipc-schemas.ts'
import type { AdminRagService } from './service.ts'

// 本地后台 HTTP 服务：只监听 127.0.0.1 回环地址，同源提供治理与观测 API（不设 CORS 头，本机免登）
// 文档上传已迁至桌面端前台，后台只保留治理、检索调测、导入记录与运行观测

const JSON_BODY_LIMIT = 1024 * 1024
const SSE_HEARTBEAT_MS = 25_000

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
}

export interface AdminServerOptions {
  service: AdminRagService
  port: number
  rendererDir: string
  devRendererUrl?: string
  host?: string
}

export interface AdminServer {
  url: string
  port: number
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

type BodyResult = { ok: true; body: Buffer } | { ok: false; status: number; error: string }

function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (result: BodyResult): void => {
      if (done) return
      done = true
      resolveBody(result)
    }
    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        finish({ ok: false, status: 413, error: '请求体过大' })
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish({ ok: true, body: Buffer.concat(chunks) }))
    req.on('error', () => finish({ ok: false, status: 400, error: '请求体读取失败' }))
  })
}

async function readJsonBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const read = await readBody(req, JSON_BODY_LIMIT)
  if (!read.ok) {
    sendJson(res, read.status, { error: read.error })
    return { ok: false }
  }
  try {
    return { ok: true, value: JSON.parse(read.body.toString('utf8')) as unknown }
  } catch {
    sendJson(res, 400, { error: '请求体不是合法 JSON' })
    return { ok: false }
  }
}

function sendFile(res: ServerResponse, filePath: string, contentType: string): void {
  const stat = statSync(filePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) {
    sendJson(res, 404, { error: 'not found' })
    return
  }
  const data = readFileSync(filePath)
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.byteLength,
  })
  res.end(data)
}

const PASSAGES_ROUTE_RE = /^\/api\/rag\/docs\/([^/]+)\/passages$/

export function startAdminServer(options: AdminServerOptions): Promise<AdminServer> {
  const host = options.host ?? '127.0.0.1'
  const rendererDir = resolve(options.rendererDir)
  const assetsRoot = resolve(rendererDir, 'assets')
  const devRendererUrl = options.devRendererUrl?.replace(/\/+$/, '')
  const sseConnections = new Set<{ cleanup: () => void }>()

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    const pathname = url.pathname
    const { service } = options

    if (method === 'GET' && (pathname === '/' || pathname === '/admin.html')) {
      if (devRendererUrl) {
        res.writeHead(302, { Location: `${devRendererUrl}/admin.html` })
        res.end()
        return
      }
      sendFile(res, join(rendererDir, 'admin.html'), 'text/html; charset=utf-8')
      return
    }

    if (method === 'GET' && pathname.startsWith('/assets/')) {
      let decoded = ''
      try {
        decoded = decodeURIComponent(pathname.slice(1))
      } catch {
        sendJson(res, 404, { error: 'not found' })
        return
      }
      const filePath = resolve(rendererDir, decoded)
      if (filePath !== assetsRoot && !filePath.startsWith(assetsRoot + sep)) {
        sendJson(res, 404, { error: 'not found' })
        return
      }
      sendFile(res, filePath, CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream')
      return
    }

    if (method === 'GET' && pathname === '/api/admin/overview') {
      sendJson(res, 200, service.getOverview())
      return
    }

    if (method === 'GET' && pathname === '/api/rag/docs') {
      sendJson(res, 200, { docs: service.listDocs() })
      return
    }

    if (method === 'GET') {
      const passagesMatch = PASSAGES_ROUTE_RE.exec(pathname)
      if (passagesMatch) {
        let docId = ''
        try {
          docId = decodeURIComponent(passagesMatch[1])
        } catch {
          sendJson(res, 400, { error: '文档 ID 无效' })
          return
        }
        const detail = service.getDocPassages(docId)
        if (!detail) {
          sendJson(res, 404, { error: '文档不存在' })
          return
        }
        sendJson(res, 200, detail)
        return
      }
    }

    if (method === 'GET' && pathname === '/api/rag/imports') {
      sendJson(res, 200, { imports: service.listImports() })
      return
    }

    if (method === 'POST' && pathname === '/api/rag/remove') {
      const body = await readJsonBody(req, res)
      if (!body.ok) return
      const parsed = ragRemoveDocRequestSchema.safeParse(body.value)
      if (!parsed.success) {
        sendJson(res, 400, { error: '请求参数无效' })
        return
      }
      service.removeDoc(parsed.data.docId)
      sendJson(res, 200, {})
      return
    }

    if (method === 'POST' && pathname === '/api/rag/search-test') {
      const body = await readJsonBody(req, res)
      if (!body.ok) return
      const parsed = ragSearchTestRequestSchema.safeParse(body.value)
      if (!parsed.success) {
        sendJson(res, 400, { error: '请求参数无效' })
        return
      }
      try {
        const result = await service.searchTest(parsed.data.query, {
          topK: parsed.data.topK,
          skipRerank: parsed.data.skipRerank,
          generateAnswer: parsed.data.generateAnswer,
        })
        sendJson(res, 200, result)
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
      return
    }

    if (method === 'GET' && pathname === '/api/admin/tasks') {
      sendJson(res, 200, { tasks: service.listTasks() })
      return
    }

    if (method === 'GET' && pathname === '/api/admin/logs') {
      const scope = url.searchParams.get('scope') ?? undefined
      const level = url.searchParams.get('level') ?? undefined
      const limitParam = url.searchParams.get('limit')
      const limit = limitParam !== null ? Number(limitParam) : undefined
      sendJson(res, 200, service.getLogs({ scope, level, limit }))
      return
    }

    if (method === 'GET' && pathname === '/api/rag/import-events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.write(': connected\n\n')
      let closed = false
      let timer: ReturnType<typeof setInterval> | null = null
      let unsubscribe: () => void = () => {}
      const connection = {
        cleanup: (): void => {
          if (closed) return
          closed = true
          if (timer) clearInterval(timer)
          unsubscribe()
          sseConnections.delete(connection)
          if (!res.writableEnded) res.end()
        },
      }
      sseConnections.add(connection)
      unsubscribe = service.onImportEvent((event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      })
      timer = setInterval(() => {
        res.write(': ping\n\n')
      }, SSE_HEARTBEAT_MS)
      req.on('close', connection.cleanup)
      return
    }

    sendJson(res, 404, { error: 'not found' })
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    })
  })

  return new Promise<AdminServer>((resolveServer, rejectServer) => {
    server.once('error', rejectServer)
    server.listen(options.port, host, () => {
      server.off('error', rejectServer)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.port
      let closed = false
      resolveServer({
        url: `http://${host}:${port}`,
        port,
        close: async () => {
          if (closed) return
          closed = true
          for (const connection of [...sseConnections]) connection.cleanup()
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) => {
              if (err) rejectClose(err)
              else resolveClose()
            })
            server.closeIdleConnections()
          })
        },
      })
    })
  })
}
