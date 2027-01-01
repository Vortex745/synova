import { randomUUID } from 'node:crypto'
import type {
  ApprovalSource,
  ChatApprovalRequestEvent,
  SandboxApprovalDecision,
  SandboxRiskLevel,
} from '../../shared/protocol.ts'

export interface ApprovalRequestInput {
  taskId: string
  taskTitle: string
  toolName: string
  risk: SandboxRiskLevel
  summary: string
  commandOrPath: string
  reason: string
  /** 工具原始参数：供主进程重算硬策略，不进审批事件 UI 载荷 */
  input?: Record<string, unknown>
  signal?: AbortSignal
  sessionId?: string
  source?: ApprovalSource
  timeoutMs?: number
}

export type ApprovalRequester = (input: ApprovalRequestInput) => Promise<SandboxApprovalDecision>

export type ApprovalEventListener = (event: ChatApprovalRequestEvent) => void

export type ResolveBySessionResult =
  | { kind: 'resolved'; event: ChatApprovalRequestEvent; decision: SandboxApprovalDecision }
  | { kind: 'none' }
  | { kind: 'ambiguous'; pending: ChatApprovalRequestEvent[] }
  | { kind: 'not_found'; pending: ChatApprovalRequestEvent[] }

interface PendingApprovalEntry {
  event: ChatApprovalRequestEvent
  resolve: (decision: SandboxApprovalDecision) => void
  cleanup: () => void
}

export interface ApprovalBroker {
  requestApproval: ApprovalRequester
  resolveApproval: (id: string, decision: SandboxApprovalDecision) => boolean
  resolveBySession: (sessionId: string, decision: SandboxApprovalDecision, shortCode?: string) => ResolveBySessionResult
  approveAllPending: () => void
  abortTaskPending: (taskId: string) => void
  abortSessionPending: (sessionId: string) => void
  listPending: (sessionId?: string) => ChatApprovalRequestEvent[]
  subscribe: (listener: ApprovalEventListener) => () => void
}

export function createApprovalBroker(onEvent?: ApprovalEventListener): ApprovalBroker {
  const pending = new Map<string, PendingApprovalEntry>()
  const listeners = new Set<ApprovalEventListener>()
  if (onEvent) listeners.add(onEvent)
  let shortCodeSeq = 0

  function emit(event: ChatApprovalRequestEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  function settle(
    id: string,
    status: ChatApprovalRequestEvent['status'],
    decision: SandboxApprovalDecision
  ): ChatApprovalRequestEvent | undefined {
    const entry = pending.get(id)
    if (!entry) return undefined
    pending.delete(id)
    entry.cleanup()
    const nextEvent: ChatApprovalRequestEvent = { ...entry.event, status }
    emit(nextEvent)
    entry.resolve(decision)
    return nextEvent
  }

  function requestApproval(input: ApprovalRequestInput): Promise<SandboxApprovalDecision> {
    if (input.signal?.aborted) {
      return Promise.resolve('deny')
    }
    const id = randomUUID()
    shortCodeSeq += 1
    const shortCode = `A${shortCodeSeq}`
    const now = Date.now()
    const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : undefined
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
      createdAt: new Date(now).toISOString(),
      shortCode,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(timeoutMs ? { expiresAt: new Date(now + timeoutMs).toISOString() } : {}),
    }

    return new Promise<SandboxApprovalDecision>((resolve) => {
      const onAbort = (): void => {
        settle(id, 'aborted', 'deny')
      }
      let timer: ReturnType<typeof setTimeout> | null = null
      if (timeoutMs) {
        timer = setTimeout(() => {
          settle(id, 'timed_out', 'deny')
        }, timeoutMs)
        timer.unref?.()
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = (): void => {
        input.signal?.removeEventListener('abort', onAbort)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
      pending.set(id, { event, resolve, cleanup })
      emit(event)
    })
  }

  function resolveApproval(id: string, decision: SandboxApprovalDecision): boolean {
    return settle(id, decision === 'allow' ? 'approved' : 'rejected', decision) !== undefined
  }

  function listPending(sessionId?: string): ChatApprovalRequestEvent[] {
    const items = [...pending.values()].map((entry) => entry.event)
    if (!sessionId) return items
    return items.filter((item) => item.sessionId === sessionId)
  }

  function resolveBySession(
    sessionId: string,
    decision: SandboxApprovalDecision,
    shortCode?: string
  ): ResolveBySessionResult {
    const matching = listPending(sessionId)
    if (matching.length === 0) return { kind: 'none' }
    if (shortCode) {
      const normalized = shortCode.trim().replace(/^#/, '').toUpperCase()
      const target = matching.find((item) => item.shortCode?.toUpperCase() === normalized)
      if (!target) return { kind: 'not_found', pending: matching }
      const settled = settle(target.id, decision === 'allow' ? 'approved' : 'rejected', decision)
      return settled ? { kind: 'resolved', event: settled, decision } : { kind: 'none' }
    }
    if (matching.length > 1) {
      return { kind: 'ambiguous', pending: matching }
    }
    const target = matching[0]!
    const settled = settle(target.id, decision === 'allow' ? 'approved' : 'rejected', decision)
    return settled ? { kind: 'resolved', event: settled, decision } : { kind: 'none' }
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

  function abortSessionPending(sessionId: string): void {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.event.sessionId === sessionId) {
        settle(id, 'aborted', 'deny')
      }
    }
  }

  function subscribe(listener: ApprovalEventListener): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    requestApproval,
    resolveApproval,
    resolveBySession,
    approveAllPending,
    abortTaskPending,
    abortSessionPending,
    listPending,
    subscribe,
  }
}
