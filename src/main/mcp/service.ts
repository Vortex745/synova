import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  McpImportJsonResponse,
  McpListResponse,
  McpSaveRequest,
  McpServerInput,
  McpServerView,
} from '../../shared/protocol.ts'
import { getMcpNamespace, validateMcpEntry } from '../chat/mcp-config.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'
import { VAULT_KEYS, type SecretVault } from '../secrets/vault.ts'

export interface McpRuntimeStatus {
  activeToolNames: string[]
  errors: Record<string, string>
}

export const MCP_VAULT_DISPLAY_PATH = '集中加密仓库 (.vault/secrets.enc.json)'

interface ParsedMcpFile {
  configPath: string
  root: Record<string, unknown>
  servers: Record<string, unknown>
  fileError?: string
}

const EMPTY_RUNTIME_STATUS: McpRuntimeStatus = { activeToolNames: [], errors: {} }

const MANAGED_COMMON_KEYS = ['description', 'timeout', 'enabled'] as const
const MANAGED_TRANSPORT_KEYS = ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isPlainObject(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function readMcpFile(agentDir: string, vault?: SecretVault): ParsedMcpFile {
  if (vault) {
    const configPath = MCP_VAULT_DISPLAY_PATH
    const raw = vault.get(VAULT_KEYS.mcpConfig)
    if (!raw) return { configPath, root: {}, servers: {} }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      return { configPath, root: {}, servers: {}, fileError: errorMessageOf(err) }
    }
    if (!isPlainObject(parsed)) {
      return { configPath, root: {}, servers: {}, fileError: 'mcp 配置根节点必须是 JSON 对象' }
    }
    if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
      return { configPath, root: {}, servers: {}, fileError: 'mcpServers 必须是 JSON 对象' }
    }
    return {
      configPath,
      root: parsed,
      servers: (parsed.mcpServers as Record<string, unknown> | undefined) ?? {},
    }
  }
  const configPath = join(agentDir, 'mcp.json')
  if (!existsSync(configPath)) {
    return { configPath, root: {}, servers: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (err) {
    return { configPath, root: {}, servers: {}, fileError: errorMessageOf(err) }
  }
  if (!isPlainObject(parsed)) {
    return { configPath, root: {}, servers: {}, fileError: 'mcp.json 根节点必须是 JSON 对象' }
  }
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    return { configPath, root: {}, servers: {}, fileError: 'mcpServers 必须是 JSON 对象' }
  }
  return {
    configPath,
    root: parsed,
    servers: (parsed.mcpServers as Record<string, unknown> | undefined) ?? {},
  }
}

function writeMcpFile(
  agentDir: string,
  root: Record<string, unknown>,
  servers: Record<string, unknown>,
  vault?: SecretVault
): void {
  if (vault) {
    vault.set(VAULT_KEYS.mcpConfig, JSON.stringify({ ...root, mcpServers: servers }))
    return
  }
  mkdirSync(agentDir, { recursive: true })
  const configPath = join(agentDir, 'mcp.json')
  const tmpPath = join(agentDir, `.mcp.json.${process.pid}.${randomUUID()}.tmp`)
  const content = `${JSON.stringify({ ...root, mcpServers: servers }, null, 2)}\n`
  writeFileSync(tmpPath, content, 'utf8')
  try {
    renameSync(tmpPath, configPath)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // 忽略临时文件清理失败，保留原始 rename 错误
    }
    throw err
  }
}

function assertWritableFile(file: ParsedMcpFile): void {
  if (file.fileError) {
    throw new Error(`mcp.json 无法写入：${file.fileError}`)
  }
}

function toServerInput(name: string, raw: unknown): McpServerInput {
  if (!isPlainObject(raw)) {
    return { name, type: 'stdio', command: '' }
  }
  const common = {
    name,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) ? { timeout: raw.timeout } : {}),
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
  }
  const isHttp =
    raw.type === 'http' ||
    raw.type === 'streamable-http' ||
    raw.type === 'sse' ||
    (raw.type === undefined && typeof raw.url === 'string')
  if (isHttp) {
    const headers = readStringRecord(raw.headers)
    return {
      ...common,
      type: 'http',
      url: typeof raw.url === 'string' ? raw.url : '',
      ...(headers ? { headers } : {}),
    }
  }
  const args = Array.isArray(raw.args) && raw.args.every((item) => typeof item === 'string') ? [...raw.args] : undefined
  const env = readStringRecord(raw.env)
  return {
    ...common,
    type: 'stdio',
    command: typeof raw.command === 'string' ? raw.command : '',
    ...(args && args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
  }
}

function projectServerView(
  name: string,
  raw: unknown,
  validationError: string | undefined,
  runtimeStatus: McpRuntimeStatus
): McpServerView {
  const input = toServerInput(name, raw)
  if (input.enabled === false) {
    return { ...input, status: 'disabled', toolCount: 0 }
  }
  const runtimeError = Object.hasOwn(runtimeStatus.errors, name) ? runtimeStatus.errors[name] : undefined
  const error = validationError ?? runtimeError
  if (error) {
    return { ...input, status: 'error', toolCount: 0, error }
  }
  const prefix = `${getMcpNamespace(name)}__`
  let toolCount = 0
  for (const toolName of runtimeStatus.activeToolNames) {
    if (toolName.startsWith(prefix)) toolCount += 1
  }
  if (toolCount > 0) {
    return { ...input, status: 'connected', toolCount }
  }
  return { ...input, status: 'pending', toolCount: 0 }
}

function buildMergedEntry(prevRaw: unknown, server: McpServerInput): Record<string, unknown> {
  const next: Record<string, unknown> = isPlainObject(prevRaw) ? { ...prevRaw } : {}
  for (const key of MANAGED_COMMON_KEYS) delete next[key]
  for (const key of MANAGED_TRANSPORT_KEYS) delete next[key]

  next.type = server.type
  if (server.description !== undefined && server.description.trim() !== '') {
    next.description = server.description
  }
  if (server.timeout !== undefined) {
    next.timeout = server.timeout
  }
  if (server.enabled !== undefined) {
    next.enabled = server.enabled
  }
  if (server.type === 'stdio') {
    const command = server.command.trim()
    if (!command) throw new Error('请填写启动命令')
    next.command = command
    if (server.args !== undefined && server.args.length > 0) {
      next.args = [...server.args]
    }
    if (server.env !== undefined && Object.keys(server.env).length > 0) {
      next.env = { ...server.env }
    }
    if (server.cwd !== undefined && server.cwd.trim() !== '') {
      next.cwd = server.cwd.trim()
    }
  } else {
    const url = server.url.trim()
    if (!url) throw new Error('请填写服务地址')
    next.url = url
    if (server.headers !== undefined && Object.keys(server.headers).length > 0) {
      next.headers = { ...server.headers }
    }
  }
  return next
}

export async function listMcpConfigs(
  agentDir: string,
  runtimeStatus: McpRuntimeStatus = EMPTY_RUNTIME_STATUS,
  vault?: SecretVault
): Promise<McpListResponse> {
  const file = readMcpFile(agentDir, vault)
  if (file.fileError) {
    return { servers: [], configPath: file.configPath, fileError: file.fileError }
  }
  const servers: McpServerView[] = []
  for (const [name, raw] of Object.entries(file.servers)) {
    const validated = await validateMcpEntry(name, raw)
    const validationError = typeof validated === 'string' ? validated : undefined
    servers.push(projectServerView(name, raw, validationError, runtimeStatus))
  }
  return { servers, configPath: file.configPath }
}

export async function saveMcpServer(
  agentDir: string,
  request: McpSaveRequest,
  runtimeStatus: McpRuntimeStatus = EMPTY_RUNTIME_STATUS,
  vault?: SecretVault
): Promise<McpServerView[]> {
  const file = readMcpFile(agentDir, vault)
  assertWritableFile(file)
  const originalName = request.originalName?.trim() || undefined
  const { server } = request

  if (originalName) {
    if (!Object.hasOwn(file.servers, originalName)) {
      throw new Error(`服务 "${originalName}" 不存在`)
    }
    if (originalName !== server.name && Object.hasOwn(file.servers, server.name)) {
      throw new Error(`服务名 "${server.name}" 已存在`)
    }
  } else if (Object.hasOwn(file.servers, server.name)) {
    throw new Error(`服务名 "${server.name}" 已存在`)
  }

  const prevRaw = originalName ? file.servers[originalName] : undefined
  const merged = buildMergedEntry(prevRaw, server)
  const validated = await validateMcpEntry(server.name, merged)
  if (typeof validated === 'string') {
    throw new Error(validated)
  }

  const nextServers: Record<string, unknown> = { ...file.servers }
  if (originalName && originalName !== server.name) {
    delete nextServers[originalName]
  }
  nextServers[server.name] = merged
  writeMcpFile(agentDir, file.root, nextServers, vault)
  return (await listMcpConfigs(agentDir, runtimeStatus, vault)).servers
}

export async function toggleMcpServer(
  agentDir: string,
  name: string,
  enabled: boolean,
  runtimeStatus: McpRuntimeStatus = EMPTY_RUNTIME_STATUS,
  vault?: SecretVault
): Promise<McpServerView[]> {
  const file = readMcpFile(agentDir, vault)
  assertWritableFile(file)
  if (!Object.hasOwn(file.servers, name)) {
    throw new Error(`服务 "${name}" 不存在`)
  }
  const existing = file.servers[name]
  if (!isPlainObject(existing)) {
    throw new Error(`服务 "${name}" 配置格式异常，无法切换状态`)
  }
  const nextServers: Record<string, unknown> = {
    ...file.servers,
    [name]: { ...existing, enabled },
  }
  writeMcpFile(agentDir, file.root, nextServers, vault)
  return (await listMcpConfigs(agentDir, runtimeStatus, vault)).servers
}

export async function deleteMcpServer(
  agentDir: string,
  name: string,
  runtimeStatus: McpRuntimeStatus = EMPTY_RUNTIME_STATUS,
  vault?: SecretVault
): Promise<McpServerView[]> {
  const file = readMcpFile(agentDir, vault)
  assertWritableFile(file)
  if (!Object.hasOwn(file.servers, name)) {
    throw new Error(`服务 "${name}" 不存在`)
  }
  const nextServers: Record<string, unknown> = { ...file.servers }
  delete nextServers[name]
  writeMcpFile(agentDir, file.root, nextServers, vault)
  return (await listMcpConfigs(agentDir, runtimeStatus, vault)).servers
}

export async function importMcpJson(
  agentDir: string,
  jsonText: string,
  overwrite = false,
  runtimeStatus: McpRuntimeStatus = EMPTY_RUNTIME_STATUS,
  vault?: SecretVault
): Promise<McpImportJsonResponse> {
  const file = readMcpFile(agentDir, vault)
  assertWritableFile(file)

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (err) {
    throw new Error(`JSON 解析失败：${errorMessageOf(err)}`, { cause: err })
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
    throw new Error('JSON 必须是包含 mcpServers 对象的配置')
  }
  const entries = Object.entries(parsed.mcpServers)
  if (entries.length === 0) {
    throw new Error('mcpServers 不能为空')
  }

  for (const [name, raw] of entries) {
    const validated = await validateMcpEntry(name, raw)
    if (typeof validated === 'string') {
      throw new Error(validated)
    }
    if ('command' in validated && typeof validated.command === 'string' && !validated.command.trim()) {
      throw new Error(`server "${name}": command 不能为空`)
    }
    if ('url' in validated && typeof validated.url === 'string' && !validated.url.trim()) {
      throw new Error(`server "${name}": url 不能为空`)
    }
  }

  const conflicts = entries.map(([name]) => name).filter((name) => Object.hasOwn(file.servers, name))
  if (conflicts.length > 0 && !overwrite) {
    const current = await listMcpConfigs(agentDir, runtimeStatus, vault)
    return { imported: [], conflicts, servers: current.servers, appliedImmediately: false }
  }

  const nextServers: Record<string, unknown> = { ...file.servers }
  for (const [name, raw] of entries) {
    nextServers[name] = { ...(raw as Record<string, unknown>) }
  }
  writeMcpFile(agentDir, file.root, nextServers, vault)
  const updated = await listMcpConfigs(agentDir, runtimeStatus, vault)
  return {
    imported: entries.map(([name]) => name),
    servers: updated.servers,
    appliedImmediately: false,
  }
}
