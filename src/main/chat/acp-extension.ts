import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { createLogger } from '../logger.ts'

const acpLog = createLogger('acp')

// billion-context-pi 的接入辅助：环境隔离 + 项目配置种子 + 熔断 + 内联工厂。
// 只在 Router real 模式加载；Worker 与 fake 模式不经过这里。

export const ACP_BREAKER_KEY = 'acp.breakerOpenUntil'
// 熔断冷却：期间新会话直接跳过 ACP，让 pi 内置压缩接管；到期后半开重试一次
const ACP_BREAKER_COOLDOWN_MS = 60 * 60 * 1000

export interface AcpGuard {
  isBreakerOpen: () => boolean
  tripBreaker: (reason: string) => void
  clearBreaker: () => void
}

export interface AcpBreakerStore {
  get: (key: string) => string | undefined
  set: (key: string, value: string) => void
}

// 熔断状态落 app.db settings：openUntil 时间戳（毫秒）。缺省/非法值视为关闭。
export function createAcpBreaker(store: AcpBreakerStore, now: () => number = Date.now): AcpGuard {
  return {
    isBreakerOpen: () => {
      const raw = Number(store.get(ACP_BREAKER_KEY) ?? 0)
      return Number.isFinite(raw) && raw > now()
    },
    tripBreaker: (reason) => {
      store.set(ACP_BREAKER_KEY, String(now() + ACP_BREAKER_COOLDOWN_MS))
      acpLog.warn(`breaker open: ${reason}`)
    },
    clearBreaker: () => {
      store.set(ACP_BREAKER_KEY, '0')
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 项目级 acp.json：ACP 的配置合并是 {...factoryAdapter, ...用户文件}，项目文件覆盖全局文件，
// 因此这是唯一能钉死「关闭自更新 + 关闭 acp_delegate」的位置。只补这两个键，用户其它键保留；
// 坏 JSON / 非对象一律不覆盖（同 pi-seed 语义，宁可这轮不 seed 也不毁手写配置）。
export function ensureAcpConfig(cwd: string): void {
  const file = join(cwd, '.pi', 'acp.json')
  let current: string | undefined
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    current = undefined
  }
  let parsed: Record<string, unknown> = {}
  if (current !== undefined) {
    try {
      const value: unknown = JSON.parse(current)
      if (!isRecord(value)) return
      parsed = value
    } catch {
      return
    }
  }
  let changed = current === undefined
  if (parsed.autoUpdate !== false) {
    parsed.autoUpdate = false
    changed = true
  }
  const delegate = isRecord(parsed.delegate) ? parsed.delegate : {}
  if (delegate.enabled !== false) {
    delegate.enabled = false
    parsed.delegate = delegate
    changed = true
  } else if (!isRecord(parsed.delegate)) {
    parsed.delegate = delegate
    changed = true
  }
  if (!changed) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf8')
}

// 解析并构造 ACP 内联工厂。返回 undefined 表示熔断/包缺失，调用方降级为内置压缩。
// 环境变量在 import 之前设置：扩展模块 import 时就会读 PI_CODING_AGENT_DIR 定位配置/标记文件。
export async function loadAcpExtension(options: {
  agentDir: string
  cwd: string
  guard: AcpGuard
}): Promise<InlineExtension | undefined> {
  if (options.guard.isBreakerOpen()) return undefined
  process.env.PI_CODING_AGENT_DIR = options.agentDir
  process.env.ACP_AUTO_UPDATE = '0'
  process.env.ACP_LOG_FILE = join(options.agentDir, 'acp.log')
  ensureAcpConfig(options.cwd)
  let mod: typeof import('billion-context-pi')
  try {
    mod = await import('billion-context-pi')
  } catch (error) {
    acpLog.warn('import failed:', error)
    return undefined
  }
  const factory = mod.createAcpExtension({
    autoUpdate: false,
    delegate: { enabled: false },
  })
  return { name: 'billion-context-pi', factory, hidden: true }
}

export function isAcpExtensionPath(path: string): boolean {
  return path.includes('billion-context-pi')
}
