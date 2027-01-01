import { assign, fromPromise, setup } from 'xstate'

export type DesktopTarget =
  | { kind: 'new'; cancelPending?: boolean }
  | { kind: 'resume'; sessionId: string; cancelPending?: boolean }
  | { kind: 'default'; cancelPending?: boolean }

export interface DesktopAcquireResult {
  sessionId: string
  /** 是否在本次 acquire 中真正切到了新会话或新创建（用于决定是否触发 onSessionBoundary） */
  didSwitch: boolean
}

export interface DesktopLifecycleContext {
  activeSessionId: string | null
  lastPushedSessionId: string | null
  inflightTarget: DesktopTarget | null
  queuedTarget: DesktopTarget | null
  pendingPushHistory: boolean
  configRevision: number
  lastError: string | null
}

export type DesktopLifecycleEvent =
  | { type: 'ENSURE' }
  | { type: 'SWITCH_SESSION'; sessionId: string; cancelPending?: boolean }
  | { type: 'NEW_SESSION'; cancelPending?: boolean }
  | { type: 'REBUILD_IF_IDLE'; configRevision: number }
  | { type: 'DETACH_FOR_DELETE' }
  | { type: 'MARK_PUSHED'; sessionId: string }
  | { type: 'FLUSH_RENDERER_READY' }
  | { type: 'DISPOSE_ALL' }

export interface DesktopLifecycleAdapters {
  acquire: (target: DesktopTarget) => Promise<DesktopAcquireResult>
  isActiveIdle: () => boolean
  releaseDesktopHolder: (sessionId: string) => void
  onCommit: (params: {
    sessionId: string
    target: DesktopTarget | null
    pushHistory: boolean
    didSwitch: boolean
  }) => void
  onPushCurrentHistory: (sessionId: string) => void
  onBeforeAcquire?: (target: DesktopTarget) => void
  /** 释放桌面持有权前回调：仅在用户确认取消桌面追问（cancelPending=true）时清理桌面缓冲追问并保存草稿 */
  beforeReleaseDesktop?: (sessionId: string, cancelPending: boolean) => void
}

function sameResumeTarget(target: DesktopTarget | null, sessionId: string): boolean {
  return target !== null && target.kind === 'resume' && target.sessionId === sessionId
}

export function createDesktopLifecycleMachine(adapters: DesktopLifecycleAdapters) {
  return setup({
    types: {
      context: {} as DesktopLifecycleContext,
      events: {} as DesktopLifecycleEvent,
    },
    guards: {
      hasQueuedMatchingOutput: ({ context, event }) => {
        if (!context.queuedTarget) return false
        const out = 'output' in event ? (event.output as DesktopAcquireResult) : null
        return Boolean(out && sameResumeTarget(context.queuedTarget, out.sessionId))
      },
      hasQueuedDifferentTarget: ({ context, event }) => {
        if (!context.queuedTarget) return false
        const out = 'output' in event ? (event.output as DesktopAcquireResult) : null
        return !out || !sameResumeTarget(context.queuedTarget, out.sessionId)
      },
      hasQueuedTarget: ({ context }) => context.queuedTarget !== null,
      isSameSessionAndPushed: ({ context, event }) =>
        event.type === 'SWITCH_SESSION' &&
        event.sessionId === context.activeSessionId &&
        event.sessionId === context.lastPushedSessionId,
      isSameSessionUnpushed: ({ context, event }) =>
        event.type === 'SWITCH_SESSION' &&
        event.sessionId === context.activeSessionId &&
        event.sessionId !== context.lastPushedSessionId,
      canRebuildIdle: ({ context }) =>
        context.activeSessionId !== null && context.queuedTarget === null && adapters.isActiveIdle(),
    },
    actors: {
      acquireDesktopRouter: fromPromise<DesktopAcquireResult, { target: DesktopTarget }>(({ input }) =>
        adapters.acquire(input.target)
      ),
    },
    actions: {
      beginDefaultAcquire: assign(() => {
        const target: DesktopTarget = { kind: 'default' }
        adapters.onBeforeAcquire?.(target)
        return {
          inflightTarget: target,
          queuedTarget: null,
          lastError: null,
        }
      }),
      beginSwitchAcquire: assign(({ context, event }) => {
        if (event.type !== 'SWITCH_SESSION') return {}
        if (context.activeSessionId) {
          adapters.beforeReleaseDesktop?.(context.activeSessionId, Boolean(event.cancelPending))
          adapters.releaseDesktopHolder(context.activeSessionId)
        }
        const target: DesktopTarget = {
          kind: 'resume',
          sessionId: event.sessionId,
          ...(event.cancelPending ? { cancelPending: true } : {}),
        }
        adapters.onBeforeAcquire?.(target)
        return {
          inflightTarget: target,
          queuedTarget: null,
          pendingPushHistory: true,
          lastError: null,
        }
      }),
      beginNewAcquire: assign(({ context, event }) => {
        const cancelPending = event.type === 'NEW_SESSION' && Boolean(event.cancelPending)
        if (context.activeSessionId) {
          adapters.beforeReleaseDesktop?.(context.activeSessionId, cancelPending)
          adapters.releaseDesktopHolder(context.activeSessionId)
        }
        const target: DesktopTarget = { kind: 'new', ...(cancelPending ? { cancelPending: true } : {}) }
        adapters.onBeforeAcquire?.(target)
        return {
          inflightTarget: target,
          queuedTarget: null,
          pendingPushHistory: true,
          lastError: null,
        }
      }),
      beginRebuildAcquire: assign(({ context, event }) => {
        if (event.type !== 'REBUILD_IF_IDLE' || !context.activeSessionId) return {}
        adapters.releaseDesktopHolder(context.activeSessionId)
        const target: DesktopTarget = { kind: 'resume', sessionId: context.activeSessionId }
        return {
          inflightTarget: target,
          queuedTarget: null,
          pendingPushHistory: false,
          configRevision: event.configRevision,
          lastError: null,
        }
      }),
      queueSwitchTarget: assign(({ event }) =>
        event.type === 'SWITCH_SESSION'
          ? {
              queuedTarget: {
                kind: 'resume',
                sessionId: event.sessionId,
                ...(event.cancelPending ? { cancelPending: true } : {}),
              },
              pendingPushHistory: true,
            }
          : {}
      ),
      queueNewTarget: assign(({ event }) => ({
        queuedTarget: {
          kind: 'new',
          ...(event.type === 'NEW_SESSION' && event.cancelPending ? { cancelPending: true } : {}),
        },
        pendingPushHistory: true,
      })),
      markPendingPush: assign({ pendingPushHistory: true }),
      markPushed: assign(({ event }) => (event.type === 'MARK_PUSHED' ? { lastPushedSessionId: event.sessionId } : {})),
      pushCurrentIfUnpushed: assign(({ context }) => {
        if (!context.activeSessionId) return {}
        adapters.onPushCurrentHistory(context.activeSessionId)
        return { lastPushedSessionId: context.activeSessionId }
      }),
      promoteQueuedAfterDiscard: assign(({ context, event }) => {
        const out = 'output' in event ? (event.output as DesktopAcquireResult) : null
        const nextTarget = context.queuedTarget
        if (out) {
          adapters.beforeReleaseDesktop?.(out.sessionId, Boolean(nextTarget?.cancelPending))
          adapters.releaseDesktopHolder(out.sessionId)
        }
        if (nextTarget) adapters.onBeforeAcquire?.(nextTarget)
        return {
          inflightTarget: nextTarget,
          queuedTarget: null,
          pendingPushHistory: true,
        }
      }),
      promoteQueuedAfterError: assign(({ context }) => {
        const nextTarget = context.queuedTarget
        if (nextTarget) adapters.onBeforeAcquire?.(nextTarget)
        return {
          inflightTarget: nextTarget,
          queuedTarget: null,
          pendingPushHistory: true,
        }
      }),
      commitReady: assign(({ context, event }) => {
        const out = 'output' in event ? (event.output as DesktopAcquireResult) : null
        if (!out) return {}
        const target = context.queuedTarget ?? context.inflightTarget
        const pushHistory = context.pendingPushHistory
        adapters.onCommit({
          sessionId: out.sessionId,
          target,
          pushHistory,
          didSwitch: out.didSwitch,
        })
        return {
          activeSessionId: out.sessionId,
          lastPushedSessionId: pushHistory ? out.sessionId : context.lastPushedSessionId,
          inflightTarget: null,
          queuedTarget: null,
          pendingPushHistory: false,
          lastError: null,
        }
      }),
      recordError: assign(({ event }) => ({
        inflightTarget: null,
        lastError: 'error' in event && event.error instanceof Error ? event.error.message : '桌面会话初始化失败',
      })),
      detachCurrent: assign(({ context }) => {
        if (context.activeSessionId) adapters.releaseDesktopHolder(context.activeSessionId)
        return {
          activeSessionId: null,
          lastPushedSessionId: null,
          inflightTarget: null,
          queuedTarget: null,
          pendingPushHistory: false,
        }
      }),
      resetAll: assign({
        activeSessionId: null,
        lastPushedSessionId: null,
        inflightTarget: null,
        queuedTarget: null,
        pendingPushHistory: false,
        lastError: null,
      }),
    },
  }).createMachine({
    id: 'desktopLifecycle',
    context: {
      activeSessionId: null,
      lastPushedSessionId: null,
      inflightTarget: null,
      queuedTarget: null,
      pendingPushHistory: false,
      configRevision: 0,
      lastError: null,
    },
    initial: 'unloaded',
    on: {
      DISPOSE_ALL: { target: '.unloaded', actions: 'resetAll' },
      MARK_PUSHED: { actions: 'markPushed' },
    },
    states: {
      unloaded: {
        on: {
          ENSURE: { target: 'acquiring', actions: 'beginDefaultAcquire' },
          SWITCH_SESSION: { target: 'acquiring', actions: 'beginSwitchAcquire' },
          NEW_SESSION: { target: 'acquiring', actions: 'beginNewAcquire' },
        },
      },
      acquiring: {
        invoke: {
          id: 'acquireDesktop',
          src: 'acquireDesktopRouter',
          input: ({ context }) => ({ target: context.inflightTarget ?? { kind: 'default' } }),
          onDone: [
            {
              guard: 'hasQueuedMatchingOutput',
              target: 'ready',
              actions: 'commitReady',
            },
            {
              guard: 'hasQueuedDifferentTarget',
              target: 'acquiring',
              reenter: true,
              actions: 'promoteQueuedAfterDiscard',
            },
            {
              target: 'ready',
              actions: 'commitReady',
            },
          ],
          onError: [
            {
              guard: 'hasQueuedTarget',
              target: 'acquiring',
              reenter: true,
              actions: 'promoteQueuedAfterError',
            },
            {
              target: 'failed',
              actions: 'recordError',
            },
          ],
        },
        on: {
          SWITCH_SESSION: { actions: 'queueSwitchTarget' },
          NEW_SESSION: { actions: 'queueNewTarget' },
          FLUSH_RENDERER_READY: { actions: 'markPendingPush' },
          DETACH_FOR_DELETE: { target: 'unloaded', actions: 'detachCurrent' },
        },
      },
      ready: {
        on: {
          SWITCH_SESSION: [
            { guard: 'isSameSessionAndPushed' },
            { guard: 'isSameSessionUnpushed', actions: 'pushCurrentIfUnpushed' },
            { target: 'acquiring', actions: 'beginSwitchAcquire' },
          ],
          NEW_SESSION: { target: 'acquiring', actions: 'beginNewAcquire' },
          REBUILD_IF_IDLE: {
            guard: 'canRebuildIdle',
            target: 'acquiring',
            actions: 'beginRebuildAcquire',
          },
          DETACH_FOR_DELETE: { target: 'unloaded', actions: 'detachCurrent' },
        },
      },
      failed: {
        on: {
          ENSURE: { target: 'acquiring', actions: 'beginDefaultAcquire' },
          SWITCH_SESSION: { target: 'acquiring', actions: 'beginSwitchAcquire' },
          NEW_SESSION: { target: 'acquiring', actions: 'beginNewAcquire' },
        },
      },
    },
  })
}

export interface DeleteUndoInput {
  id: string
  fileName: string
  originalPath: string
  stagedPath: string
  wasCurrent: boolean
  undoMs: number
}

export type DeleteUndoEvent = { type: 'UNDO' } | { type: 'FLUSH' }

export interface DeleteUndoCallbacks {
  onCommit: (input: DeleteUndoInput, sync: boolean) => void
  onRestore: (input: DeleteUndoInput) => void
}

export function createDeleteUndoMachine(callbacks: DeleteUndoCallbacks) {
  return setup({
    types: {
      input: {} as DeleteUndoInput,
      context: {} as DeleteUndoInput,
      events: {} as DeleteUndoEvent,
    },
    delays: {
      undoDelay: ({ context }) => Math.max(0, context.undoMs),
    },
    actions: {
      commitAsync: ({ context }) => callbacks.onCommit(context, false),
      commitSync: ({ context }) => callbacks.onCommit(context, true),
      restore: ({ context }) => callbacks.onRestore(context),
    },
  }).createMachine({
    id: 'deleteUndo',
    context: ({ input }) => input,
    initial: 'waitingUndo',
    states: {
      waitingUndo: {
        after: {
          undoDelay: {
            target: 'committed',
            actions: 'commitAsync',
          },
        },
        on: {
          UNDO: { target: 'restored', actions: 'restore' },
          FLUSH: { target: 'committed', actions: 'commitSync' },
        },
      },
      committed: { type: 'final' },
      restored: { type: 'final' },
    },
  })
}
