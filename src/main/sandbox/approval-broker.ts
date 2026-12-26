import { randomUUID } from 'node:crypto'
import type { ChatApprovalRequestEvent, SandboxApprovalDecision, SandboxRiskLevel } from '../../shared/protocol.ts'

export interface ApprovalRequestInput {
  taskId: string
  taskTitle: string
  toolName: string
  risk: SandboxRiskLevel
  summary: string
  commandOrPath: string
  reason: string
  signal?: AbortSignal
}

export type ApprovalRequester = (input: ApprovalRequestInput) => Promise<SandboxApprovalDecision>

interface PendingApprovalEntry {
  event: ChatApprovalRequestEvent
  resolve: (decision: SandboxApprovalDecision) => void
  cleanup: () => void
}

export interface ApprovalBroker {
  requestApproval: ApprovalRequester
  resolveApproval: (id: string, decision: SandboxApprovalDecision) => boolean
  approveAllPending: () => void
  abortTaskPending: (taskId: string) => void
  listPending: () => ChatApprovalRequestEvent[]
}

export function createApprovalBroker(onEvent: (event: ChatApprovalRequestEvent) => void): ApprovalBroker {
  const pending = new Map<string, PendingApprovalEntry>()

  function settle(id: string, status: ChatApprovalRequestEvent['status'], decision: SandboxApprovalDecision): boolean {
    const entry = pending.get(id)
    if (!entry) return false
    pending.delete(id)
    entry.cleanup()
    const nextEvent: ChatApprovalRequestEvent = { ...entry.event, status }
    onEvent(nextEvent)
    entry.resolve(decision)
    return true
  }

  function requestApproval(input: ApprovalRequestInput): Promise<SandboxApprovalDecision> {
    if (input.signal?.aborted) {
      return Promise.resolve('deny')
    }
    const id = randomUUID()
    const event: ChatApprovalRequestEvent = {
      id,
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      toolName: input.toolName,
      risk: input.risk,
      summary: input.summary,
      commandOrPath: input.commandOrPath,
      reason: input.reason,
      status: 'pending',
      createdAt: new Date().toISOString(),
    }

    return new Promise<SandboxApprovalDecision>((resolve) => {
      const onAbort = (): void => {
        settle(id, 'aborted', 'deny')
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = (): void => {
        input.signal?.removeEventListener('abort', onAbort)
      }
      pending.set(id, { event, resolve, cleanup })
      onEvent(event)
    })
  }

  function resolveApproval(id: string, decision: SandboxApprovalDecision): boolean {
    return settle(id, decision === 'allow' ? 'approved' : 'rejected', decision)
  }

  function approveAllPending(): void {
    for (const id of [...pending.keys()]) {
      settle(id, 'approved', 'allow')
    }
  }

  function abortTaskPending(taskId: string): void {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.event.taskId === taskId) {
        settle(id, 'aborted', 'deny')
      }
    }
  }

  function listPending(): ChatApprovalRequestEvent[] {
    return [...pending.values()].map((entry) => entry.event)
  }

  return {
    requestApproval,
    resolveApproval,
    approveAllPending,
    abortTaskPending,
    listPending,
  }
}
