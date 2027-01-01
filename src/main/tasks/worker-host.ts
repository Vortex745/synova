import { join } from 'node:path'
import { createRequire } from 'node:module'
import {
  DEFAULT_SANDBOX_MODE,
  type ApprovalSource,
  type SandboxApprovalDecision,
  type SandboxMode,
  type SandboxRiskLevel,
} from '../../shared/protocol.ts'
import { errorMessageOf, type RuntimeProviderSpec } from '../chat/pi-shared.ts'
import type { ModelProxy, ProxyTokenLease } from '../secrets/model-proxy.ts'
import type { ApprovalRequester } from '../sandbox/approval-broker.ts'
import { sanitizeSandboxEnv } from '../sandbox/backend.ts'
import { evaluateToolCall, type PolicyDecision } from '../sandbox/policy.ts'
import type { TaskWorkerOutcome } from './task-machine.ts'
import type { RunWorkerOptions } from './worker.ts'
import {
  childToMainMessageSchema,
  WORKER_CLEANUP_TIMEOUT_MS,
  WORKER_READY_TIMEOUT_MS,
  WORKER_START_TIMEOUT_MS,
  type ChildToMainMessage,
  type MainToWorkerMessage,
  type WorkerStartPayload,
} from './worker-protocol.ts'

const HOST_IM_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

export interface WorkerChildHandle {
  postMessage: (msg: MainToWorkerMessage) => void
  onMessage: (handler: (raw: unknown) => void) => void
  onExit: (handler: (code: number | null) => void) => void
  kill: () => void
}

export type WorkerForker = (entryPath: string, opts?: { agentDir?: string }) => WorkerChildHandle

export interface WorkerHostOptions {
  entryPath?: string
  forkProcess?: WorkerForker
  vaultDir?: string
  modelProxy?: ModelProxy
  getWorkerModelConfig?: () => RuntimeProviderSpec | undefined
  getSandboxMode?: () => SandboxMode
  requestApproval?: ApprovalRequester
  getImApprovalTimeoutMs?: () => number
  getSkillsEnabledMap?: () => Record<string, boolean>
  readyTimeoutMs?: number
  startTimeoutMs?: number
  cleanupTimeoutMs?: number
}

export interface WorkerHost {
  runWorker: (options: RunWorkerOptions) => Promise<TaskWorkerOutcome>
  activeProcessCount: () => number
  shutdown: () => Promise<void>
}

interface ChildApprovalRequest {
  requestId: string
  toolName: string
  risk: SandboxRiskLevel
  summary: string
  commandOrPath: string
  reason: string
  input?: Record<string, unknown>
}

export interface WorkerApprovalDecisionInput {
  policy: PolicyDecision
  sandboxMode: SandboxMode
  source: ApprovalSource
  imTimeoutMs: number
  broker?: ApprovalRequester
  request: {
    taskId: string
    taskTitle: string
    toolName: string
    risk: SandboxRiskLevel
    summary: string
    commandOrPath: string
    reason: string
    input?: Record<string, unknown>
    sessionId?: string
    signal?: AbortSignal
  }
}

export function resolveWorkerApprovalDecision(input: WorkerApprovalDecisionInput): Promise<SandboxApprovalDecision> {
  if (input.policy.verdict === 'deny') return Promise.resolve('deny')
  if (input.policy.verdict === 'allow') return Promise.resolve('allow')
  if (input.sandboxMode === 'full-access') return Promise.resolve('allow')
  if (input.source === 'automation') return Promise.resolve('deny')
  const broker = input.broker
  if (!broker) return Promise.resolve('deny')
  const timeoutMs = input.source !== 'desktop' ? input.imTimeoutMs : undefined
  return broker({
    taskId: input.request.taskId,
    taskTitle: input.request.taskTitle,
    toolName: input.request.toolName,
    risk: input.request.risk,
    summary: input.request.summary,
    commandOrPath: input.request.commandOrPath,
    reason: input.request.reason,
    ...(input.request.input ? { input: input.request.input } : {}),
    ...(input.request.sessionId ? { sessionId: input.request.sessionId } : {}),
    source: input.source,
    ...(input.request.signal ? { signal: input.request.signal } : {}),
    ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeoutMs } : {}),
  }).catch(() => 'deny')
}

interface UtilityProcessLike {
  postMessage: (msg: unknown) => void
  on: (event: string, listener: (...args: never[]) => void) => unknown
  kill: () => boolean
}

const defaultForker: WorkerForker = (entryPath, opts) => {
  const require = createRequire(import.meta.url)
  const electron = require('electron') as {
    utilityProcess?: { fork: (p: string, a: string[], o: object) => UtilityProcessLike }
  }
  if (!electron || typeof electron !== 'object' || !electron.utilityProcess) {
    throw new Error('utilityProcess 不可用：Worker 隔离进程必须在 Electron 主进程启动')
  }
  const sanitizedEnv = sanitizeSandboxEnv(process.env)
  const proc = electron.utilityProcess.fork(entryPath, [], {
    serviceName: 'Synova Worker',
    env: opts?.agentDir ? { ...sanitizedEnv, PI_CODING_AGENT_DIR: opts.agentDir } : sanitizedEnv,
  })
  return {
    postMessage: (msg) => {
      proc.postMessage(msg)
    },
    onMessage: (handler) => {
      proc.on('message', ((message: unknown) => handler(message)) as (...args: never[]) => void)
    },
    onExit: (handler) => {
      proc.on('exit', ((code: number) => handler(code)) as (...args: never[]) => void)
    },
    kill: () => {
      proc.kill()
    },
  }
}

export function createWorkerHost(options: WorkerHostOptions = {}): WorkerHost {
  const entryPath = options.entryPath ?? join(import.meta.dirname, 'worker.mjs')
  const forkProcess = options.forkProcess ?? defaultForker
  const readyTimeoutMs = options.readyTimeoutMs ?? WORKER_READY_TIMEOUT_MS
  const startTimeoutMs = options.startTimeoutMs ?? WORKER_START_TIMEOUT_MS
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? WORKER_CLEANUP_TIMEOUT_MS

  interface ActiveRun {
    cancel: () => void
    promise: Promise<TaskWorkerOutcome>
  }
  const activeRuns = new Set<ActiveRun>()
  let shuttingDown = false
  let shutdownPromise: Promise<void> | null = null

  function runWorker(runOptions: RunWorkerOptions): Promise<TaskWorkerOutcome> {
    if (shuttingDown) {
      return Promise.resolve({ status: 'failed', report: '应用正在退出，后台任务不再启动' })
    }

    let handle: WorkerChildHandle
    try {
      handle = forkProcess(entryPath, runOptions.agentDir ? { agentDir: runOptions.agentDir } : {})
    } catch (err) {
      return Promise.resolve({
        status: 'failed',
        report: `Worker 执行进程创建失败：${errorMessageOf(err)}`,
      })
    }

    const taskController = new AbortController()
    const taskDir = join(runOptions.workspaceRoot, runOptions.taskId)
    const source: ApprovalSource = runOptions.source ?? 'desktop'

    let resolveRun!: (outcome: TaskWorkerOutcome) => void
    const promise = new Promise<TaskWorkerOutcome>((resolve) => {
      resolveRun = resolve
    })
    let cancelFn: () => void = () => {}
    const record: ActiveRun = { cancel: () => cancelFn(), promise }

    {
      let exited = false
      let settled = false
      let readyReceived = false
      let startSent = false
      let startedFlag = false
      let cancelRequested = false
      let finalOutcome: TaskWorkerOutcome | null = null
      let finalBeforeCancel = false
      let failureReason: string | null = null
      let killSent = false
      let readyTimer: ReturnType<typeof setTimeout> | null = null
      let startTimer: ReturnType<typeof setTimeout> | null = null
      let cleanupTimer: ReturnType<typeof setTimeout> | null = null
      let proxyLease: ProxyTokenLease | null = null
      const seenApprovalIds = new Set<string>()

      const post = (msg: MainToWorkerMessage): void => {
        if (exited) return
        try {
          handle.postMessage(msg)
        } catch {
          return
        }
      }

      const clearTimer = (t: ReturnType<typeof setTimeout> | null): void => {
        if (t) clearTimeout(t)
      }

      const killChild = (): void => {
        if (exited || killSent) return
        killSent = true
        try {
          handle.kill()
        } catch {
          return
        }
      }

      const armCleanupTimer = (): void => {
        if (cleanupTimer || exited) return
        cleanupTimer = setTimeout(() => {
          killChild()
        }, cleanupTimeoutMs)
        cleanupTimer.unref?.()
      }

      const doCancel = (): void => {
        if (cancelRequested || settled) return
        cancelRequested = true
        taskController.abort()
        if (exited) return
        post({ type: 'cancel' })
        if (!startSent) killChild()
        else armCleanupTimer()
      }
      cancelFn = doCancel

      const finishOnExit = (code: number | null): void => {
        if (settled) return
        settled = true
        exited = true
        clearTimer(readyTimer)
        clearTimer(startTimer)
        clearTimer(cleanupTimer)
        proxyLease?.revoke()
        proxyLease = null
        taskController.abort()
        runOptions.signal?.removeEventListener('abort', doCancel)

        let outcome: TaskWorkerOutcome
        if (finalOutcome && finalBeforeCancel) {
          outcome = finalOutcome
        } else if (cancelRequested || runOptions.signal?.aborted) {
          outcome = { status: 'aborted', report: '任务已中止' }
        } else if (failureReason) {
          outcome = { status: 'failed', report: failureReason }
        } else if (!startedFlag) {
          outcome = {
            status: 'failed',
            report: `Worker 进程在开始前退出（退出码 ${code ?? 'unknown'}），未产生执行结果`,
          }
        } else {
          outcome = {
            status: 'interrupted',
            report: `Worker 执行进程退出（退出码 ${code ?? 'unknown'}）时未收到最终结果，任务已中断。请核对任务目录已生成的文件后决定是否从断点继续`,
          }
        }
        activeRuns.delete(record)
        resolveRun(outcome)
      }

      const handleApproval = async (req: ChildApprovalRequest): Promise<void> => {
        if (seenApprovalIds.has(req.requestId)) return
        seenApprovalIds.add(req.requestId)
        let policy: PolicyDecision
        try {
          policy = evaluateToolCall(
            { toolName: req.toolName, input: req.input ?? {} },
            {
              profile: 'worker',
              cwd: taskDir,
              agentDir: runOptions.agentDir,
              vaultDir: runOptions.vaultDir ?? options.vaultDir,
            }
          )
        } catch {
          policy = { verdict: 'deny', reason: '策略检查异常' }
        }
        let mode: SandboxMode = DEFAULT_SANDBOX_MODE
        try {
          mode = options.getSandboxMode?.() ?? DEFAULT_SANDBOX_MODE
        } catch {
          mode = DEFAULT_SANDBOX_MODE
        }
        const decision = await resolveWorkerApprovalDecision({
          policy,
          sandboxMode: mode,
          source,
          imTimeoutMs: options.getImApprovalTimeoutMs?.() ?? HOST_IM_APPROVAL_TIMEOUT_MS,
          ...(options.requestApproval ? { broker: options.requestApproval } : {}),
          request: {
            taskId: runOptions.taskId,
            taskTitle: runOptions.taskTitle ?? '后台任务',
            toolName: req.toolName,
            risk: req.risk,
            summary: req.summary,
            commandOrPath: req.commandOrPath,
            reason: req.reason,
            ...(req.input ? { input: req.input } : {}),
            ...(runOptions.sessionId ? { sessionId: runOptions.sessionId } : {}),
            signal: taskController.signal,
          },
        })
        if (!exited) post({ type: 'approval-decision', requestId: req.requestId, decision })
      }

      const onMessage = (raw: unknown): void => {
        if (settled) return
        const parsed = childToMainMessageSchema.safeParse(raw)
        if (!parsed.success) return
        const msg: ChildToMainMessage = parsed.data
        if (msg.type === 'ready') {
          if (readyReceived) return
          readyReceived = true
          clearTimer(readyTimer)
          if (cancelRequested) {
            post({ type: 'cancel' })
            killChild()
            return
          }
          const effectiveVaultDir = runOptions.vaultDir ?? options.vaultDir
          let proxyModel: WorkerStartPayload['proxyModel']
          if (runOptions.mode === 'real' && options.modelProxy) {
            const spec = runOptions.proxyModel ?? options.getWorkerModelConfig?.()
            if (spec) {
              proxyLease = options.modelProxy.issueLease({
                baseUrl: spec.baseUrl,
                apiKey: spec.apiKey === 'not-required' ? '' : spec.apiKey,
              })
              proxyModel = {
                ...spec,
                baseUrl: proxyLease.baseUrl,
                apiKey: proxyLease.token,
              }
            }
          }
          const payload: WorkerStartPayload = {
            taskId: runOptions.taskId,
            title: runOptions.taskTitle ?? '后台任务',
            prompt: runOptions.prompt,
            workspaceRoot: runOptions.workspaceRoot,
            mode: runOptions.mode,
            ...(runOptions.agentDir ? { agentDir: runOptions.agentDir } : {}),
            ...(effectiveVaultDir ? { vaultDir: effectiveVaultDir } : {}),
            ...(runOptions.sessionDir ? { sessionDir: runOptions.sessionDir } : {}),
            ...(runOptions.resumeSessionFile ? { resumeSessionFile: runOptions.resumeSessionFile } : {}),
            initialTurns: runOptions.initialTurns ?? 0,
            ...(runOptions.realModelId ? { realModelId: runOptions.realModelId } : {}),
            ...(proxyModel ? { proxyModel } : {}),
            ...(runOptions.streamDelayMs !== undefined ? { streamDelayMs: runOptions.streamDelayMs } : {}),
            ...(runOptions.maxTurns !== undefined ? { maxTurns: runOptions.maxTurns } : {}),
            ...(options.getSkillsEnabledMap ? { skillsEnabled: options.getSkillsEnabledMap() } : {}),
          }
          post({ type: 'start', payload })
          startSent = true
          startTimer = setTimeout(() => {
            if (!startedFlag && !finalOutcome) {
              failureReason = 'Worker 会话初始化超时'
              killChild()
            }
          }, startTimeoutMs)
          startTimer.unref?.()
          return
        }
        if (msg.type === 'started') {
          if (startedFlag) return
          startedFlag = true
          clearTimer(startTimer)
          try {
            runOptions.onStart?.()
          } catch {
            return
          }
          return
        }
        if (msg.type === 'progress') {
          runOptions.onTurnProgress?.({
            turnsUsed: msg.turnsUsed,
            ...(msg.sessionFile ? { sessionFile: msg.sessionFile } : {}),
          })
          return
        }
        if (msg.type === 'activity') {
          runOptions.onActivity?.({ kind: msg.kind, label: msg.label })
          return
        }
        if (msg.type === 'notice') {
          runOptions.onNotice?.({ kind: msg.kind, message: msg.message })
          return
        }
        if (msg.type === 'approval-request') {
          void handleApproval(msg)
          return
        }
        if (msg.type === 'final') {
          if (finalOutcome) return
          finalOutcome = msg.outcome
          finalBeforeCancel = !cancelRequested
          clearTimer(startTimer)
          armCleanupTimer()
        }
      }

      handle.onMessage(onMessage)
      handle.onExit(finishOnExit)
      runOptions.signal?.addEventListener('abort', doCancel, { once: true })

      readyTimer = setTimeout(() => {
        if (!readyReceived && !exited) {
          failureReason = 'Worker 进程启动就绪超时'
          killChild()
        }
      }, readyTimeoutMs)
      readyTimer.unref?.()

      activeRuns.add(record)
      if (runOptions.signal?.aborted) doCancel()
    }

    return promise
  }

  return {
    runWorker,
    activeProcessCount: () => activeRuns.size,
    shutdown: async () => {
      if (shutdownPromise) return shutdownPromise
      shuttingDown = true
      shutdownPromise = (async () => {
        for (const r of [...activeRuns]) r.cancel()
        await Promise.allSettled([...activeRuns].map((r) => r.promise))
      })()
      return shutdownPromise
    },
  }
}
