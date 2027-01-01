import { assign, fromPromise, setup } from 'xstate'
import type { ApprovalSource } from '../../shared/protocol.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'

export type TaskWorkerOutcome =
  | { status: 'done'; report: string }
  | { status: 'failed'; report: string }
  | { status: 'aborted' }

export interface TaskMachineInput {
  taskId: string
  title: string
  prompt: string
  sessionId?: string
  source?: ApprovalSource
  initialStatus: 'queued' | 'aborted' | 'interrupted'
  resumeSessionFile?: string
  initialTurns?: number
}

export interface TaskMachineContext {
  taskId: string
  title: string
  prompt: string
  sessionId?: string
  source?: ApprovalSource
  initialStatus: 'queued' | 'aborted' | 'interrupted'
  turnsUsed: number
  sessionFile?: string
  resumeSessionFile?: string
  report?: string
  resumable: boolean
}

export type TaskMachineEvent =
  | { type: 'WORKER_STARTED' }
  | { type: 'TURN_PROGRESS'; turnsUsed: number; sessionFile?: string }
  | { type: 'INTERRUPT' }
  | { type: 'RESUME'; resumeSessionFile: string; initialTurns: number; prompt: string; source?: ApprovalSource }

export interface TaskMachineAdapters {
  runWorker: (params: { context: TaskMachineContext; signal: AbortSignal }) => Promise<TaskWorkerOutcome>
  awaitWorkerSettled: () => Promise<void>
  canResumeFile: (resumeSessionFile: string) => boolean
  onStarted: (context: TaskMachineContext) => void
  onResumeStarted: (context: TaskMachineContext) => void
  onTurnProgress: (params: { taskId: string; turnsUsed: number; sessionFile?: string }) => void
  onFinalize: (params: {
    taskId: string
    title: string
    status: 'done' | 'failed' | 'aborted'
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
      isInitialAborted: ({ context }) => context.initialStatus === 'aborted',
      isInitialInterrupted: ({ context }) => context.initialStatus === 'interrupted',
      canResumeEvent: ({ event }) => event.type === 'RESUME' && adapters.canResumeFile(event.resumeSessionFile),
      outcomeDone: ({ event }) =>
        'output' in event &&
        typeof event.output === 'object' &&
        event.output !== null &&
        'status' in event.output &&
        event.output.status === 'done',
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
      notifyResumeStarted: ({ context }) => adapters.onResumeStarted(context),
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
      applyResumeInput: assign(({ event }) => {
        if (event.type !== 'RESUME') return {}
        return {
          prompt: event.prompt,
          resumeSessionFile: event.resumeSessionFile,
          turnsUsed: event.initialTurns,
          report: undefined,
          source: event.source,
          resumable: true,
        }
      }),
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
      initialStatus: input.initialStatus,
      turnsUsed: input.initialTurns ?? 0,
      resumeSessionFile: input.resumeSessionFile,
      sessionFile: undefined,
      report: undefined,
      resumable: Boolean(input.resumeSessionFile),
    }),
    initial: 'boot',
    states: {
      boot: {
        always: [
          { guard: 'isInitialAborted', target: 'aborted' },
          { guard: 'isInitialInterrupted', target: 'interrupted' },
          { target: 'executing' },
        ],
      },
      executing: {
        initial: 'queued',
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
          queued: {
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
      aborted: {
        on: {
          RESUME: {
            guard: 'canResumeEvent',
            target: '#taskLifecycle.executing.running',
            actions: ['applyResumeInput', 'notifyResumeStarted'],
          },
        },
      },
      interrupted: {
        on: {
          RESUME: {
            guard: 'canResumeEvent',
            target: '#taskLifecycle.executing.running',
            actions: ['applyResumeInput', 'notifyResumeStarted'],
          },
        },
      },
      done: { type: 'final' },
      failed: { type: 'final' },
    },
  })
}
