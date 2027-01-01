import { assign, fromCallback, sendTo, setup } from 'xstate'
import type { ImChannelRuntimeView, ImConnectionState, WechatLoginStateView } from '../../../shared/protocol.ts'

export interface WechatMachineContext {
  hasCredentials: boolean
  accountId?: string
  userId?: string
  qrUrl?: string
  verifyCodeRetry: boolean
  loginMessage?: string
  connectionError?: string
  lastActiveAt?: string
}

export type WechatMachineEvent =
  | { type: 'START'; hasCredentials: boolean; accountId?: string; userId?: string }
  | { type: 'START_MISSING_CREDS' }
  | { type: 'STOP' }
  | { type: 'LOGOUT' }
  | { type: 'START_QR_LOGIN' }
  | { type: 'QR_URL_READY'; qrUrl: string }
  | { type: 'QR_SCANNED' }
  | { type: 'QR_EXPIRED' }
  | { type: 'VERIFY_CODE_NEEDED'; isRetry: boolean }
  | { type: 'SUBMIT_VERIFY_CODE'; code: string }
  | { type: 'QR_CONFIRMED'; accountId?: string; userId?: string }
  | { type: 'QR_FAILED'; message: string }
  | { type: 'POLL_STARTED' }
  | { type: 'POLL_ERROR'; message: string }
  | { type: 'SESSION_EXPIRED' }
  | { type: 'BOT_CLOSED' }
  | { type: 'TOUCH_ACTIVITY'; iso: string }

export interface WechatMachineEffects {
  onRunQrLogin: (params: {
    sendBack: (event: WechatMachineEvent) => void
    receive: (listener: (event: WechatMachineEvent) => void) => void
  }) => () => void
  onSessionExpired: () => void
  onStopBot: () => void
  onLogout: () => void
}

export function projectWechatRuntimeStatus(snapshot: {
  value: unknown
  context: WechatMachineContext
}): ImChannelRuntimeView {
  const conn =
    typeof snapshot.value === 'object' && snapshot.value !== null && 'connection' in snapshot.value
      ? snapshot.value.connection
      : 'disconnected'
  let state: ImConnectionState = 'disconnected'
  if (conn === 'connecting') state = 'connecting'
  else if (conn === 'connected') state = 'connected'
  else if (conn === 'reloginRequired') state = 'relogin_required'
  else if (conn === 'error') state = 'error'

  return {
    channel: 'wechat',
    enabled: true,
    configured: snapshot.context.hasCredentials,
    state,
    ...(snapshot.context.userId ? { accountLabel: snapshot.context.userId } : {}),
    ...(snapshot.context.lastActiveAt ? { lastActiveAt: snapshot.context.lastActiveAt } : {}),
    ...(snapshot.context.connectionError ? { error: snapshot.context.connectionError } : {}),
  }
}

export function projectWechatLoginState(snapshot: {
  value: unknown
  context: WechatMachineContext
}): WechatLoginStateView {
  const qr =
    typeof snapshot.value === 'object' && snapshot.value !== null && 'qrLogin' in snapshot.value
      ? snapshot.value.qrLogin
      : 'idle'

  if (qr === 'confirmed') {
    return {
      phase: 'confirmed',
      ...(snapshot.context.loginMessage ? { message: snapshot.context.loginMessage } : {}),
    }
  }
  if (qr === 'failed') {
    return {
      phase: 'error',
      ...(snapshot.context.loginMessage ? { message: snapshot.context.loginMessage } : {}),
    }
  }
  if (qr === 'expired') {
    return {
      phase: 'expired',
      ...(snapshot.context.loginMessage ? { message: snapshot.context.loginMessage } : {}),
    }
  }
  if (typeof qr === 'object' && qr !== null && 'active' in qr) {
    const step = qr.active
    if (step === 'requesting') {
      return { phase: 'requesting', message: snapshot.context.loginMessage ?? '正在向微信请求登录二维码…' }
    }
    if (step === 'qrReady') {
      return {
        phase: 'qr_ready',
        ...(snapshot.context.qrUrl ? { qrUrl: snapshot.context.qrUrl } : {}),
        message: snapshot.context.loginMessage ?? '请使用手机微信扫描二维码',
      }
    }
    if (step === 'scanned') {
      return {
        phase: 'scanned',
        ...(snapshot.context.qrUrl ? { qrUrl: snapshot.context.qrUrl } : {}),
        message: snapshot.context.loginMessage ?? '已扫码，请在手机微信上点击确认登录',
      }
    }
    if (step === 'expired') {
      return {
        phase: 'expired',
        message: snapshot.context.loginMessage ?? '二维码已过期，正在重新获取…',
      }
    }
    if (step === 'verifyCodeRequired') {
      return {
        phase: 'verify_code_required',
        isRetry: snapshot.context.verifyCodeRetry,
        message: snapshot.context.loginMessage,
      }
    }
  }
  return { phase: 'idle' }
}

export function createWechatMachine(effects: WechatMachineEffects) {
  return setup({
    types: {
      context: {} as WechatMachineContext,
      events: {} as WechatMachineEvent,
    },
    actors: {
      qrLoginDriver: fromCallback<WechatMachineEvent>(({ sendBack, receive }) =>
        effects.onRunQrLogin({ sendBack, receive })
      ),
    },
    actions: {
      setActivity: assign(({ event }) => (event.type === 'TOUCH_ACTIVITY' ? { lastActiveAt: event.iso } : {})),
      setCredentials: assign(({ event }) => {
        if (event.type !== 'START') return {}
        return {
          hasCredentials: event.hasCredentials,
          accountId: event.accountId,
          userId: event.userId,
          connectionError: undefined,
        }
      }),
      setMissingCreds: assign({
        hasCredentials: false,
        connectionError: '尚未扫码绑定微信',
      }),
      setQrRequesting: assign({
        qrUrl: undefined,
        verifyCodeRetry: false,
        loginMessage: '正在向微信请求登录二维码…',
        connectionError: undefined,
      }),
      setQrReady: assign(({ event }) =>
        event.type === 'QR_URL_READY' ? { qrUrl: event.qrUrl, loginMessage: '请使用手机微信扫描二维码' } : {}
      ),
      setQrScanned: assign({
        loginMessage: '已扫码，请在手机微信上点击确认登录',
      }),
      setQrExpired: assign({
        loginMessage: '二维码已过期，正在重新获取…',
      }),
      setVerifyCodeNeeded: assign(({ event }) =>
        event.type === 'VERIFY_CODE_NEEDED'
          ? {
              verifyCodeRetry: event.isRetry,
              loginMessage: event.isRetry ? '验证码错误，请重新输入手机上显示的数字' : '请输入手机微信上显示的确认数字',
            }
          : {}
      ),
      setQrConfirmed: assign(({ event }) =>
        event.type === 'QR_CONFIRMED'
          ? {
              hasCredentials: true,
              accountId: event.accountId,
              userId: event.userId,
              qrUrl: undefined,
              verifyCodeRetry: false,
              loginMessage: `已绑定微信账号：${event.userId ?? ''}`,
              connectionError: undefined,
            }
          : {}
      ),
      setQrFailed: assign(({ event }) =>
        event.type === 'QR_FAILED'
          ? {
              qrUrl: undefined,
              verifyCodeRetry: false,
              loginMessage: `扫码登录失败：${event.message}`,
              connectionError: event.message,
            }
          : {}
      ),
      setPollError: assign(({ event }) => (event.type === 'POLL_ERROR' ? { connectionError: event.message } : {})),
      setSessionExpired: assign({
        connectionError: '微信登录态已过期，请重新扫码绑定',
        loginMessage: '微信登录态已过期，请重新扫码',
        qrUrl: undefined,
        verifyCodeRetry: false,
      }),
      setStopped: assign({
        connectionError: undefined,
        loginMessage: undefined,
        qrUrl: undefined,
        verifyCodeRetry: false,
      }),
      setLoggedOut: assign({
        hasCredentials: false,
        accountId: undefined,
        userId: undefined,
        connectionError: undefined,
        loginMessage: undefined,
        qrUrl: undefined,
        verifyCodeRetry: false,
      }),
      runSessionExpiredEffect: () => effects.onSessionExpired(),
      runStopBotEffect: () => effects.onStopBot(),
      runLogoutEffect: () => effects.onLogout(),
    },
  }).createMachine({
    id: 'wechatAdapter',
    type: 'parallel',
    context: {
      hasCredentials: false,
      accountId: undefined,
      userId: undefined,
      qrUrl: undefined,
      verifyCodeRetry: false,
      loginMessage: undefined,
      connectionError: undefined,
      lastActiveAt: undefined,
    },
    on: {
      TOUCH_ACTIVITY: { actions: 'setActivity' },
      STOP: {
        target: ['.connection.disconnected', '.qrLogin.idle'],
        actions: ['runStopBotEffect', 'setStopped'],
      },
      LOGOUT: {
        target: ['.connection.disconnected', '.qrLogin.idle'],
        actions: ['runLogoutEffect', 'setLoggedOut'],
      },
      SESSION_EXPIRED: {
        target: ['.connection.reloginRequired', '.qrLogin.expired'],
        actions: ['runSessionExpiredEffect', 'setSessionExpired'],
      },
    },
    states: {
      connection: {
        initial: 'disconnected',
        states: {
          disconnected: {
            on: {
              START: { target: 'connecting', actions: 'setCredentials' },
              START_MISSING_CREDS: { target: 'reloginRequired', actions: 'setMissingCreds' },
              START_QR_LOGIN: { target: 'connecting' },
              POLL_STARTED: { target: 'connected' },
            },
          },
          connecting: {
            on: {
              POLL_STARTED: { target: 'connected', actions: assign({ connectionError: undefined }) },
              POLL_ERROR: { target: 'error', actions: 'setPollError' },
              QR_FAILED: { target: 'error' },
              BOT_CLOSED: { target: 'disconnected' },
            },
          },
          connected: {
            on: {
              POLL_ERROR: { target: 'error', actions: 'setPollError' },
              BOT_CLOSED: { target: 'disconnected' },
              START_QR_LOGIN: { target: 'connecting' },
            },
          },
          reloginRequired: {
            on: {
              START: { target: 'connecting', actions: 'setCredentials' },
              START_QR_LOGIN: { target: 'connecting' },
              POLL_STARTED: { target: 'connected', actions: assign({ connectionError: undefined }) },
            },
          },
          error: {
            on: {
              START: { target: 'connecting', actions: 'setCredentials' },
              START_QR_LOGIN: { target: 'connecting' },
              POLL_STARTED: { target: 'connected', actions: assign({ connectionError: undefined }) },
            },
          },
        },
      },
      qrLogin: {
        initial: 'idle',
        states: {
          idle: {
            on: {
              START_QR_LOGIN: { target: 'active', actions: 'setQrRequesting' },
            },
          },
          active: {
            initial: 'requesting',
            invoke: {
              id: 'qrLoginDriver',
              src: 'qrLoginDriver',
            },
            on: {
              SUBMIT_VERIFY_CODE: {
                actions: sendTo('qrLoginDriver', ({ event }) => event),
              },
              QR_URL_READY: { target: '.qrReady', actions: 'setQrReady' },
              QR_SCANNED: { target: '.scanned', actions: 'setQrScanned' },
              QR_EXPIRED: { target: '.expired', actions: 'setQrExpired' },
              VERIFY_CODE_NEEDED: { target: '.verifyCodeRequired', actions: 'setVerifyCodeNeeded' },
              QR_CONFIRMED: { target: 'confirmed', actions: 'setQrConfirmed' },
              QR_FAILED: { target: 'failed', actions: 'setQrFailed' },
            },
            states: {
              requesting: {},
              qrReady: {},
              scanned: {},
              expired: {},
              verifyCodeRequired: {},
            },
          },
          confirmed: {
            on: {
              START_QR_LOGIN: { target: 'active', actions: 'setQrRequesting' },
            },
          },
          expired: {
            on: {
              START_QR_LOGIN: { target: 'active', actions: 'setQrRequesting' },
            },
          },
          failed: {
            on: {
              START_QR_LOGIN: { target: 'active', actions: 'setQrRequesting' },
            },
          },
        },
      },
    },
  })
}
