import type {
  AutomationImDeliveryResult,
  AutomationPushTarget,
  AutomationRuleView,
  AutomationRunTrigger,
  AutomationRunView,
} from '../../shared/protocol.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'
import type { SessionReplyResult } from '../chat/session-hub.ts'
import type { AppDb } from '../db/client.ts'
import {
  finishAutomationRun,
  getAutomationRule,
  insertAutomationRun,
  pruneOldArchivedRuns,
  recordRuleRunOutcome,
} from './store.ts'

export const DEFAULT_AUTOMATION_MAX_CONCURRENT = 2
const SUMMARY_MAX_CHARS = 600
const PUSH_BODY_MAX_CHARS = 8000

export interface AutomationRunnerDeps {
  db: AppDb
  hasSession: (sessionId: string) => boolean
  runTurn: (params: {
    prompt: string
    sessionId: string
    onSessionCreated?: (sessionId: string) => void
  }) => Promise<SessionReplyResult>
  expandSkills?: (prompt: string, skillIds: string[]) => string | Promise<string>
  pushImText?: (target: AutomationPushTarget, text: string) => Promise<{ ok: true } | { ok: false; error: string }>
  onStateChanged?: () => void
  onRunFinished?: (run: AutomationRunView, rule: AutomationRuleView) => void
  maxConcurrent?: number
  now?: () => number
}

export interface AutomationRunner {
  run: (rule: AutomationRuleView, trigger: AutomationRunTrigger) => Promise<AutomationRunView | null>
  isRunning: (ruleId: string) => boolean
  getActiveCount: () => number
}

export function createAutomationRunner(deps: AutomationRunnerDeps): AutomationRunner {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_AUTOMATION_MAX_CONCURRENT)
  const now = deps.now ?? Date.now
  const runningRuleIds = new Set<string>()

  async function deliverResults(
    rule: AutomationRuleView,
    status: 'done' | 'failed',
    trimmedText: string,
    error: string | null
  ): Promise<AutomationImDeliveryResult[]> {
    if (rule.pushTargets.length === 0 || !deps.pushImText) return []
    const body =
      status === 'done'
        ? trimmedText.slice(0, PUSH_BODY_MAX_CHARS) || '（无文本输出）'
        : `运行失败：${error ?? '未知错误'}`
    const pushBody = `【自动化】${rule.name}\n${body}`

    const deliveries: AutomationImDeliveryResult[] = []
    for (const target of rule.pushTargets) {
      const sentAt = new Date(now()).toISOString()
      try {
        const result = await deps.pushImText(target, pushBody)
        if (result.ok) {
          deliveries.push({
            channel: target.channel,
            chatId: target.chatId,
            label: target.label,
            status: 'sent',
            sentAt,
          })
        } else {
          deliveries.push({
            channel: target.channel,
            chatId: target.chatId,
            label: target.label,
            status: 'failed',
            error: result.error,
            sentAt,
          })
        }
      } catch (err) {
        deliveries.push({
          channel: target.channel,
          chatId: target.chatId,
          label: target.label,
          status: 'failed',
          error: errorMessageOf(err),
          sentAt,
        })
      }
    }
    return deliveries
  }

  async function runSingleTarget(
    rule: AutomationRuleView,
    trigger: AutomationRunTrigger,
    targetSessionId: string | null,
    finalPrompt: string | null,
    promptError: string | null
  ): Promise<{
    run: AutomationRunView | undefined
    status: 'done' | 'failed'
    finishedNow: number
    finishedAt: string
  }> {
    const startedAt = new Date(now()).toISOString()
    const startedRun = insertAutomationRun(deps.db, {
      automationId: rule.id,
      automationName: rule.name,
      trigger,
      startedAt,
      sessionId: targetSessionId,
      promotedAt: startedAt,
    })
    deps.onStateChanged?.()

    let status: 'done' | 'failed' = 'done'
    let trimmedText = ''
    let summary = ''
    let error: string | null = null

    try {
      if (!targetSessionId) {
        status = 'failed'
        error = '未配置运行会话，请编辑规则添加会话'
      } else if (!deps.hasSession(targetSessionId)) {
        status = 'failed'
        error = '目标会话已删除，请编辑规则重新选择'
      } else if (promptError !== null || finalPrompt === null) {
        status = 'failed'
        error = promptError ?? '提示词构建失败'
      } else {
        const reply = await deps.runTurn({
          prompt: finalPrompt,
          sessionId: targetSessionId,
        })
        trimmedText = reply.text.trim()
        summary = trimmedText.slice(0, SUMMARY_MAX_CHARS)
        if (reply.stopReason === 'error') {
          status = 'failed'
          error = trimmedText || '模型执行失败'
        } else if (reply.stopReason === 'aborted') {
          status = 'failed'
          error = '运行已中止'
        }
      }
    } catch (err) {
      status = 'failed'
      error = errorMessageOf(err)
    }

    const imDelivery = await deliverResults(rule, status, trimmedText, error)
    const finishedNow = now()
    const finishedAt = new Date(finishedNow).toISOString()
    const finishedRun = finishAutomationRun(deps.db, startedRun.id, {
      status,
      summary,
      error,
      imDelivery,
      finishedAt,
    })
    return { run: finishedRun, status, finishedNow, finishedAt }
  }

  async function run(rule: AutomationRuleView, trigger: AutomationRunTrigger): Promise<AutomationRunView | null> {
    if (runningRuleIds.has(rule.id) || runningRuleIds.size >= maxConcurrent) {
      return null
    }
    runningRuleIds.add(rule.id)

    let lastRun: AutomationRunView | undefined
    let anyFailed = false
    let lastFinishedNow = now()
    let lastFinishedAt = new Date(lastFinishedNow).toISOString()
    const finishedRuns: AutomationRunView[] = []

    try {
      let finalPrompt: string | null = rule.prompt
      let promptError: string | null = null
      if (rule.sessionIds.length > 0 && rule.skillIds.length > 0 && deps.expandSkills) {
        try {
          finalPrompt = await deps.expandSkills(rule.prompt, rule.skillIds)
        } catch (err) {
          finalPrompt = null
          promptError = errorMessageOf(err)
        }
      }

      const targets: Array<string | null> = rule.sessionIds.length > 0 ? rule.sessionIds : [null]
      for (const targetSessionId of targets) {
        const result = await runSingleTarget(rule, trigger, targetSessionId, finalPrompt, promptError)
        lastFinishedNow = result.finishedNow
        lastFinishedAt = result.finishedAt
        if (result.status === 'failed') anyFailed = true
        if (result.run) {
          lastRun = result.run
          finishedRuns.push(result.run)
        }
        deps.onStateChanged?.()
      }

      // 不传 nextRunAt，避免手动运行或收尾时覆盖调度器已前推的下一次计划时间
      recordRuleRunOutcome(deps.db, rule.id, {
        status: anyFailed ? 'failed' : 'done',
        lastRunAt: lastFinishedAt,
        nowMs: lastFinishedNow,
      })
      pruneOldArchivedRuns(deps.db)
    } finally {
      runningRuleIds.delete(rule.id)
    }

    const updatedRule = getAutomationRule(deps.db, rule.id) ?? rule
    deps.onStateChanged?.()
    for (const finished of finishedRuns) {
      deps.onRunFinished?.(finished, updatedRule)
    }
    return lastRun ?? null
  }

  return {
    run,
    isRunning: (ruleId) => runningRuleIds.has(ruleId),
    getActiveCount: () => runningRuleIds.size,
  }
}
