import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import type { ChatChunkEvent, ChatContextStatus, ChatNoticeEvent } from '../../shared/protocol.ts'
import { loadAppExtensions } from './pi-shared.ts'
import {
  createAcpBreaker,
  ensureAcpConfig,
  isAcpExtensionPath,
  loadAcpExtension,
  ACP_BREAKER_KEY,
} from './acp-extension.ts'
import { createRouter } from './router.ts'

const home = mkdtempSync(join(tmpdir(), 't-acp-home-'))
process.env.USERPROFILE = home
process.env.HOME = home

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

function closedGuard() {
  const store = new Map<string, string>()
  let now = 1_000_000
  const guard = createAcpBreaker(
    { get: (key) => store.get(key), set: (key, value) => store.set(key, value) },
    () => now
  )
  return { guard, store, advance: (ms: number) => (now += ms) }
}

test('acp config 1: missing seed creates the two required keys', () => {
  const cwd = makeTempDir('t-acp-cfg-')
  try {
    ensureAcpConfig(cwd)
    const parsed = JSON.parse(readFileSync(join(cwd, '.pi', 'acp.json'), 'utf8')) as Record<string, unknown>
    assert.equal(parsed.autoUpdate, false)
    assert.deepEqual(parsed.delegate, { enabled: false })
  } finally {
    cleanup(cwd)
  }
})

test('acp config 2: user keys survive, required keys are pinned, idempotent', () => {
  const cwd = makeTempDir('t-acp-cfg-user-')
  try {
    const file = join(cwd, '.pi', 'acp.json')
    ensureAcpConfig(cwd)
    writeFileSync(
      file,
      JSON.stringify({ debug: true, delegate: { enabled: true, maxDepth: 1 }, compress: { nudgeGrowthTokens: 1234 } }),
      'utf8'
    )
    ensureAcpConfig(cwd)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.equal(parsed.debug, true)
    assert.equal((parsed.compress as Record<string, unknown>).nudgeGrowthTokens, 1234)
    assert.deepEqual(parsed.delegate, { enabled: false, maxDepth: 1 })
    const first = readFileSync(file, 'utf8')
    ensureAcpConfig(cwd)
    assert.equal(readFileSync(file, 'utf8'), first, 'second run must not rewrite')
  } finally {
    cleanup(cwd)
  }
})

test('acp config 3: broken JSON is never overwritten', () => {
  const cwd = makeTempDir('t-acp-cfg-broken-')
  try {
    const file = join(cwd, '.pi', 'acp.json')
    ensureAcpConfig(cwd)
    writeFileSync(file, '{ broken', 'utf8')
    ensureAcpConfig(cwd)
    assert.equal(readFileSync(file, 'utf8'), '{ broken')
  } finally {
    cleanup(cwd)
  }
})

test('acp breaker: trip opens for the cooldown, clear closes', () => {
  const { guard, advance } = closedGuard()
  assert.equal(guard.isBreakerOpen(), false)
  guard.tripBreaker('boom')
  assert.equal(guard.isBreakerOpen(), true)
  advance(3_600_001)
  assert.equal(guard.isBreakerOpen(), false, 'cooldown expiry turns the breaker open->half-open')
  guard.tripBreaker('boom again')
  guard.clearBreaker()
  assert.equal(guard.isBreakerOpen(), false)
})

test('acp load 1: breaker open skips the extension entirely', async () => {
  const agentDir = makeTempDir('t-acp-skip-agent-')
  const cwd = makeTempDir('t-acp-skip-cwd-')
  try {
    const { guard } = closedGuard()
    guard.tripBreaker('skip')
    const extension = await loadAcpExtension({ agentDir, cwd, guard })
    assert.equal(extension, undefined)
  } finally {
    cleanup(agentDir, cwd)
  }
})

test('acp load 2: extension loads, registers the five tools and the key handlers', async () => {
  const agentDir = makeTempDir('t-acp-agent-')
  const cwd = makeTempDir('t-acp-cwd-')
  try {
    const { guard } = closedGuard()
    const extension = await loadAcpExtension({ agentDir, cwd, guard })
    assert.ok(extension, 'billion-context-pi must be installed as an npm dependency')
    assert.equal(extension.name, 'billion-context-pi')
    assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir)
    assert.equal(process.env.ACP_AUTO_UPDATE, '0')
    assert.equal(process.env.ACP_LOG_FILE, join(agentDir, 'acp.log'))
    assert.ok(existsSync(join(cwd, '.pi', 'acp.json')), 'project acp.json is seeded next to cwd')

    const result = await loadAppExtensions({
      cwd,
      loadConfig: () => ({ servers: [], errors: [] }),
      extraFactories: [extension],
    })
    assert.deepEqual(
      result.errors,
      [],
      `extension load errors: ${result.errors.map((e) => `${e.path}: ${e.error}`).join('; ')}`
    )
    const acp = result.extensions.find((e) => isAcpExtensionPath(e.path))
    assert.ok(acp, `acp extension loaded, got: ${result.extensions.map((e) => e.path).join(', ')}`)
    for (const tool of ['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache']) {
      assert.ok(acp.tools.has(tool), `tool ${tool} registered, got: ${[...acp.tools.keys()].join(', ')}`)
    }
    assert.ok(!acp.tools.has('acp_delegate'), 'acp_delegate must stay off in Router')
    for (const event of ['session_start', 'session_before_compact', 'before_agent_start', 'context']) {
      assert.ok(acp.handlers.has(event), `${event} handler registered`)
    }
  } finally {
    cleanup(agentDir, cwd)
  }
})

test('router context 1: fake mode reports window and a non-zero estimate, ACP is off', async () => {
  const agentDir = makeTempDir('t-acp-router-agent-')
  const cwd = makeTempDir('t-acp-router-cwd-')
  try {
    const router = await createRouter({
      mode: 'fake',
      cwd,
      agentDir,
      onChunk: () => {},
      onNotice: () => {},
    })
    const before = router.getContextStatus()
    assert.equal(before.window, 128000)
    assert.equal(before.acpEnabled, false)
    assert.ok(before.tokens > 0, 'restored/empty session estimate covers the system prompt')
    await assert.rejects(() => router.requestCompression(), /未启用上下文压缩/)
    router.dispose()
  } finally {
    cleanup(agentDir, cwd)
  }
})

test('router context 2: a finished turn emits a real usage update', async () => {
  const agentDir = makeTempDir('t-acp-usage-agent-')
  const cwd = makeTempDir('t-acp-usage-cwd-')
  try {
    const chunks: ChatChunkEvent[] = []
    const contexts: ChatContextStatus[] = []
    const router = await createRouter({
      mode: 'fake',
      cwd,
      agentDir,
      onChunk: (event) => chunks.push(event),
      onNotice: () => {},
      onContext: (status) => contexts.push(status),
    })
    const id = await router.send('你好')
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (chunks.some((c) => c.messageId === id && c.done)) resolve()
        else setTimeout(check, 5)
      }
      check()
    })
    assert.ok(contexts.length > 0, 'onContext must fire after message_end')
    const latest = contexts.at(-1)!
    assert.equal(latest.window, 128000)
    assert.ok(latest.tokens > 0)
    assert.equal(latest.acpEnabled, false)
    assert.equal(router.getContextStatus().tokens, latest.tokens)
    router.dispose()
  } finally {
    cleanup(agentDir, cwd)
  }
})

test('router shutdown 1: session_shutdown handlers finish before the extension runner is invalidated', async () => {
  const agentDir = makeTempDir('t-acp-shutdown-agent-')
  try {
    // 真实模式才会挂 ACP；模型地址只用于建会话，本用例不发请求
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          p: {
            name: 'P',
            baseUrl: 'http://127.0.0.1:9/v1',
            apiKey: 'sk-test',
            api: 'openai-completions',
            models: [{ id: 'm', name: 'M', contextWindow: 8192, maxTokens: 1024 }],
          },
        },
      })
    )
    const { guard } = closedGuard()
    const notices: ChatNoticeEvent[] = []
    const router = await createRouter({
      mode: 'real',
      cwd: agentDir,
      agentDir,
      realModelId: 'p/m',
      thinkingLevel: 'high',
      onChunk: () => {},
      onNotice: (event) => notices.push(event),
      acp: guard,
    })
    router.dispose()
    await new Promise((resolve) => setTimeout(resolve, 300))
    const shutdownWarnings = notices.filter((notice) => notice.message.includes('session_shutdown'))
    assert.deepEqual(shutdownWarnings, [], 'session_shutdown must not run on an invalidated ctx')
  } finally {
    cleanup(agentDir)
  }
})

test('acp breaker key is a stable settings key', () => {
  assert.equal(ACP_BREAKER_KEY, 'acp.breakerOpenUntil')
})
