import os from 'node:os'

// 实测（12 任务 × 1/2/3/4 并发，deepseek-ai/DeepSeek-V4.1-Flash）：
// - 单 Worker 独立 utilityProcess 稳态增量约 256 MB（243–262 MB），预留 320 MB 含安全余量。
// - 1→2 省 38.1s（+14.6s/100MB），2→3 省 8.9s（+3.7s/100MB），3→4 仅省 5.7s 且 Worker 破 1GB、execP95 涨至 9.4s。
export const DEFAULT_WORKER_MEMORY_MB = 320
export const DEFAULT_FREE_MEMORY_RESERVE_MB = 1536
export const DEFAULT_MAX_CONCURRENT_CEILING = 3
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000
export const DEFAULT_RATE_LIMIT_RECOVERY_STREAK = 2

const RATE_LIMIT_RE = /\b429\b|rate.?limit|too many requests|quota|tpm|rpm/i

export function isRateLimitReport(report: string | undefined): boolean {
  return Boolean(report && RATE_LIMIT_RE.test(report))
}

export interface AdaptiveConcurrencyOptions {
  /** 单个 Worker 进程预留内存（MB），缺省 320 */
  perWorkerMemoryMB?: number
  /** 为系统与桌面应用保留的空闲内存底线（MB），缺省 1536 */
  reserveMemoryMB?: number
  /** 边际收益拐点与防失控上限，缺省 3 */
  maxCap?: number
  /** 命中 429/限流后的退避窗口（ms），缺省 60_000 */
  rateLimitCooldownMs?: number
  /** 退避期满后连续成功多少次才上调 +1 槽位，缺省 2 */
  recoveryStreak?: number
  getFreeMemoryMB?: () => number
  now?: () => number
}

export interface ConcurrencyController {
  readonly maxCap: number
  /** 判断在当前 activeSlots 基础上能否再启动 1 个 Worker（activeSlots === 0 时始终放行，避免饿死） */
  canStartNext: (activeSlots: number) => boolean
  /** 记录任务终态以驱动 429 AIMD 限流退避与恢复 */
  recordOutcome: (outcome: { ok: boolean; rateLimited: boolean }) => void
  /** 供诊断与测试观测当前限流帽值 */
  getRateLimitCap: () => number
}

export function createAdaptiveConcurrencyController(options: AdaptiveConcurrencyOptions = {}): ConcurrencyController {
  const perWorkerMemoryMB = Math.max(1, options.perWorkerMemoryMB ?? DEFAULT_WORKER_MEMORY_MB)
  const reserveMemoryMB = Math.max(0, options.reserveMemoryMB ?? DEFAULT_FREE_MEMORY_RESERVE_MB)
  const maxCap = Math.max(1, options.maxCap ?? DEFAULT_MAX_CONCURRENT_CEILING)
  const cooldownMs = Math.max(0, options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS)
  const recoveryStreak = Math.max(1, options.recoveryStreak ?? DEFAULT_RATE_LIMIT_RECOVERY_STREAK)
  const getFreeMemoryMB = options.getFreeMemoryMB ?? (() => os.freemem() / (1024 * 1024))
  const now = options.now ?? (() => Date.now())

  let rateLimitCap = maxCap
  let cooldownUntil = 0
  let cleanStreak = 0

  return {
    maxCap,
    canStartNext: (activeSlots: number) => {
      if (activeSlots < 1) return true
      const effectiveCap = Math.min(maxCap, rateLimitCap)
      if (activeSlots >= effectiveCap) return false
      return getFreeMemoryMB() - perWorkerMemoryMB >= reserveMemoryMB
    },
    recordOutcome: ({ ok, rateLimited }) => {
      if (rateLimited) {
        rateLimitCap = 1
        cooldownUntil = now() + cooldownMs
        cleanStreak = 0
        return
      }
      if (!ok || rateLimitCap >= maxCap) return
      if (now() < cooldownUntil) return
      cleanStreak += 1
      if (cleanStreak >= recoveryStreak) {
        rateLimitCap = Math.min(maxCap, rateLimitCap + 1)
        cleanStreak = 0
      }
    },
    getRateLimitCap: () => rateLimitCap,
  }
}
