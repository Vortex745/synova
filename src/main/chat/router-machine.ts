import type { ImageContent } from '@earendil-works/pi-ai'
import { assign, enqueueActions, setup } from 'xstate'
import type { ChatStopReason } from '../../shared/protocol.ts'

export interface BufferedItem {
  id: string
  text: string
  images?: ImageContent[]
}

export interface RouterMachineContext {
  currentIds: string[]
  pendingBuffer: BufferedItem[]
  doneIds: Set<string>
  errorSeen: string | null
  inToolExecution: boolean
  abortedInCurrentRun: boolean
  abortedPartialChars: number
  openThinkingKey: string | null
  openCompactionSeq: number | null
}

export type RouterMachineEvent =
  | { type: 'SEND'; item: BufferedItem }
  | { type: 'PUMP' }
  | { type: 'STOP_RUN' }
  | { type: 'TOOL_EXEC_START' }
  | { type: 'TOOL_EXEC_END' }
  | { type: 'THINKING_START'; key: string }
  | { type: 'THINKING_END' }
  | { type: 'STREAM_ERROR'; message: string }
  | { type: 'MESSAGE_END_STOP' }
  | { type: 'MESSAGE_END_ERROR'; message: string }
  | { type: 'MESSAGE_END_ABORTED'; partialChars: number }
  | { type: 'FAIL_RUN'; message: string }
  | { type: 'AGENT_SETTLED' }
  | { type: 'COMPACTION_START'; seq: number }
  | { type: 'COMPACTION_END'; tokensBefore?: number; error?: string }
  | { type: 'DISPOSE' }

export interface StartRunPayload {
  items: BufferedItem[]
}

export interface CompleteIdsPayload {
  ids: string[]
  stopReason: ChatStopReason
}

export interface ErrorIdsPayload {
  allIds: string[]
  freshIds: string[]
  message: string
}

export interface SavePauseCheckpointPayload {
  stoppedDuring: 'tool' | 'stream'
  partialChars: number
}

export interface CompactionEndPayload {
  seq: number | null
  tokensBefore?: number
  error?: string
}

export interface RouterMachineEffects {
  onStartRun: (payload: StartRunPayload) => void
  onCompleteIds: (payload: CompleteIdsPayload) => void
  onErrorIds: (payload: ErrorIdsPayload) => void
  onEmitNotice: (message: string) => void
  onCloseThinking: (key: string) => void
  onCloseActiveTools: () => void
  onSavePauseCheckpoint: (payload: SavePauseCheckpointPayload) => void
  onSettledIdle: () => void
  onEmitCompactionStart: (seq: number) => void
  onEmitCompactionEnd: (payload: CompactionEndPayload) => void
  onDisposeResources: () => void
}

function splitUnfinalized(doneIds: ReadonlySet<string>, ids: string[]): { fresh: string[]; nextDone: Set<string> } {
  const fresh: string[] = []
  let nextDone: Set<string> | null = null
  for (const id of ids) {
    if (doneIds.has(id)) continue
    nextDone ??= new Set(doneIds)
    nextDone.add(id)
    fresh.push(id)
  }
  return { fresh, nextDone: nextDone ?? new Set(doneIds) }
}

export function createRouterLoopMachine(effects: RouterMachineEffects) {
  const settleAction = (context: RouterMachineContext, fromStopping: boolean, notifyIdle: boolean) => {
    const wasStopped = fromStopping || context.abortedInCurrentRun
    const currentIds = context.currentIds
    const errorSeen = context.errorSeen
    const inToolExecution = context.inToolExecution
    const abortedPartialChars = context.abortedPartialChars
    const trulyIdle = notifyIdle && context.openCompactionSeq === null && context.pendingBuffer.length === 0
    let nextDone = context.doneIds
    let nextOpenThinkingKey = context.openThinkingKey
    const split = currentIds.length > 0 ? splitUnfinalized(context.doneIds, currentIds) : null
    if (split) {
      nextDone = split.nextDone
    }
    const closingThinkingKey =
      split && errorSeen === null && fromStopping && nextOpenThinkingKey !== null ? nextOpenThinkingKey : null
    if (closingThinkingKey !== null) {
      nextOpenThinkingKey = null
    }
    return {
      patch: {
        currentIds: [] as string[],
        doneIds: nextDone,
        openThinkingKey: nextOpenThinkingKey,
        errorSeen: null as string | null,
        inToolExecution: false,
        abortedInCurrentRun: false,
        abortedPartialChars: 0,
      },
      run: () => {
        effects.onCloseActiveTools()
        if (split) {
          if (errorSeen !== null) {
            effects.onErrorIds({ allIds: currentIds, freshIds: split.fresh, message: errorSeen })
          } else if (fromStopping) {
            if (closingThinkingKey !== null) effects.onCloseThinking(closingThinkingKey)
            if (split.fresh.length > 0) {
              effects.onCompleteIds({ ids: split.fresh, stopReason: 'aborted' })
            }
          } else if (split.fresh.length > 0) {
            effects.onCompleteIds({ ids: split.fresh, stopReason: 'stop' })
          }
        }
        if (wasStopped) {
          effects.onSavePauseCheckpoint({
            stoppedDuring: inToolExecution ? 'tool' : 'stream',
            partialChars: abortedPartialChars,
          })
        }
        if (trulyIdle) {
          effects.onSettledIdle()
        }
      },
    }
  }

  return setup({
    types: {
      context: {} as RouterMachineContext,
      events: {} as RouterMachineEvent,
    },
    guards: {
      hasCurrentIds: ({ context }) => context.currentIds.length > 0,
      canStartDirectRun: ({ context }) => context.openCompactionSeq === null && context.pendingBuffer.length === 0,
      canPump: ({ context }) => context.openCompactionSeq === null && context.pendingBuffer.length > 0,
    },
    actions: {
      enqueueBuffer: assign({
        pendingBuffer: ({ context, event }) =>
          event.type === 'SEND' ? [...context.pendingBuffer, event.item] : context.pendingBuffer,
      }),
      startDirectRun: enqueueActions(({ event, enqueue }) => {
        if (event.type !== 'SEND') return
        enqueue.assign({
          currentIds: [event.item.id],
          errorSeen: null,
          inToolExecution: false,
          abortedInCurrentRun: false,
          abortedPartialChars: 0,
        })
        enqueue(() => {
          effects.onStartRun({ items: [event.item] })
        })
      }),
      pumpBufferToRun: enqueueActions(({ context, enqueue }) => {
        if (context.pendingBuffer.length === 0) return
        const items = context.pendingBuffer
        enqueue.assign({
          pendingBuffer: [],
          currentIds: items.map((item) => item.id),
          errorSeen: null,
          inToolExecution: false,
          abortedInCurrentRun: false,
          abortedPartialChars: 0,
        })
        enqueue(() => {
          effects.onStartRun({ items })
        })
      }),
      completeCurrentIds: enqueueActions(({ context, enqueue }) => {
        const { fresh, nextDone } = splitUnfinalized(context.doneIds, context.currentIds)
        enqueue.assign({ doneIds: nextDone, currentIds: [] })
        if (fresh.length > 0) {
          enqueue(() => {
            effects.onCompleteIds({ ids: fresh, stopReason: 'stop' })
          })
        }
      }),
      errorCurrentIds: enqueueActions(({ context, event, enqueue }) => {
        if (event.type !== 'MESSAGE_END_ERROR') return
        const message = event.message || context.errorSeen || '模型返回错误'
        const allIds = context.currentIds
        const { fresh, nextDone } = splitUnfinalized(context.doneIds, allIds)
        enqueue.assign({ errorSeen: message, doneIds: nextDone, currentIds: [] })
        enqueue(() => {
          effects.onErrorIds({ allIds, freshIds: fresh, message })
        })
      }),
      abortCurrentIds: enqueueActions(({ context, event, enqueue }) => {
        if (event.type !== 'MESSAGE_END_ABORTED') return
        const { fresh, nextDone } = splitUnfinalized(context.doneIds, context.currentIds)
        const openKey = context.openThinkingKey
        enqueue.assign({
          abortedInCurrentRun: true,
          abortedPartialChars: event.partialChars,
          openThinkingKey: null,
          doneIds: nextDone,
          currentIds: [],
        })
        if (openKey !== null) {
          enqueue(() => {
            effects.onCloseThinking(openKey)
          })
        }
        if (fresh.length > 0) {
          enqueue(() => {
            effects.onCompleteIds({ ids: fresh, stopReason: 'aborted' })
          })
        }
      }),
      failRunAndDrainBuffer: enqueueActions(({ context, event, enqueue }) => {
        if (event.type !== 'FAIL_RUN') return
        const message = context.errorSeen ?? event.message
        const currentIds = context.currentIds
        const bufferIds = context.pendingBuffer.map((item) => item.id)
        const afterCurrent = splitUnfinalized(context.doneIds, currentIds)
        const afterBuffer = splitUnfinalized(afterCurrent.nextDone, bufferIds)
        enqueue.assign({
          currentIds: [],
          pendingBuffer: [],
          doneIds: afterBuffer.nextDone,
          errorSeen: null,
          inToolExecution: false,
          abortedInCurrentRun: false,
          abortedPartialChars: 0,
        })
        enqueue(() => {
          effects.onCloseActiveTools()
          if (currentIds.length > 0) {
            effects.onErrorIds({ allIds: currentIds, freshIds: afterCurrent.fresh, message })
          } else {
            effects.onEmitNotice(message)
          }
          if (afterBuffer.fresh.length > 0) {
            effects.onCompleteIds({ ids: afterBuffer.fresh, stopReason: 'stop' })
          }
        })
      }),
      settleFromRun: enqueueActions(({ context, enqueue }) => {
        const plan = settleAction(context, false, false)
        enqueue.assign(plan.patch)
        enqueue(plan.run)
      }),
      settleFromRunIdle: enqueueActions(({ context, enqueue }) => {
        const plan = settleAction(context, false, true)
        enqueue.assign(plan.patch)
        enqueue(plan.run)
      }),
      settleFromStopping: enqueueActions(({ context, enqueue }) => {
        const plan = settleAction(context, true, false)
        enqueue.assign(plan.patch)
        enqueue(plan.run)
      }),
      settleFromStoppingIdle: enqueueActions(({ context, enqueue }) => {
        const plan = settleAction(context, true, true)
        enqueue.assign(plan.patch)
        enqueue(plan.run)
      }),
      recordStreamError: assign({
        errorSeen: ({ event }) => (event.type === 'STREAM_ERROR' ? event.message : null),
      }),
      markToolStart: assign({ inToolExecution: true }),
      markToolEnd: assign({ inToolExecution: false }),
      setOpenThinkingKey: assign({
        openThinkingKey: ({ event }) => (event.type === 'THINKING_START' ? event.key : null),
      }),
      clearOpenThinkingKey: assign({ openThinkingKey: null }),
      startCompaction: enqueueActions(({ event, enqueue }) => {
        if (event.type !== 'COMPACTION_START') return
        enqueue.assign({ openCompactionSeq: event.seq })
        enqueue(() => {
          effects.onEmitCompactionStart(event.seq)
        })
      }),
      finishCompaction: enqueueActions(({ context, event, enqueue }) => {
        if (event.type !== 'COMPACTION_END') return
        const seq = context.openCompactionSeq
        enqueue.assign({ openCompactionSeq: null })
        enqueue(() => {
          effects.onEmitCompactionEnd({ seq, tokensBefore: event.tokensBefore, error: event.error })
        })
        // 同步内部 PUMP 事件：compaction 切回 idle 后同一宏步内检查并泵出缓冲（保证 IdleNoPumpGap）
        enqueue.raise({ type: 'PUMP' })
      }),
      disposeResources: () => {
        effects.onDisposeResources()
      },
    },
  }).createMachine({
    id: 'routerLoop',
    context: {
      currentIds: [],
      pendingBuffer: [],
      doneIds: new Set<string>(),
      errorSeen: null,
      inToolExecution: false,
      abortedInCurrentRun: false,
      abortedPartialChars: 0,
      openThinkingKey: null,
      openCompactionSeq: null,
    },
    initial: 'active',
    states: {
      active: {
        type: 'parallel',
        on: {
          DISPOSE: '#routerLoop.disposed',
          THINKING_START: { actions: 'setOpenThinkingKey' },
          THINKING_END: { actions: 'clearOpenThinkingKey' },
        },
        states: {
          run: {
            initial: 'idle',
            states: {
              idle: {
                on: {
                  SEND: [
                    {
                      guard: 'canStartDirectRun',
                      target: 'streaming',
                      actions: 'startDirectRun',
                    },
                    {
                      actions: 'enqueueBuffer',
                    },
                  ],
                  PUMP: {
                    guard: 'canPump',
                    target: 'streaming',
                    actions: 'pumpBufferToRun',
                  },
                },
              },
              streaming: {
                on: {
                  SEND: { actions: 'enqueueBuffer' },
                  TOOL_EXEC_START: { target: 'toolExecuting', actions: 'markToolStart' },
                  STOP_RUN: { target: 'stopping' },
                  STREAM_ERROR: { actions: 'recordStreamError' },
                  MESSAGE_END_STOP: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'completeCurrentIds',
                  },
                  MESSAGE_END_ERROR: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'errorCurrentIds',
                  },
                  MESSAGE_END_ABORTED: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'abortCurrentIds',
                  },
                  FAIL_RUN: {
                    target: 'idle',
                    actions: 'failRunAndDrainBuffer',
                  },
                  AGENT_SETTLED: [
                    {
                      guard: 'canPump',
                      target: 'streaming',
                      actions: ['settleFromRun', 'pumpBufferToRun'],
                    },
                    {
                      target: 'idle',
                      actions: 'settleFromRunIdle',
                    },
                  ],
                },
              },
              toolExecuting: {
                on: {
                  SEND: { actions: 'enqueueBuffer' },
                  TOOL_EXEC_END: { target: 'streaming', actions: 'markToolEnd' },
                  STOP_RUN: { target: 'stopping' },
                  STREAM_ERROR: { actions: 'recordStreamError' },
                  MESSAGE_END_STOP: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'completeCurrentIds',
                  },
                  MESSAGE_END_ERROR: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'errorCurrentIds',
                  },
                  MESSAGE_END_ABORTED: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'abortCurrentIds',
                  },
                  FAIL_RUN: {
                    target: 'idle',
                    actions: 'failRunAndDrainBuffer',
                  },
                  AGENT_SETTLED: [
                    {
                      guard: 'canPump',
                      target: 'streaming',
                      actions: ['settleFromRun', 'pumpBufferToRun'],
                    },
                    {
                      target: 'idle',
                      actions: 'settleFromRunIdle',
                    },
                  ],
                },
              },
              stopping: {
                on: {
                  SEND: { actions: 'enqueueBuffer' },
                  STREAM_ERROR: { actions: 'recordStreamError' },
                  MESSAGE_END_ABORTED: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'abortCurrentIds',
                  },
                  MESSAGE_END_STOP: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'completeCurrentIds',
                  },
                  MESSAGE_END_ERROR: {
                    guard: 'hasCurrentIds',
                    target: 'awaitingSettle',
                    actions: 'errorCurrentIds',
                  },
                  FAIL_RUN: {
                    target: 'idle',
                    actions: 'failRunAndDrainBuffer',
                  },
                  AGENT_SETTLED: [
                    {
                      guard: 'canPump',
                      target: 'streaming',
                      actions: ['settleFromStopping', 'pumpBufferToRun'],
                    },
                    {
                      target: 'idle',
                      actions: 'settleFromStoppingIdle',
                    },
                  ],
                },
              },
              awaitingSettle: {
                on: {
                  SEND: { actions: 'enqueueBuffer' },
                  FAIL_RUN: {
                    target: 'idle',
                    actions: 'failRunAndDrainBuffer',
                  },
                  AGENT_SETTLED: [
                    {
                      guard: 'canPump',
                      target: 'streaming',
                      actions: ['settleFromRun', 'pumpBufferToRun'],
                    },
                    {
                      target: 'idle',
                      actions: 'settleFromRunIdle',
                    },
                  ],
                },
              },
            },
          },
          compaction: {
            initial: 'idle',
            states: {
              idle: {
                on: {
                  COMPACTION_START: { target: 'compacting', actions: 'startCompaction' },
                  COMPACTION_END: { actions: 'finishCompaction' },
                },
              },
              compacting: {
                on: {
                  COMPACTION_END: { target: 'idle', actions: 'finishCompaction' },
                },
              },
            },
          },
        },
      },
      disposed: {
        type: 'final',
        entry: 'disposeResources',
      },
    },
  })
}
