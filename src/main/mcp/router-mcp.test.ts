import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { createRouter, type Router } from '../chat/router.ts'
import { listMcpConfigs } from './service.ts'

const MCP_PROBE_SERVER = join(import.meta.dirname, '..', 'chat', '__fixtures__', 'mcp-probe-server.mjs')
const tempDirs: string[] = []
const routers: Router[] = []

function makeAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-router-mcp-'))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for MCP runtime status`)
}

afterEach(async () => {
  while (routers.length > 0) {
    routers.pop()!.dispose()
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      // Windows 下 stdio 子进程退出句柄释放可能滞后于异步 session_shutdown
    }
  }
})

describe('router mcp runtime status', () => {
  it('reports mcp__probe__echo tool count after background connection', async () => {
    const dir = makeAgentDir()
    writeFileSync(
      join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          probe: { command: process.execPath, args: [MCP_PROBE_SERVER] },
        },
      }),
      'utf8'
    )
    const notices: string[] = []
    const router = await createRouter({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      onChunk: () => {},
      onNotice: (event) => notices.push(event.message),
    })
    routers.push(router)

    await waitFor(() => router.getMcpRuntimeStatus().activeToolNames.includes('mcp__probe__echo'))
    const status = router.getMcpRuntimeStatus()
    assert.deepEqual(status.errors, {})
    assert.equal(notices.length, 0)

    const list = await listMcpConfigs(dir, status)
    assert.equal(list.servers.length, 1)
    assert.equal(list.servers[0]?.status, 'connected')
    assert.equal(list.servers[0]?.toolCount, 1)
  })

  it('captures failing stdio command into errors map without crashing Router', async () => {
    const dir = makeAgentDir()
    writeFileSync(
      join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'broken-cli': { command: '__synova_missing_mcp_binary__' },
        },
      }),
      'utf8'
    )
    const router = await createRouter({
      mode: 'fake',
      cwd: dir,
      agentDir: dir,
      onChunk: () => {},
      onNotice: () => {},
    })
    routers.push(router)

    await waitFor(() => Object.hasOwn(router.getMcpRuntimeStatus().errors, 'broken-cli'))
    const status = router.getMcpRuntimeStatus()
    assert.ok(status.errors['broken-cli']!.length > 0)

    const list = await listMcpConfigs(dir, status)
    assert.equal(list.servers[0]?.status, 'error')
    assert.ok(list.servers[0]?.error)
  })
})
