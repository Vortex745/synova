import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AdminLogsResponse,
  AdminOverviewResponse,
  RagDocInfo,
  RagGetPassagesResponse,
  RagImportEvent,
  RagImportRecord,
  RagSearchTestOptions,
  RagSearchTestResponse,
} from '../../shared/protocol.ts'
import { startAdminServer } from './server.ts'
import type { AdminRagService } from './service.ts'

interface FakeService {
  service: AdminRagService
  removed: string[]
  searches: Array<{ query: string; options?: RagSearchTestOptions }>
  logQueries: Array<{ scope?: string; level?: string; limit?: number }>
  emit: (event: RagImportEvent) => void
  listenerCount: () => number
}

function createFakeService(overrides: Partial<AdminRagService> = {}): FakeService {
  const removed: string[] = []
  const searches: Array<{ query: string; options?: RagSearchTestOptions }> = []
  const logQueries: Array<{ scope?: string; level?: string; limit?: number }> = []
  const listeners = new Set<(event: RagImportEvent) => void>()
  const docs: RagDocInfo[] = [
    {
      id: 'doc-1',
      title: '示例文档',
      summary: '摘要',
      pageCount: 2,
      chunkCount: 5,
      status: 'ok',
      formatIssues: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ]
  const imports: RagImportRecord[] = [
    {
      id: 'imp-1',
      fileName: '示例文档.pdf',
      filePath: '/tmp/示例文档.pdf',
      status: 'done',
      stage: 'done',
      message: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:05.000Z',
    },
  ]
  const overview: AdminOverviewResponse = {
    docsCount: 1,
    needsReviewCount: 0,
    passagesCount: 5,
    importsFailedCount: 0,
    tasksCount: 1,
    memory: {
      memoryBytes: 512,
      topicCount: 2,
      indexBytes: 4096,
      indexExists: true,
      logFilePath: '/tmp/main.log',
    },
    ragConfig: {
      embedModel: 'Qwen/Qwen3-Embedding-4B',
      rerankModel: 'Qwen/Qwen3-Reranker-4B',
      ocrModel: 'deepseek-ai/DeepSeek-OCR',
      llmModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
      windowChars: 600,
      windowOverlap: 75,
      denseCandidates: 128,
      topR: 15,
    },
  }
  const service: AdminRagService = {
    getOverview: () => overview,
    listDocs: () => docs,
    getDocPassages: (docId) =>
      docId === 'doc-1'
        ? {
            doc: docs[0],
            passages: [{ id: 'p-1', docId: 'doc-1', seq: 0, heading: '第一章', content: '正文内容' }],
          }
        : null,
    listImports: () => imports,
    enqueueImport: () => 'job-1',
    enqueueTemporaryPdf: () => 'temp-job-1',
    discardTemporaryPdf: () => {},
    removeTemporaryDocsBySession: () => 0,
    removeDoc: (docId) => {
      removed.push(docId)
    },
    searchTest: async (query, options) => {
      searches.push({ query, options })
      return {
        passages: [{ docId: 'doc-1', docTitle: '示例文档', heading: '一', content: '正文', score: 0.9 }],
        answer: options?.generateAnswer === false ? null : `回答：${query}`,
        elapsedMs: 12,
        reranked: !options?.skipRerank,
      }
    },
    listTasks: () => [
      {
        id: 'task-1',
        title: '后台分析',
        status: 'done',
        report: '完成报告',
        created: '2026-01-01T00:00:00.000Z',
        finished: '2026-01-01T00:01:00.000Z',
      },
    ],
    getLogs: (params) => {
      logQueries.push(params ?? {})
      return {
        entries: [
          {
            timestamp: '2026-12-24 10:00:00.000',
            level: 'warn',
            scope: 'router',
            message: 'test warning',
            raw: '[2026-12-24 10:00:00.000] [warn] (router) test warning',
          },
        ],
        scopes: ['main', 'router'],
        logFilePath: '/tmp/main.log',
      }
    },
    onImportEvent: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ...overrides,
  }
  return {
    service,
    removed,
    searches,
    logQueries,
    emit: (event) => {
      for (const listener of listeners) listener(event)
    },
    listenerCount: () => listeners.size,
  }
}

interface Fixture {
  root: string
  rendererDir: string
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'synova-admin-'))
  const rendererDir = join(root, 'renderer')
  mkdirSync(join(rendererDir, 'assets'), { recursive: true })
  writeFileSync(join(rendererDir, 'admin.html'), '<!doctype html><title>Synova 后台</title>')
  writeFileSync(join(rendererDir, 'assets', 'app.js'), 'console.log("admin")')
  writeFileSync(join(rendererDir, 'assets', 'style.css'), 'body{}')
  writeFileSync(join(root, 'secret.txt'), 'secret')
  return { root, rendererDir }
}

async function setup(options?: { devRendererUrl?: string; overrides?: Partial<AdminRagService> }) {
  const fixture = makeFixture()
  const fake = createFakeService(options?.overrides)
  const server = await startAdminServer({
    service: fake.service,
    port: 0,
    rendererDir: fixture.rendererDir,
    devRendererUrl: options?.devRendererUrl,
  })
  return {
    fixture,
    fake,
    server,
    base: server.url,
    async dispose() {
      await server.close()
      rmSync(fixture.root, { recursive: true, force: true })
    },
  }
}

async function postJson(url: string, body: unknown): Promise<{ response: Response; body: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as unknown }
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = (): void => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timeout'))
        return
      }
      setTimeout(check, 10)
    }
    check()
  })
}

test('生产模式提供 admin.html、静态资源，拦截目录穿越，已下线的登录与上传接口返回 404', async () => {
  const ctx = await setup()
  try {
    const home = await fetch(`${ctx.base}/`)
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-type') ?? '', /text\/html/)
    assert.match(await home.text(), /Synova 后台/)

    const script = await fetch(`${ctx.base}/assets/app.js`)
    assert.equal(script.status, 200)
    assert.equal(await script.text(), 'console.log("admin")')

    const traversal = await fetch(`${ctx.base}/assets/..%2f..%2fsecret.txt`)
    assert.equal(traversal.status, 404)

    const removedLogin = await postJson(`${ctx.base}/api/rag/login`, { username: 'admin', password: 'admin123' })
    assert.equal(removedLogin.response.status, 404)

    const removedUpload = await fetch(`${ctx.base}/api/rag/import`, {
      method: 'POST',
      body: Buffer.from('%PDF'),
    })
    assert.equal(removedUpload.status, 404)
  } finally {
    await ctx.dispose()
  }
})

test('dev 模式把页面入口 302 到 Vite dev server', async () => {
  const ctx = await setup({ devRendererUrl: 'http://127.0.0.1:5173' })
  try {
    const response = await fetch(`${ctx.base}/admin.html`, { redirect: 'manual' })
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), 'http://127.0.0.1:5173/admin.html')
  } finally {
    await ctx.dispose()
  }
})

test('概览、文档列表、切块明细与导入记录均为免登 GET 接口', async () => {
  const ctx = await setup()
  try {
    const overviewRes = await fetch(`${ctx.base}/api/admin/overview`)
    assert.equal(overviewRes.status, 200)
    const overview = (await overviewRes.json()) as AdminOverviewResponse
    assert.equal(overview.docsCount, 1)
    assert.equal(overview.ragConfig.topR, 15)

    const docsRes = await fetch(`${ctx.base}/api/rag/docs`)
    assert.equal(docsRes.status, 200)
    assert.deepEqual(((await docsRes.json()) as { docs: RagDocInfo[] }).docs, ctx.fake.service.listDocs())

    const passagesRes = await fetch(`${ctx.base}/api/rag/docs/doc-1/passages`)
    assert.equal(passagesRes.status, 200)
    const detail = (await passagesRes.json()) as RagGetPassagesResponse
    assert.equal(detail.doc.id, 'doc-1')
    assert.equal(detail.passages.length, 1)

    const missingPassages = await fetch(`${ctx.base}/api/rag/docs/not-found/passages`)
    assert.equal(missingPassages.status, 404)

    const importsRes = await fetch(`${ctx.base}/api/rag/imports`)
    assert.equal(importsRes.status, 200)
    assert.deepEqual(
      ((await importsRes.json()) as { imports: RagImportRecord[] }).imports,
      ctx.fake.service.listImports()
    )
  } finally {
    await ctx.dispose()
  }
})

test('删除文档校验参数并限制 1MB 请求体', async () => {
  const ctx = await setup()
  try {
    const ok = await postJson(`${ctx.base}/api/rag/remove`, { docId: 'doc-1' })
    assert.equal(ok.response.status, 200)
    assert.deepEqual(ctx.fake.removed, ['doc-1'])

    const bad = await postJson(`${ctx.base}/api/rag/remove`, { docId: '' })
    assert.equal(bad.response.status, 400)

    const tooLarge = await fetch(`${ctx.base}/api/rag/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId: 'x'.repeat(1024 * 1024) }),
    })
    assert.equal(tooLarge.status, 413)
  } finally {
    await ctx.dispose()
  }
})

test('检索调测透传 topK/skipRerank/generateAnswer，服务抛错返回 500', async () => {
  const ctx = await setup()
  try {
    const ok = await postJson(`${ctx.base}/api/rag/search-test`, {
      query: '  问题  ',
      topK: 5,
      skipRerank: true,
      generateAnswer: false,
    })
    assert.equal(ok.response.status, 200)
    const body = ok.body as RagSearchTestResponse
    assert.equal(body.answer, null)
    assert.equal(body.reranked, false)
    assert.equal(body.elapsedMs, 12)
    assert.deepEqual(ctx.fake.searches, [
      { query: '问题', options: { topK: 5, skipRerank: true, generateAnswer: false } },
    ])

    const invalid = await postJson(`${ctx.base}/api/rag/search-test`, { query: '   ' })
    assert.equal(invalid.response.status, 400)
  } finally {
    await ctx.dispose()
  }

  const failing = await setup({
    overrides: {
      searchTest: async () => {
        throw new Error('模型不可用')
      },
    },
  })
  try {
    const res = await postJson(`${failing.base}/api/rag/search-test`, { query: '问题' })
    assert.equal(res.response.status, 500)
    assert.deepEqual(res.body, { error: '模型不可用' })
  } finally {
    await failing.dispose()
  }
})

test('任务与日志观测接口透传筛选参数', async () => {
  const ctx = await setup()
  try {
    const tasksRes = await fetch(`${ctx.base}/api/admin/tasks`)
    assert.equal(tasksRes.status, 200)
    const tasksBody = (await tasksRes.json()) as { tasks: Array<{ id: string }> }
    assert.equal(tasksBody.tasks[0].id, 'task-1')

    const logsRes = await fetch(`${ctx.base}/api/admin/logs?scope=router&level=warn&limit=50`)
    assert.equal(logsRes.status, 200)
    const logsBody = (await logsRes.json()) as AdminLogsResponse
    assert.equal(logsBody.entries.length, 1)
    assert.deepEqual(ctx.fake.logQueries[0], { scope: 'router', level: 'warn', limit: 50 })
  } finally {
    await ctx.dispose()
  }
})

test('SSE 免登连接接收导入事件，断开与 close 时清理订阅', async () => {
  const ctx = await setup()
  try {
    const controller = new AbortController()
    const response = await fetch(`${ctx.base}/api/rag/import-events`, { signal: controller.signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 3000
      while (!text.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`SSE 未收到 ${needle}`)
        const chunk = await reader.read()
        if (chunk.done) break
        text += decoder.decode(chunk.value, { stream: true })
      }
      assert.ok(text.includes(needle), `SSE 未收到 ${needle}`)
    }
    await readUntil(': connected')
    await waitFor(() => ctx.fake.listenerCount() === 1)
    const event: RagImportEvent = { jobId: 'job-1', stage: 'extracting', pageDone: 1, pageCount: 2 }
    ctx.fake.emit(event)
    await readUntil(`data: ${JSON.stringify(event)}`)
    controller.abort()
    await waitFor(() => ctx.fake.listenerCount() === 0)
  } finally {
    await ctx.dispose()
  }
})
