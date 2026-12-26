import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatApprovalRequestEvent, SandboxMode } from '../../shared/protocol.ts'
import { createApprovalBroker } from './approval-broker.ts'
import { sanitizeSandboxEnv } from './backend.ts'
import { runWorker, WORKER_HIGH_RISK_TRIGGER } from '../tasks/worker.ts'

const tempDirs: string[] = []

function makeWorkspace(): { workspaceRoot: string; outsideFile: string } {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'synova-worker-guard-'))
  tempDirs.push(workspaceRoot)
  const outsideFile = join(workspaceRoot, 'outside-target.txt')
  writeFileSync(outsideFile, 'precious-data', 'utf8')
  return { workspaceRoot, outsideFile }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 临时目录句柄偶发延迟释放，忽略清理告警
    }
  }
})

describe('worker sandbox guard integration', () => {
  it('blocks high-risk bash command fail-closed in review mode without approval broker', async () => {
    const { workspaceRoot, outsideFile } = makeWorkspace()

    const outcome = await runWorker({
      taskId: 'task-fail-closed',
      taskTitle: '无审批拦截测试',
      prompt: WORKER_HIGH_RISK_TRIGGER,
      mode: 'fake',
      workspaceRoot,
      getSandboxMode: () => 'review',
    })

    expect(outcome.status).toBe('failed')
    expect(outcome.report).toContain('拦截')
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('pauses for interactive approval in review mode and rejects when user denies', async () => {
    const { workspaceRoot, outsideFile } = makeWorkspace()
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => {
      events.push(event)
      if (event.status === 'pending') {
        queueMicrotask(() => broker.resolveApproval(event.id, 'deny'))
      }
    })

    const outcome = await runWorker({
      taskId: 'task-deny',
      taskTitle: '拒绝审批测试',
      prompt: WORKER_HIGH_RISK_TRIGGER,
      mode: 'fake',
      workspaceRoot,
      getSandboxMode: () => 'review',
      requestApproval: broker.requestApproval,
    })

    expect(events.some((e) => e.status === 'pending')).toBe(true)
    expect(events.some((e) => e.status === 'rejected')).toBe(true)
    expect(outcome.status).toBe('failed')
    expect(outcome.report).toContain('用户已拒绝')
    expect(existsSync(outsideFile)).toBe(true)
  })

  it('allows high-risk bash command when user clicks allow in review mode', async () => {
    const { workspaceRoot, outsideFile } = makeWorkspace()
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => {
      events.push(event)
      if (event.status === 'pending') {
        queueMicrotask(() => broker.resolveApproval(event.id, 'allow'))
      }
    })

    const outcome = await runWorker({
      taskId: 'task-allow',
      taskTitle: '允许审批测试',
      prompt: WORKER_HIGH_RISK_TRIGGER,
      mode: 'fake',
      workspaceRoot,
      getSandboxMode: () => 'review',
      requestApproval: broker.requestApproval,
    })

    expect(events.some((e) => e.status === 'pending')).toBe(true)
    expect(events.some((e) => e.status === 'approved')).toBe(true)
    expect(outcome.status).toBe('done')
    expect(existsSync(outsideFile)).toBe(false)
  })

  it('executes high-risk command directly without approval prompt in full-access mode', async () => {
    const { workspaceRoot, outsideFile } = makeWorkspace()
    const mode: SandboxMode = 'full-access'
    const events: ChatApprovalRequestEvent[] = []
    const broker = createApprovalBroker((event) => events.push(event))

    const outcome = await runWorker({
      taskId: 'task-full-access',
      taskTitle: '完全访问测试',
      prompt: WORKER_HIGH_RISK_TRIGGER,
      mode: 'fake',
      workspaceRoot,
      getSandboxMode: () => mode,
      requestApproval: broker.requestApproval,
    })

    expect(events).toHaveLength(0)
    expect(outcome.status).toBe('done')
    expect(existsSync(outsideFile)).toBe(false)
  })

  it('strips sensitive API key environment variables in local backend', () => {
    const sanitized = sanitizeSandboxEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      SILICONFLOW_API_KEY: 'sf-secret',
      GITHUB_TOKEN: 'ghp-secret',
      CUSTOM_SAFE_VAR: 'ok',
    })
    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.CUSTOM_SAFE_VAR).toBe('ok')
    expect(sanitized.OPENAI_API_KEY).toBeUndefined()
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined()
    expect(sanitized.SILICONFLOW_API_KEY).toBeUndefined()
    expect(sanitized.GITHUB_TOKEN).toBeUndefined()
  })
})
