import { assign, fromPromise, setup } from 'xstate'
import type { ApprovalSource } from '../../shared/protocol.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'

export type TaskWorkerOutcome =
  | { status: 'done'; report: string }
  | { status: 'failed'; report: string }
  | { status: 'aborted'; report?: string }
  | { status: 'interrupted'; report?: string }

export interface TaskMachineInput {
  taskId: string
  title: string
  prompt: string
  sessionId?: string
  source?: ApprovalSource
  resumeSessionFile?: string
  initialTurns?: number
}

export interface TaskMachineContext {
  taskId: string
  title: string
  prompt: string
  sessionId?: string
  source?: ApprovalSource
  turnsUsed: number
  sessionFile?: string
  resumeSessionFile?: string
  report?: string
}

export type TaskMachineEvent =
  | { type: 'WORKER_STARTED' }
  | { type: 'TURN_PROGRESS'; turnsUsed: number; sessionFile?: string }
  | { type: 'INTERRUPT' }

export interface TaskMachineAdapters {
  runWorker: (params: { context: TaskMachineContext; signal: AbortSignal }) => Promise<TaskWorkerOutcome>
  awaitWorkerSettled: () => Promise<void>
  onStarted: (context: TaskMachineContext) => void
  onTurnProgress: (params: { taskId: string; turnsUsed: number; sessionFile?: string }) => void
  onFinalize: (params: {
    taskId: string
    title: string
    status: 'done' | 'failed' | 'aborted' | 'interrupted'
    report?: string
    sessionId?: string
  }) => void
}

export function createTaskMachine(adapters: TaskMachineAdapters) {
  return setup({
    types: {
      input: {} as TaskMachineInput,
      context: {} as TaskMachineContext,
      events: {} as TaskMachineEvent,
    },
    guards: {
      outcomeDone: ({ event }) =>
        'output' in event &&
        typeof event.output === 'object' &&
        event.output !== null &&
        'status' in event.output &&
        event.output.status === 'done',
      outcomeInterrupted: ({ event }) =>
        'output' in event &&
        typeof event.output === 'object' &&
        event.output !== null &&
        'status' in event.output &&
        event.output.status === 'interrupted',
      outcomeFailed: ({ event }) =>
        'output' in event &&
        typeof event.output === 'object' &&
        event.output !== null &&
        'status' in event.output &&
        event.output.status === 'failed',
    },
    actors: {
      runWorkerActor: fromPromise<TaskWorkerOutcome, { context: TaskMachineContext }>(({ input, signal }) =>
        adapters.runWorker({ context: input.context, signal })
      ),
      awaitSettledActor: fromPromise(async () => {
        await adapters.awaitWorkerSettled()
      }),
    },
    actions: {
      notifyStarted: ({ context }) => adapters.onStarted(context),
      applyTurnProgress: assign(({ event }) => {
        if (event.type !== 'TURN_PROGRESS') return {}
        return {
          turnsUsed: event.turnsUsed,
          ...(event.sessionFile ? { sessionFile: event.sessionFile } : {}),
        }
      }),
      persistTurnProgress: ({ context, event }) => {
        if (event.type !== 'TURN_PROGRESS') return
        adapters.onTurnProgress({
          taskId: context.taskId,
          turnsUsed: event.turnsUsed,
          sessionFile: event.sessionFile,
        })
      },
      finalizeDone: ({ context, event }) => {
        const report =
          'output' in event &&
          typeof event.output === 'object' &&
          event.output !== null &&
          'report' in event.output &&
          typeof event.output.report === 'string'
            ? event.output.report
            : undefined
        adapters.onFinalize({
          taskId: context.taskId,
          title: context.title,
          status: 'done',
          report,
          sessionId: context.sessionId,
        })
      },
      finalizeFailedOutput: ({ context, event }) => {
        const report =
          'output' in event &&
          typeof event.output === 'object' &&
          event.output !== null &&
          'report' in event.output &&
          typeof event.output.report === 'string'
            ? event.output.report
            : undefined
        adapters.onFinalize({
          taskId: context.taskId,
          title: context.title,
          status: 'failed',
          report,
          sessionId: context.sessionId,
        })
      },
      finalizeFailedError: ({ context, event }) => {
        const err = 'error' in event ? event.error : new Error('unknown worker error')
        adapters.onFinalize({
          taskId: context.taskId,
          title: context.title,
          status: 'failed',
          report: `任务执行异常：${errorMessageOf(err)}`,
          sessionId: context.sessionId,
        })
      },
      finalizeInterrupted: ({ context, event }) => {
        const report =
          'output' in event &&
          typeof event.output === 'object' &&
          event.output !== null &&
          'report' in event.output &&
          typeof event.output.report === 'string'
            ? event.output.report
            : undefined
        adapters.onFinalize({
          taskId: context.taskId,
          title: context.title,
          status: 'interrupted',
          report,
          sessionId: context.sessionId,
        })
      },
      finalizeAborted: ({ context }) => {
        adapters.onFinalize({
          taskId: context.taskId,
          title: context.title,
          status: 'aborted',
          sessionId: context.sessionId,
        })
      },
    },
  }).createMachine({
    id: 'taskLifecycle',
    context: ({ input }) => ({
      taskId: input.taskId,
      title: input.title,
      prompt: input.prompt,
      sessionId: input.sessionId,
      source: input.source,
      turnsUsed: input.initialTurns ?? 0,
      resumeSessionFile: input.resumeSessionFile,
      sessionFile: undefined,
      report: undefined,
    }),
    initial: 'executing',
    states: {
      executing: {
        initial: 'initializing',
        invoke: {
          id: 'worker',
          src: 'runWorkerActor',
          input: ({ context }) => ({ context }),
          onDone: [
            {
              guard: 'outcomeDone',
              target: 'done',
              actions: 'finalizeDone',
            },
            {
              guard: 'outcomeFailed',
              target: 'failed',
              actions: 'finalizeFailedOutput',
            },
            {
              guard: 'outcomeInterrupted',
              target: 'interrupted',
              actions: 'finalizeInterrupted',
            },
            {
              target: 'aborted',
              actions: 'finalizeAborted',
            },
          ],
          onError: {
            target: 'failed',
            actions: 'finalizeFailedError',
          },
        },
        on: {
          TURN_PROGRESS: { actions: ['applyTurnProgress', 'persistTurnProgress'] },
          INTERRUPT: { target: 'aborting' },
        },
        states: {
          initializing: {
            on: {
              WORKER_STARTED: { target: 'running', actions: 'notifyStarted' },
            },
          },
          running: {},
        },
      },
      aborting: {
        invoke: {
          id: 'awaitSettled',
          src: 'awaitSettledActor',
          onDone: { target: 'aborted', actions: 'finalizeAborted' },
          onError: { target: 'aborted', actions: 'finalizeAborted' },
        },
      },
      aborted: { type: 'final' },
      interrupted: { type: 'final' },
      done: { type: 'final' },
      failed: { type: 'final' },
    },
  })
}
