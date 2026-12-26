import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { deleteMcpServer, importMcpJson, listMcpConfigs, saveMcpServer, toggleMcpServer } from './service.ts'

const tempDirs: string[] = []

function makeAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-mcp-service-'))
  tempDirs.push(dir)
  return dir
}

function readRawJson(agentDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(agentDir, 'mcp.json'), 'utf8')) as Record<string, unknown>
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('mcp service', () => {
  it('returns empty list with no fileError when mcp.json is missing', async () => {
    const agentDir = makeAgentDir()
    const result = await listMcpConfigs(agentDir)
    assert.deepEqual(result.servers, [])
    assert.equal(result.configPath, join(agentDir, 'mcp.json'))
    assert.equal(result.fileError, undefined)
  })

  it('creates, edits, renames, toggles, and deletes stdio and http servers', async () => {
    const agentDir = makeAgentDir()

    await saveMcpServer(agentDir, {
      server: {
        name: 'my-stdio',
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { TOKEN: '${MY_TOKEN}' },
        cwd: '/work',
        description: 'local stdio',
        timeout: 30,
      },
    })

    await saveMcpServer(agentDir, {
      server: {
        name: 'remote-docs',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer abc' },
      },
    })

    let list = await listMcpConfigs(agentDir)
    assert.equal(list.servers.length, 2)
    assert.equal(list.servers[0]?.name, 'my-stdio')
    assert.equal(list.servers[0]?.status, 'pending')
    assert.equal(list.servers[1]?.name, 'remote-docs')
    assert.equal(list.servers[1]?.type, 'http')

    await saveMcpServer(agentDir, {
      originalName: 'my-stdio',
      server: {
        name: 'renamed-stdio',
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'demo'],
      },
    })
    list = await listMcpConfigs(agentDir)
    assert.equal(
      list.servers.some((s) => s.name === 'my-stdio'),
      false
    )
    const renamed = list.servers.find((s) => s.name === 'renamed-stdio')
    assert.ok(renamed && renamed.type === 'stdio')
    assert.equal(renamed.command, 'npx')
    assert.deepEqual(renamed.args, ['-y', 'demo'])
    assert.equal(renamed.description, undefined)
    assert.equal(renamed.timeout, undefined)
    assert.equal(renamed.cwd, undefined)
    assert.equal(renamed.env, undefined)

    await toggleMcpServer(agentDir, 'renamed-stdio', false)
    list = await listMcpConfigs(agentDir)
    const disabled = list.servers.find((s) => s.name === 'renamed-stdio')
    assert.equal(disabled?.enabled, false)
    assert.equal(disabled?.status, 'disabled')
    assert.equal(disabled?.toolCount, 0)

    await deleteMcpServer(agentDir, 'renamed-stdio')
    await deleteMcpServer(agentDir, 'remote-docs')
    list = await listMcpConfigs(agentDir)
    assert.deepEqual(list.servers, [])
    assert.deepEqual(readRawJson(agentDir), { mcpServers: {} })
  })

  it('rejects invalid name, SSE transport, invalid URL, and missing command', async () => {
    const agentDir = makeAgentDir()

    await assert.rejects(
      saveMcpServer(agentDir, {
        server: { name: 'bad name', type: 'stdio', command: 'node' },
      }),
      /invalid server name/
    )

    await assert.rejects(
      saveMcpServer(agentDir, {
        server: { name: 'bad-url', type: 'http', url: 'ftp://example.com/mcp' },
      }),
      /http or https URL/
    )

    await assert.rejects(
      saveMcpServer(agentDir, {
        server: { name: 'empty-cmd', type: 'stdio', command: '   ' },
      }),
      /请填写启动命令/
    )

    await assert.rejects(
      importMcpJson(
        agentDir,
        JSON.stringify({ mcpServers: { legacy: { type: 'sse', url: 'https://example.com/sse' } } })
      ),
      /SSE/
    )
  })

  it('preserves unknown top-level keys and per-server unknown fields across save and toggle', async () => {
    const agentDir = makeAgentDir()
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify(
        {
          $schema: 'https://example.com/schema.json',
          customTop: { keep: true },
          mcpServers: {
            gh: {
              type: 'http',
              url: 'https://api.example.com/mcp',
              exposure: 'codemode',
              toolExposure: { search: 'direct' },
              oauth: { clientId: 'cid-123' },
              auth: { provider: 'github' },
              extraFlag: 42,
            },
          },
        },
        null,
        2
      ),
      'utf8'
    )

    await toggleMcpServer(agentDir, 'gh', false)
    let raw = readRawJson(agentDir)
    assert.equal(raw.$schema, 'https://example.com/schema.json')
    assert.deepEqual(raw.customTop, { keep: true })
    let gh = (raw.mcpServers as Record<string, Record<string, unknown>>).gh!
    assert.equal(gh.enabled, false)
    assert.equal(gh.exposure, 'codemode')
    assert.deepEqual(gh.toolExposure, { search: 'direct' })
    assert.deepEqual(gh.oauth, { clientId: 'cid-123' })
    assert.deepEqual(gh.auth, { provider: 'github' })
    assert.equal(gh.extraFlag, 42)

    await saveMcpServer(agentDir, {
      originalName: 'gh',
      server: {
        name: 'gh',
        type: 'http',
        url: 'https://api.example.com/v2/mcp',
        enabled: true,
      },
    })
    raw = readRawJson(agentDir)
    assert.equal(raw.$schema, 'https://example.com/schema.json')
    gh = (raw.mcpServers as Record<string, Record<string, unknown>>).gh!
    assert.equal(gh.url, 'https://api.example.com/v2/mcp')
    assert.equal(gh.enabled, true)
    assert.equal(gh.exposure, 'codemode')
    assert.deepEqual(gh.toolExposure, { search: 'direct' })
    assert.deepEqual(gh.oauth, { clientId: 'cid-123' })
    assert.deepEqual(gh.auth, { provider: 'github' })
    assert.equal(gh.extraFlag, 42)
  })

  it('strips old transport-only fields when switching between stdio and http while keeping unknown fields', async () => {
    const agentDir = makeAgentDir()
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          svc: {
            type: 'stdio',
            command: 'node',
            args: ['a.js'],
            env: { A: '1' },
            cwd: '/tmp',
            exposure: 'hidden',
          },
        },
      }),
      'utf8'
    )

    await saveMcpServer(agentDir, {
      originalName: 'svc',
      server: {
        name: 'svc',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-Key': 'v' },
      },
    })
    let svc = (readRawJson(agentDir).mcpServers as Record<string, Record<string, unknown>>).svc!
    assert.equal(svc.type, 'http')
    assert.equal(svc.url, 'https://example.com/mcp')
    assert.deepEqual(svc.headers, { 'X-Key': 'v' })
    assert.equal(svc.command, undefined)
    assert.equal(svc.args, undefined)
    assert.equal(svc.env, undefined)
    assert.equal(svc.cwd, undefined)
    assert.equal(svc.exposure, 'hidden')

    await saveMcpServer(agentDir, {
      originalName: 'svc',
      server: {
        name: 'svc',
        type: 'stdio',
        command: 'python',
      },
    })
    svc = (readRawJson(agentDir).mcpServers as Record<string, Record<string, unknown>>).svc!
    assert.equal(svc.type, 'stdio')
    assert.equal(svc.command, 'python')
    assert.equal(svc.url, undefined)
    assert.equal(svc.headers, undefined)
    assert.equal(svc.exposure, 'hidden')
  })

  it('reports fileError for corrupt mcp.json and refuses all mutations without overwriting', async () => {
    const agentDir = makeAgentDir()
    const broken = '{ "mcpServers": { '
    writeFileSync(join(agentDir, 'mcp.json'), broken, 'utf8')

    const list = await listMcpConfigs(agentDir)
    assert.deepEqual(list.servers, [])
    assert.ok(list.fileError)

    await assert.rejects(saveMcpServer(agentDir, { server: { name: 'a', type: 'stdio', command: 'node' } }), /无法写入/)
    await assert.rejects(toggleMcpServer(agentDir, 'a', false), /无法写入/)
    await assert.rejects(deleteMcpServer(agentDir, 'a'), /无法写入/)
    await assert.rejects(
      importMcpJson(agentDir, JSON.stringify({ mcpServers: { a: { command: 'node' } } })),
      /无法写入/
    )
    assert.equal(readFileSync(join(agentDir, 'mcp.json'), 'utf8'), broken)
  })

  it('imports JSON atomically, detects conflicts without overwriting, and overwrites when requested', async () => {
    const agentDir = makeAgentDir()
    await saveMcpServer(agentDir, { server: { name: 'existing', type: 'stdio', command: 'node' } })
    const before = readFileSync(join(agentDir, 'mcp.json'), 'utf8')

    await assert.rejects(
      importMcpJson(
        agentDir,
        JSON.stringify({
          mcpServers: {
            good: { command: 'npx', args: ['-y', 'ok'] },
            bad: { type: 'sse', url: 'https://example.com/sse' },
          },
        })
      ),
      /SSE/
    )
    assert.equal(readFileSync(join(agentDir, 'mcp.json'), 'utf8'), before)

    const conflictResult = await importMcpJson(
      agentDir,
      JSON.stringify({
        mcpServers: {
          existing: { type: 'http', url: 'https://example.com/new', exposure: 'codemode' },
          added: { command: 'uvx', args: ['demo'] },
        },
      }),
      false
    )
    assert.deepEqual(conflictResult.imported, [])
    assert.deepEqual(conflictResult.conflicts, ['existing'])
    assert.equal(conflictResult.appliedImmediately, false)
    assert.equal(readFileSync(join(agentDir, 'mcp.json'), 'utf8'), before)

    const overwriteResult = await importMcpJson(
      agentDir,
      JSON.stringify({
        mcpServers: {
          existing: { type: 'http', url: 'https://example.com/new', exposure: 'codemode' },
          added: { command: 'uvx', args: ['demo'] },
        },
      }),
      true
    )
    assert.deepEqual(overwriteResult.imported, ['existing', 'added'])
    assert.equal(overwriteResult.conflicts, undefined)
    const rawServers = readRawJson(agentDir).mcpServers as Record<string, Record<string, unknown>>
    assert.equal(rawServers.existing?.url, 'https://example.com/new')
    assert.equal(rawServers.existing?.exposure, 'codemode')
    assert.equal(rawServers.added?.command, 'uvx')
  })

  it('projects runtime status with hyphen-to-underscore namespaces, disabled, error, and pending', async () => {
    const agentDir = makeAgentDir()
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'my-tools': { command: 'node' },
          'off-server': { command: 'node', enabled: false },
          'err-server': { command: 'node' },
          'wait-server': { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
      'utf8'
    )

    const list = await listMcpConfigs(agentDir, {
      activeToolNames: ['bash', 'mcp__my_tools__echo', 'mcp__my_tools__sum', 'mcp__off_server__ignored'],
      errors: { 'err-server': 'failed to spawn' },
    })
    const byName = new Map(list.servers.map((s) => [s.name, s]))

    assert.equal(byName.get('my-tools')?.status, 'connected')
    assert.equal(byName.get('my-tools')?.toolCount, 2)
    assert.equal(byName.get('off-server')?.status, 'disabled')
    assert.equal(byName.get('off-server')?.toolCount, 0)
    assert.equal(byName.get('err-server')?.status, 'error')
    assert.equal(byName.get('err-server')?.error, 'failed to spawn')
    assert.equal(byName.get('wait-server')?.status, 'pending')
    assert.equal(byName.get('wait-server')?.toolCount, 0)
  })
})
