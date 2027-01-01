import * as electron from 'electron'
import type { BrowserWindow } from 'electron'
import {
  IM_APPROVE_PAIRING_CHANNEL,
  IM_LOGOUT_CHANNEL,
  IM_REJECT_PAIRING_CHANNEL,
  IM_REMOVE_ALLOWLIST_CHANNEL,
  IM_SAVE_CONFIG_CHANNEL,
  IM_START_WECHAT_LOGIN_CHANNEL,
  IM_STATE_EVENT_CHANNEL,
  IM_STATUS_CHANNEL,
  IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL,
  type ImChannel,
  type ImChannelRuntimeView,
  type ImStatusResponse,
} from '../../shared/protocol.ts'
import type { SessionHub } from '../chat/session-hub.ts'
import type { AppDb } from '../db/client.ts'
import {
  imLogoutRequestSchema,
  imPairingActionRequestSchema,
  imRemoveAllowlistRequestSchema,
  imSaveConfigRequestSchema,
  imSubmitVerifyCodeRequestSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'
import { createLogger } from '../logger.ts'
import type { ApprovalBroker } from '../sandbox/approval-broker.ts'
import type { TaskDispatcher } from '../tasks/dispatcher.ts'
import { createWechatAdapter } from './adapters/wechat.ts'
import { createImGateway, type ImGateway, type ProcessedImAttachments } from './gateway.ts'
import {
  decryptSecret,
  encryptSecret,
  ensureImTables,
  getImConfig,
  listImBindings,
  listPendingPairings,
  removeAllowlistUser,
  resolvePairing,
  saveImConfig,
  toImConfigView,
} from './store.ts'
import type { ImAdapter, InboundAttachment, QqAdapterController } from './types.ts'

const { ipcMain } = electron
const imIpcLog = createLogger('im-ipc')

export interface RegisterImIpcDeps {
  getWindow: () => BrowserWindow | null
  db: AppDb
  sessionHub: SessionHub
  approvalBroker: ApprovalBroker
  dispatcher: TaskDispatcher
  getConfigRevision: () => number
  qqAdapter?: QqAdapterController
  wrapUserMessage?: (text: string) => string
  onConversationSent?: (channel: ImChannel, ms: number) => void
  processAttachments?: (params: {
    adapter: ImAdapter
    attachments: InboundAttachment[]
    sessionId: string
  }) => Promise<ProcessedImAttachments>
  onTrayStateChanged?: (summary: { enabled: boolean; connectedCount: number }) => void
}

export interface ImRuntimeHandle {
  gateway: ImGateway
  getStatus: () => ImStatusResponse
  shouldMinimizeToTray: () => boolean
  getImApprovalTimeoutMs: () => number
  getSessionChannelMap: () => Map<string, ImChannel>
  stopAll: () => Promise<void>
}

export function registerImIpc(deps: RegisterImIpcDeps): ImRuntimeHandle {
  ensureImTables(deps.db)

  const sendStateToWindow = (state: ImStatusResponse): void => {
    const win = deps.getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(IM_STATE_EVENT_CHANNEL, state)
    }
  }

  let gatewayRef: ImGateway | null = null

  const wechatAdapter = createWechatAdapter({
    db: deps.db,
    onCredentialsChanged: ({ accountId, userId }) => {
      const cfg = getImConfig(deps.db)
      cfg.wechat.accountId = accountId
      cfg.wechat.userId = userId
      if (accountId && userId) {
        cfg.enabled = true
        cfg.wechat.enabled = true
      }
      saveImConfig(deps.db, cfg)
      broadcastState()
    },
  })

  const buildDisabledView = (channel: ImChannel, configured: boolean): ImChannelRuntimeView => ({
    channel,
    enabled: false,
    configured,
    state: 'disabled',
  })

  const getStatus = (): ImStatusResponse => {
    const config = getImConfig(deps.db)
    const wechatRuntime =
      config.enabled && config.wechat.enabled
        ? wechatAdapter.getRuntimeStatus()
        : {
            ...wechatAdapter.getRuntimeStatus(),
            enabled: false,
            state: wechatAdapter.hasStoredCredentials() ? ('disabled' as const) : ('disabled' as const),
          }

    const qqHasCreds = Boolean(config.qq.appId && decryptSecret(config.qq.appSecretEnc))
    const qqRuntime = deps.qqAdapter
      ? config.enabled && config.qq.enabled
        ? deps.qqAdapter.getRuntimeStatus()
        : { ...deps.qqAdapter.getRuntimeStatus(), enabled: false, state: 'disabled' as const }
      : buildDisabledView('qq', qqHasCreds)

    return {
      config: toImConfigView(config),
      channels: {
        wechat: wechatRuntime,
        qq: qqRuntime,
      },
      wechatLogin: wechatAdapter.getLoginState(),
      pendingPairings: listPendingPairings(deps.db),
      activeImSessions: deps.sessionHub.getActiveImSessionCount(),
    }
  }

  const broadcastState = (): void => {
    const state = getStatus()
    sendStateToWindow(state)
    const connectedCount = Object.values(state.channels).filter((c) => c.state === 'connected').length
    deps.onTrayStateChanged?.({ enabled: state.config.enabled, connectedCount })
  }

  const gateway = createImGateway({
    db: deps.db,
    sessionHub: deps.sessionHub,
    approvalBroker: deps.approvalBroker,
    dispatcher: deps.dispatcher,
    getConfigRevision: deps.getConfigRevision,
    wrapUserMessage: deps.wrapUserMessage,
    onConversationSent: deps.onConversationSent,
    processAttachments: deps.processAttachments,
    onStateChanged: broadcastState,
  })
  gatewayRef = gateway

  gateway.registerAdapter(wechatAdapter)
  wechatAdapter.onLoginStateChange(() => broadcastState())

  if (deps.qqAdapter) {
    const initialCfg = getImConfig(deps.db)
    const secret = decryptSecret(initialCfg.qq.appSecretEnc)
    if (initialCfg.qq.appId && secret) {
      deps.qqAdapter.configure({ appId: initialCfg.qq.appId, appSecret: secret })
    }
    gateway.registerAdapter(deps.qqAdapter)
  }

  ipcMain.handle(IM_STATUS_CHANNEL, (): ImStatusResponse => getStatus())

  ipcMain.handle(IM_SAVE_CONFIG_CHANNEL, async (_event, request: unknown): Promise<ImStatusResponse> => {
    const parsed = parseIpcRequest(imSaveConfigRequestSchema, IM_SAVE_CONFIG_CHANNEL, request)
    const current = getImConfig(deps.db)
    const next = {
      ...current,
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.minimizeToTray !== undefined ? { minimizeToTray: parsed.minimizeToTray } : {}),
      ...(parsed.requireGroupMention !== undefined ? { requireGroupMention: parsed.requireGroupMention } : {}),
      ...(parsed.approvalTimeoutSec !== undefined ? { approvalTimeoutSec: parsed.approvalTimeoutSec } : {}),
      ...(parsed.rateLimitPerMinute !== undefined ? { rateLimitPerMinute: parsed.rateLimitPerMinute } : {}),
      wechat: {
        ...current.wechat,
        ...(parsed.wechatEnabled !== undefined ? { enabled: parsed.wechatEnabled } : {}),
      },
      qq: {
        ...current.qq,
        ...(parsed.qqEnabled !== undefined ? { enabled: parsed.qqEnabled } : {}),
        ...(parsed.qqAppId !== undefined ? { appId: parsed.qqAppId } : {}),
        ...(parsed.qqAppSecret !== undefined && parsed.qqAppSecret.length > 0
          ? { appSecretEnc: encryptSecret(parsed.qqAppSecret) }
          : {}),
      },
    }

    // 保存 QQ 凭据时先走官方换 Token 探活校验，失败直接抛错让弹窗保活提示
    if (
      deps.qqAdapter &&
      (parsed.qqAppId !== undefined || (parsed.qqAppSecret !== undefined && parsed.qqAppSecret.length > 0))
    ) {
      const secret = decryptSecret(next.qq.appSecretEnc)
      if (next.qq.appId && secret) {
        await deps.qqAdapter.testConnection({ appId: next.qq.appId, appSecret: secret })
        deps.qqAdapter.configure({ appId: next.qq.appId, appSecret: secret })
      }
    }

    saveImConfig(deps.db, next)
    await gateway.syncRunningState()
    const state = getStatus()
    broadcastState()
    return state
  })

  ipcMain.handle(IM_START_WECHAT_LOGIN_CHANNEL, (): ImStatusResponse => {
    // 后台发起扫码流程，状态通过 im:state 实时推送渲染层（不阻塞 IPC 调用）
    void wechatAdapter.startQrLogin().then(async () => {
      if (wechatAdapter.hasStoredCredentials()) {
        await gatewayRef?.syncRunningState()
      }
      broadcastState()
    })
    return getStatus()
  })

  ipcMain.handle(IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL, (_event, request: unknown): void => {
    const { code } = parseIpcRequest(imSubmitVerifyCodeRequestSchema, IM_SUBMIT_WECHAT_VERIFY_CODE_CHANNEL, request)
    wechatAdapter.submitVerifyCode(code)
  })

  ipcMain.handle(IM_LOGOUT_CHANNEL, async (_event, request: unknown): Promise<ImStatusResponse> => {
    const { channel } = parseIpcRequest(imLogoutRequestSchema, IM_LOGOUT_CHANNEL, request)
    const cfg = getImConfig(deps.db)
    if (channel === 'wechat') {
      await wechatAdapter.logout()
      cfg.wechat.enabled = false
      delete cfg.wechat.accountId
      delete cfg.wechat.userId
    } else if (channel === 'qq') {
      await deps.qqAdapter?.logout()
      cfg.qq.enabled = false
      cfg.qq.appId = ''
      cfg.qq.appSecretEnc = ''
    }
    saveImConfig(deps.db, cfg)
    broadcastState()
    return getStatus()
  })

  ipcMain.handle(IM_APPROVE_PAIRING_CHANNEL, (_event, request: unknown): ImStatusResponse => {
    const { code } = parseIpcRequest(imPairingActionRequestSchema, IM_APPROVE_PAIRING_CHANNEL, request)
    const result = resolvePairing(deps.db, code, 'approved')
    if (!result.ok) throw new Error(result.reason)
    broadcastState()
    return getStatus()
  })

  ipcMain.handle(IM_REJECT_PAIRING_CHANNEL, (_event, request: unknown): ImStatusResponse => {
    const { code } = parseIpcRequest(imPairingActionRequestSchema, IM_REJECT_PAIRING_CHANNEL, request)
    const result = resolvePairing(deps.db, code, 'rejected')
    if (!result.ok) throw new Error(result.reason)
    broadcastState()
    return getStatus()
  })

  ipcMain.handle(IM_REMOVE_ALLOWLIST_CHANNEL, (_event, request: unknown): ImStatusResponse => {
    const { channel, senderId } = parseIpcRequest(imRemoveAllowlistRequestSchema, IM_REMOVE_ALLOWLIST_CHANNEL, request)
    removeAllowlistUser(deps.db, channel, senderId)
    broadcastState()
    return getStatus()
  })

  // 启动时按已保存配置自动拉起已启用的 IM 通道
  void gateway.syncRunningState().catch((err) => imIpcLog.warn('initial IM sync failed:', err))

  return {
    gateway,
    getStatus,
    shouldMinimizeToTray: () => {
      const cfg = getImConfig(deps.db)
      return cfg.enabled && cfg.minimizeToTray && (cfg.wechat.enabled || cfg.qq.enabled)
    },
    getImApprovalTimeoutMs: () => getImConfig(deps.db).approvalTimeoutSec * 1000,
    getSessionChannelMap: () => {
      const map = new Map<string, ImChannel>()
      for (const binding of listImBindings(deps.db)) {
        map.set(binding.sessionId, binding.channel)
      }
      return map
    },
    stopAll: () => gateway.stopAll(),
  }
}
