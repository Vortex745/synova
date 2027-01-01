import type { AppDb } from '../db/client.ts'
import { createLogger } from '../logger.ts'
import { DEFAULT_AUTOMATION_MAX_CONCURRENT, type AutomationRunner } from './runner.ts'
import { computeNextRunAt } from './schedule.ts'
import { listAutomationRules, updateAutomationNextRunAt } from './store.ts'

const schedulerLog = createLogger('automation-scheduler')

export const MAX_TIMEOUT_MS = 60_000
export const MISFIRE_GRACE_MS = 2 * 60_000
const MIN_TIMEOUT_MS = 200

export interface AutomationSchedulerDeps {
  db: AppDb
  runner: AutomationRunner
  maxConcurrent?: number
  now?: () => number
  onStateChanged?: () => void
}

export interface AutomationScheduler {
  start: () => void
  stop: () => void
  reschedule: () => void
  onSystemResume: () => void
  getNextScheduledAt: () => number | null
}

export function createAutomationScheduler(deps: AutomationSchedulerDeps): AutomationScheduler {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_AUTOMATION_MAX_CONCURRENT)
  const now = deps.now ?? Date.now

  let started = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let nextScheduledAt: number | null = null

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    nextScheduledAt = null
  }

  function checkDueAndSchedule(): void {
    if (!started) return
    clearTimer()

    const currentNow = now()
    const enabledRules = listAutomationRules(deps.db).filter((rule) => rule.enabled)
    if (enabledRules.length === 0) return

    let earliestDueMs: number | null = null
    let changed = false

    const trackEarliest = (dueMs: number | null) => {
      if (dueMs !== null && Number.isFinite(dueMs) && (earliestDueMs === null || dueMs < earliestDueMs)) {
        earliestDueMs = dueMs
      }
    }

    for (const rule of enabledRules) {
      const dueMs = rule.nextRunAt ? Date.parse(rule.nextRunAt) : Number.NaN
      if (!Number.isFinite(dueMs)) {
        const repairedMs = computeNextRunAt(rule.schedule, currentNow)
        const repairedIso = repairedMs === null ? null : new Date(repairedMs).toISOString()
        updateAutomationNextRunAt(deps.db, rule.id, repairedIso, currentNow)
        changed = true
        trackEarliest(repairedMs)
        continue
      }

      if (dueMs <= currentNow) {
        // 先前推并落盘 nextRunAt，避免进程崩溃或重复唤醒造成同一次计划重复触发
        const nextMs = computeNextRunAt(rule.schedule, currentNow)
        const nextIso = nextMs === null ? null : new Date(nextMs).toISOString()
        updateAutomationNextRunAt(deps.db, rule.id, nextIso, currentNow)
        changed = true
        trackEarliest(nextMs)

        if (
          currentNow - dueMs <= MISFIRE_GRACE_MS &&
          !deps.runner.isRunning(rule.id) &&
          deps.runner.getActiveCount() < maxConcurrent
        ) {
          void deps.runner.run({ ...rule, nextRunAt: nextIso }, 'scheduled').catch((err) => {
            schedulerLog.warn('scheduled automation run failed:', { ruleId: rule.id, err })
          })
        }
        continue
      }

      trackEarliest(dueMs)
    }

    if (changed) {
      deps.onStateChanged?.()
    }

    if (earliestDueMs === null) return
    nextScheduledAt = earliestDueMs
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, earliestDueMs - currentNow))
    timer = setTimeout(() => {
      timer = null
      nextScheduledAt = null
      checkDueAndSchedule()
    }, delay)
    timer.unref?.()
  }

  return {
    start() {
      started = true
      checkDueAndSchedule()
    },
    stop() {
      started = false
      clearTimer()
    },
    reschedule() {
      if (!started) return
      checkDueAndSchedule()
    },
    onSystemResume() {
      if (!started) return
      checkDueAndSchedule()
    },
    getNextScheduledAt: () => nextScheduledAt,
  }
}
