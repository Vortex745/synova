import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent'
import { DEFAULT_SANDBOX_MODE, type SandboxMode } from '../../shared/protocol.ts'
import { createLogger } from '../logger.ts'
import type { ApprovalRequester } from './approval-broker.ts'
import { evaluateToolCall, type SandboxProfile } from './policy.ts'

const sandboxLog = createLogger('sandbox')

export interface SandboxGuardOptions {
  profile: SandboxProfile
  cwd: string
  agentDir?: string
  vaultDir?: string
  taskId?: string
  taskTitle?: string
  getSandboxMode?: () => SandboxMode
  requestApproval?: ApprovalRequester
  signal?: AbortSignal
}

export function bindSandboxGuard(pi: ExtensionAPI, options: SandboxGuardOptions): void {
  const getMode = options.getSandboxMode ?? (() => DEFAULT_SANDBOX_MODE)

  pi.on('tool_call', async (event) => {
    const input = (event.input ?? {}) as Record<string, unknown>
    const decision = evaluateToolCall(
      { toolName: event.toolName, input },
      {
        profile: options.profile,
        cwd: options.cwd,
        agentDir: options.agentDir,
        vaultDir: options.vaultDir,
      }
    )

    if (decision.verdict === 'allow') return undefined

    if (decision.verdict === 'deny') {
      sandboxLog.warn('tool blocked by hard policy', {
        profile: options.profile,
        toolName: event.toolName,
        reason: decision.reason,
      })
      return { block: true, reason: decision.reason }
    }

    // verdict === 'ask'
    const mode = getMode()
    if (mode === 'full-access') {
      sandboxLog.info('high-risk tool auto-allowed under full-access mode', {
        taskId: options.taskId,
        toolName: event.toolName,
        category: decision.category,
        summary: decision.summary,
      })
      return undefined
    }

    // 审查模式：无交互审批桥时严格 fail-closed，避免后台无 UI 回落静默放行
    if (!options.requestApproval) {
      sandboxLog.warn('high-risk tool blocked (no interactive approval channel)', {
        taskId: options.taskId,
        toolName: event.toolName,
        category: decision.category,
        reason: decision.reason,
      })
      return {
        block: true,
        reason: `审查模式拦截高危操作（${decision.summary}）：${decision.reason}`,
      }
    }

    const answer = await options.requestApproval({
      taskId: options.taskId ?? 'worker',
      taskTitle: options.taskTitle ?? '后台任务',
      toolName: event.toolName,
      risk: decision.risk,
      summary: decision.summary,
      commandOrPath: decision.commandOrPath,
      reason: decision.reason,
      input,
      signal: options.signal,
    })

    if (answer === 'allow') {
      sandboxLog.info('high-risk tool approved by user', {
        taskId: options.taskId,
        toolName: event.toolName,
        summary: decision.summary,
      })
      return undefined
    }

    sandboxLog.warn('high-risk tool rejected by user or aborted', {
      taskId: options.taskId,
      toolName: event.toolName,
      summary: decision.summary,
    })
    return {
      block: true,
      reason: options.signal?.aborted
        ? '任务已中止，高危操作未执行'
        : `用户已拒绝高危操作（${decision.summary}）：${decision.reason}`,
    }
  })
}

export function createSandboxGuardExtension(options: SandboxGuardOptions): InlineExtension {
  const name = options.profile === 'router-readonly' ? 'synova-router-sandbox' : 'synova-worker-sandbox'
  return {
    name,
    factory: (pi) => {
      bindSandboxGuard(pi, options)
    },
  }
}
