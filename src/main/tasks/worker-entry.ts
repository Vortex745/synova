import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { errorMessageOf } from '../chat/pi-shared.ts'
import { loadWorkerEffectiveSkillsWithMap } from '../skills/service.ts'
import type { ApprovalRequester } from '../sandbox/approval-broker.ts'
import type { SandboxApprovalDecision } from '../../shared/protocol.ts'
import {
  mainToWorkerMessageSchema,
  type ChildToMainMessage,
  type MainToWorkerMessage,
  type WorkerStartPayload,
} from './worker-protocol.ts'
import { runWorker } from './worker.ts'

interface ParentPortLike {
  postMessage: (msg: unknown) => void
  on: (event: 'message', handler: (event: { data: unknown }) => void) => void
}

interface ChildTransport {
  post: (msg: ChildToMainMessage) => void
  onMessage: (handler: (raw: unknown) => void) => void
}

function getTransport(): ChildTransport {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort
  if (parentPort) {
    return {
      post: (msg) => parentPort.postMessage(msg),
      onMessage: (handler) => parentPort.on('message', (event) => handler(event.data)),
    }
  }
  return {
    post: (msg) => {
      if (typeof process.send === 'function') process.send(msg)
    },
    onMessage: (handler) => {
      process.on('message', (msg) => handler(msg))
    },
  }
}

function startWorkerChild(): void {
  const transport = getTransport()
  const controller = new AbortController()
  const pendingApprovals = new Map<
    string,
    { resolve: (decision: SandboxApprovalDecision) => void; cleanup: () => void }
  >()
  let taskAccepted = false
  let finalSent = false

  const post = (msg: ChildToMainMessage): void => {
    try {
      transport.post(msg)
    } catch {
      return
    }
  }

  const denyPendingApprovals = (): void => {
    for (const [id, entry] of [...pendingApprovals.entries()]) {
      pendingApprovals.delete(id)
      entry.cleanup()
      entry.resolve('deny')
    }
  }

  controller.signal.addEventListener('abort', denyPendingApprovals, { once: true })

  const requestApprovalBridge: ApprovalRequester = (req) => {
    if (controller.signal.aborted) return Promise.resolve('deny')
    const requestId = randomUUID()
    return new Promise<SandboxApprovalDecision>((resolve) => {
      const onAbort = (): void => {
        const entry = pendingApprovals.get(requestId)
        if (!entry) return
        pendingApprovals.delete(requestId)
        entry.cleanup()
        resolve('deny')
      }
      const cleanup = (): void => {
        controller.signal.removeEventListener('abort', onAbort)
      }
      pendingApprovals.set(requestId, {
        cleanup,
        resolve: (decision) => {
          cleanup()
          resolve(decision)
        },
      })
      controller.signal.addEventListener('abort', onAbort, { once: true })
      post({
        type: 'approval-request',
        requestId,
        toolName: req.toolName,
        risk: req.risk,
        summary: req.summary,
        commandOrPath: req.commandOrPath,
        reason: req.reason,
        ...(req.input ? { input: req.input } : {}),
      })
    })
  }

  const runTask = async (payload: WorkerStartPayload): Promise<void> => {
    const skillsEnabled = payload.skillsEnabled
    try {
      const outcome = await runWorker({
        taskId: payload.taskId,
        taskTitle: payload.title,
        prompt: payload.prompt,
        mode: payload.mode,
        workspaceRoot: payload.workspaceRoot,
        agentDir: payload.agentDir,
        vaultDir: payload.vaultDir,
        sessionDir: payload.sessionDir,
        resumeSessionFile: payload.resumeSessionFile,
        initialTurns: payload.resumeSessionFile ? payload.initialTurns : undefined,
        realModelId: payload.realModelId,
        proxyModel: payload.proxyModel,
        streamDelayMs: payload.streamDelayMs,
        maxTurns: payload.maxTurns,
        signal: controller.signal,
        sandboxDecision: 'remote',
        requestApproval: requestApprovalBridge,
        ...(skillsEnabled && payload.agentDir
          ? {
              resolveSkills: (taskDir: string) =>
                loadWorkerEffectiveSkillsWithMap(skillsEnabled, taskDir, payload.agentDir!, payload.globalSkillsDir),
            }
          : {}),
        onStart: () => post({ type: 'started' }),
        onTurnProgress: ({ turnsUsed, sessionFile }) =>
          post({
            type: 'progress',
            turnsUsed,
            ...(sessionFile ? { sessionFile: basename(sessionFile) } : {}),
          }),
        onActivity: (activity) => post({ type: 'activity', kind: activity.kind, label: activity.label }),
        onNotice: (notice) => post({ type: 'notice', kind: notice.kind, message: notice.message }),
      })
      if (!finalSent) {
        finalSent = true
        post({ type: 'final', outcome })
      }
    } catch (err) {
      if (!finalSent) {
        finalSent = true
        post({
          type: 'final',
          outcome: {
            status: controller.signal.aborted ? 'aborted' : 'failed',
            report: controller.signal.aborted ? '任务已中止' : `Worker 进程异常：${errorMessageOf(err)}`,
          },
        })
      }
    } finally {
      denyPendingApprovals()
      setTimeout(() => process.exit(0), 25)
    }
  }

  transport.onMessage((raw) => {
    const parsed = mainToWorkerMessageSchema.safeParse(raw)
    if (!parsed.success) return
    const msg: MainToWorkerMessage = parsed.data
    if (msg.type === 'cancel') {
      controller.abort()
      return
    }
    if (msg.type === 'approval-decision') {
      const entry = pendingApprovals.get(msg.requestId)
      if (!entry) return
      pendingApprovals.delete(msg.requestId)
      entry.resolve(msg.decision)
      return
    }
    if (msg.type === 'start') {
      if (taskAccepted) return
      taskAccepted = true
      void runTask(msg.payload)
    }
  })

  post({ type: 'ready' })
}

startWorkerChild()
