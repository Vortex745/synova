import { assign, fromCallback, fromPromise, setup } from 'xstate'
import type { ImChannelRuntimeView, ImConnectionState } from '../../../shared/protocol.ts'

export interface QqMachineContext {
  appId: string
  appSecret: string
  gatewayUrl: string | null
  sessionId: string | null
  lastSeq: number | null
  reconnectAttempt: number
  heartbeatIntervalMs: number
  lastActiveAt?: string
  error?: string
}

export type QqMachineEvent =
  | { type: 'CONFIGURE'; appId: string; appSecret: string }
  | { type: 'START' }
  | { type: 'STOP' }
  | { type: 'LOGOUT' }
  | { type: 'GATEWAY_HELLO'; heartbeatIntervalMs: number }
  | { type: 'GATEWAY_SEQ'; seq: number }
  | { type: 'GATEWAY_READY'; sessionId?: string }
  | { type: 'GATEWAY_RESUMED' }
  | { type: 'GATEWAY_OP7_RECONNECT' }
  | { type: 'GATEWAY_OP9_INVALID_SESSION' }
  | { type: 'SOCKET_CLOSED' }
  | { type: 'TOUCH_ACTIVITY'; iso: string }

export interface QqMachineActors {
  fetchGateway: () => Promise<{ gatewayUrl: string }>
  openSocket: (params: {
    gatewayUrl: string
    sessionId: string | null
    lastSeq: number | null
    sendBack: (event: QqMachineEvent) => void
  }) => () => void
  startHeartbeat: (params: { intervalMs: number; getLastSeq: () => number | null }) => () => void
}

export function computeQqReconnectDelayMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt)
}

export function projectQqRuntimeStatus(snapshot: { value: unknown; context: QqMachineContext }): ImChannelRuntimeView {
  const { value, context } = snapshot
  const isDisconnected = value === 'disconnected'
  let state: ImConnectionState = 'connecting'
  if (isDisconnected) {
    state = 'disconnected'
  } else if (typeof value === 'object' && value !== null && 'online' in value && value.online === 'connected') {
    state = 'connected'
  }
  return {
    channel: 'qq',
    enabled: !isDisconnected,
    configured: Boolean(context.appId && context.appSecret),
    state,
    ...(context.appId ? { accountLabel: `AppID ${context.appId}` } : {}),
    ...(context.lastActiveAt ? { lastActiveAt: context.lastActiveAt } : {}),
    ...(context.error ? { error: context.error } : {}),
  }
}

export function createQqMachine(actors: QqMachineActors) {
  let latestSeq: number | null = null

  return setup({
    types: {
      context: {} as QqMachineContext,
      events: {} as QqMachineEvent,
    },
    guards: {
      hasCredentials: ({ context }) => Boolean(context.appId && context.appSecret),
    },
    delays: {
      reconnectDelay: ({ context }) => computeQqReconnectDelayMs(context.reconnectAttempt),
    },
    actors: {
      fetchGateway: fromPromise(async () => actors.fetchGateway()),
      socketActor: fromCallback<
        QqMachineEvent,
        { gatewayUrl: string; sessionId: string | null; lastSeq: number | null }
      >(({ input, sendBack }) =>
        actors.openSocket({
          gatewayUrl: input.gatewayUrl,
          sessionId: input.sessionId,
          lastSeq: input.lastSeq,
          sendBack,
        })
      ),
      heartbeatActor: fromCallback<QqMachineEvent, { intervalMs: number }>(({ input }) =>
        actors.startHeartbeat({
          intervalMs: input.intervalMs,
          getLastSeq: () => latestSeq,
        })
      ),
    },
    actions: {
      applyConfig: assign(({ context, event }) => {
        if (event.type !== 'CONFIGURE') return {}
        const appId = event.appId.trim()
        const appSecret = event.appSecret.trim()
        const changed = context.appId !== appId || context.appSecret !== appSecret
        if (!changed) return { appId, appSecret }
        latestSeq = null
        return {
          appId,
          appSecret,
          sessionId: null,
          lastSeq: null,
        }
      }),
      clearCredentials: assign(() => {
        latestSeq = null
        return {
          appId: '',
          appSecret: '',
          gatewayUrl: null,
          sessionId: null,
          lastSeq: null,
          reconnectAttempt: 0,
          error: undefined,
        }
      }),
      clearSession: assign(() => {
        latestSeq = null
        return { sessionId: null, lastSeq: null }
      }),
      setSeq: assign(({ event }) => {
        if (event.type !== 'GATEWAY_SEQ') return {}
        latestSeq = event.seq
        return { lastSeq: event.seq }
      }),
      setHelloInterval: assign(({ event }) => {
        if (event.type !== 'GATEWAY_HELLO') return {}
        return { heartbeatIntervalMs: Math.max(5_000, event.heartbeatIntervalMs) }
      }),
      setActivity: assign(({ event }) => {
        if (event.type !== 'TOUCH_ACTIVITY') return {}
        return { lastActiveAt: event.iso }
      }),
      incrementReconnectAttempt: assign({
        reconnectAttempt: ({ context }) => context.reconnectAttempt + 1,
      }),
      markBackoff: assign(({ context }) => {
        const delayMs = computeQqReconnectDelayMs(context.reconnectAttempt)
        return {
          error: `连接中断，${Math.round(delayMs / 1000)}s 后重连`,
        }
      }),
      markStopped: assign({
        gatewayUrl: null,
        error: undefined,
      }),
      markMissingCredentials: assign({
        error: '尚未配置 QQ 机器人 AppID/AppSecret',
      }),
      resetForStart: assign({
        reconnectAttempt: 0,
        error: undefined,
      }),
      markReady: assign(({ context, event }) => {
        if (event.type === 'GATEWAY_READY' && event.sessionId) {
          return { sessionId: event.sessionId, reconnectAttempt: 0, error: undefined }
        }
        return { sessionId: context.sessionId, reconnectAttempt: 0, error: undefined }
      }),
    },
  }).createMachine({
    id: 'qqAdapter',
    context: {
      appId: '',
      appSecret: '',
      gatewayUrl: null,
      sessionId: null,
      lastSeq: null,
      reconnectAttempt: 0,
      heartbeatIntervalMs: 30_000,
      lastActiveAt: undefined,
      error: undefined,
    },
    initial: 'disconnected',
    on: {
      CONFIGURE: { actions: 'applyConfig' },
      TOUCH_ACTIVITY: { actions: 'setActivity' },
    },
    states: {
      disconnected: {
        on: {
          START: [
            { guard: 'hasCredentials', target: 'fetchingGateway', actions: 'resetForStart' },
            { actions: 'markMissingCredentials' },
          ],
          LOGOUT: { actions: 'clearCredentials' },
        },
      },
      fetchingGateway: {
        invoke: {
          id: 'fetchGateway',
          src: 'fetchGateway',
          onDone: {
            target: 'online',
            actions: assign({
              gatewayUrl: ({ event }) => event.output.gatewayUrl,
            }),
          },
          onError: {
            target: 'backoffWait',
            actions: assign({
              error: ({ event }) =>
                event.error instanceof Error ? event.error.message : '获取 QQ WebSocket 网关地址失败',
            }),
          },
        },
        on: {
          STOP: { target: 'disconnected', actions: 'markStopped' },
          LOGOUT: { target: 'disconnected', actions: 'clearCredentials' },
        },
      },
      online: {
        initial: 'handshaking',
        invoke: {
          id: 'socket',
          src: 'socketActor',
          input: ({ context }) => ({
            gatewayUrl: context.gatewayUrl ?? '',
            sessionId: context.sessionId,
            lastSeq: context.lastSeq,
          }),
        },
        on: {
          GATEWAY_HELLO: { actions: 'setHelloInterval' },
          GATEWAY_SEQ: { actions: 'setSeq' },
          GATEWAY_OP7_RECONNECT: { target: 'backoffWait', actions: 'markBackoff' },
          GATEWAY_OP9_INVALID_SESSION: { target: 'backoffWait', actions: ['clearSession', 'markBackoff'] },
          SOCKET_CLOSED: { target: 'backoffWait', actions: 'markBackoff' },
          STOP: { target: 'disconnected', actions: 'markStopped' },
          LOGOUT: { target: 'disconnected', actions: 'clearCredentials' },
        },
        states: {
          handshaking: {
            on: {
              GATEWAY_READY: { target: 'connected', actions: 'markReady' },
              GATEWAY_RESUMED: { target: 'connected', actions: 'markReady' },
            },
          },
          connected: {
            invoke: {
              id: 'heartbeat',
              src: 'heartbeatActor',
              input: ({ context }) => ({ intervalMs: context.heartbeatIntervalMs }),
            },
          },
        },
      },
      backoffWait: {
        after: {
          reconnectDelay: {
            target: 'fetchingGateway',
            actions: 'incrementReconnectAttempt',
          },
        },
        on: {
          STOP: { target: 'disconnected', actions: 'markStopped' },
          LOGOUT: { target: 'disconnected', actions: 'clearCredentials' },
        },
      },
    },
  })
}
