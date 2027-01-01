import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, powerMonitor, shell } from 'electron'
import { ADMIN_PORT_DEFAULT } from '../shared/admin.ts'
import { WIN_CONTROL_CHANNEL, WIN_SET_OVERLAY_CHANNEL, WIN_STATE_CHANNEL } from '../shared/protocol.ts'
import { parseIpcRequest, windowControlRequestSchema, windowSetOverlayRequestSchema } from './ipc-schemas.ts'
import { registerAutomationsIpc, type AutomationsRuntimeHandle } from './automations/ipc.ts'
import { isProactiveAssistantMessage } from './chat/pi-shared.ts'
import { registerChatIpc } from './chat/ipc.ts'
import { openDb } from './db.ts'
import { createQqAdapter } from './im/adapters/qq.ts'
import { createImAttachmentProcessor } from './im/attachments.ts'
import { registerImIpc, type ImRuntimeHandle } from './im/ipc.ts'
import { createLogger, initLogger } from './logger.ts'
import { registerMcpIpc } from './mcp/ipc.ts'
import { registerMemoryIpc } from './memory/ipc.ts'
import { registerModelsIpc } from './models/ipc.ts'
import { syncConfiguredPiModels } from './models/service.ts'
import { createProactiveRuntime, type ProactiveRuntimeHandle } from './proactive/runtime.ts'
import { registerSkillsIpc } from './skills/ipc.ts'
import { createModelProxy, type ModelProxy } from './secrets/model-proxy.ts'
import { VAULT_DIR_NAME, bindVault, createSecretVault, migrateLegacySecretsToVault } from './secrets/vault.ts'
import { createAppTray, type AppTrayHandle } from './tray.ts'
import { ensurePiProviderSeed } from './rag/pi-seed.ts'
import { parsePdf } from './rag/pymupdf.ts'
import { startAdminServer } from './rag/server.ts'
import { createRagService } from './rag/service.ts'
import { registerKnowledgeUploadIpc } from './rag/upload-ipc.ts'

// .env 只补未设置的环境变量：部署环境显式注入的变量优先；.env 已在 .gitignore
function loadDotEnv(): void {
  for (const file of [join(process.cwd(), '.env'), join(import.meta.dirname, '../../.env')]) {
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
      if (!match) continue
      const key = match[1]
      const raw = match[2]
      if (!key || raw === undefined) continue
      if (process.env[key] === undefined) process.env[key] = raw.replace(/^(['"])(.*)\1$/, '$2')
    }
    return
  }
}
loadDotEnv()

let mainWin: BrowserWindow | null = null
let chatIpc: ReturnType<typeof registerChatIpc> | null = null
let imRuntime: ImRuntimeHandle | null = null
let automationsRuntime: AutomationsRuntimeHandle | null = null
let modelProxy: ModelProxy | null = null
let proactiveRuntime: ProactiveRuntimeHandle | null = null
let appTray: AppTrayHandle | null = null
let imTraySummary = { enabled: false, connectedCount: 0 }
let activeAutomationCount = 0
let isQuitting = false

const syncTrayStatus = (): void => {
  appTray?.updateStatus({ ...imTraySummary, activeAutomations: activeAutomationCount })
}

const shouldKeepAliveInTray = (): boolean =>
  Boolean(imRuntime?.shouldMinimizeToTray()) || activeAutomationCount > 0 || Boolean(proactiveRuntime?.isEnabled())

const isWindows = process.platform === 'win32'

// 更名后沿用旧数据目录，避免升级后丢会话与配置；--user-data-dir 显式隔离时让位
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', join(app.getPath('appData'), 'electron-app'))
}

const isDev = !app.isPackaged || Boolean(process.env.ELECTRON_RENDERER_URL)
const logFilePath = initLogger({
  logsDir: join(app.getPath('userData'), 'logs'),
  isDev,
})
const mainLog = createLogger('main')
const adminLog = createLogger('admin')
const rendererLog = createLogger('renderer')
mainLog.info('app starting', { version: app.getVersion(), logFilePath, isDev })

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    // Windows 仅隐藏原生标题栏、关闭 titleBarOverlay，由渲染层在圆角卡片内部绘制同心窗口按钮，保持四边 8px 灰边等厚且不裁切圆角
    titleBarStyle: isWindows ? 'hidden' : undefined,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.js'),
      sandbox: true,
    },
  })
  mainWin = win

  win.on('close', (event) => {
    if (!isQuitting) proactiveRuntime?.onWindowClosed()
    if (!isQuitting && shouldKeepAliveInTray()) {
      event.preventDefault()
      win.hide()
    }
  })

  win.on('show', () => {
    proactiveRuntime?.onWindowShown()
  })

  win.on('closed', () => {
    mainWin = null
  })

  const emitWindowState = () => {
    if (!win.isDestroyed()) win.webContents.send(WIN_STATE_CHANNEL, { maximized: win.isMaximized() })
  }
  win.on('maximize', emitWindowState)
  win.on('unmaximize', emitWindowState)

  win.once('ready-to-show', () => win.show())

  win.webContents.on('did-finish-load', () => {
    if (mainWin === win) chatIpc?.flushToRenderer(win)
  })

  win.webContents.on('render-process-gone', (_event, details) => {
    rendererLog.error('render-process-gone', details)
  })

  // 只转存渲染层的 warning / error 到主进程日志文件，避开 electron-log 内置 spy 在 Electron 40 的旧签名问题
  win.webContents.on('console-message', (event) => {
    if (event.level !== 'error' && event.level !== 'warning') return
    const location = event.sourceId ? ` (${event.sourceId}:${event.lineNumber})` : ''
    if (event.level === 'error') rendererLog.error(`${event.message}${location}`)
    else rendererLog.warn(`${event.message}${location}`)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url).catch((err) => mainLog.error('openExternal failed:', err))
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL).catch((err) => mainLog.error('loadURL failed:', err))
  } else {
    void win
      .loadFile(join(import.meta.dirname, '../renderer/index.html'))
      .catch((err) => mainLog.error('loadFile failed:', err))
  }
}

void app
  .whenReady()
  .then(async () => {
    const db = openDb()
    const userData = app.getPath('userData')
    const agentDir = join(userData, 'pi-agent')
    const vault = createSecretVault(join(userData, VAULT_DIR_NAME))
    bindVault(db, vault)
    const migration = migrateLegacySecretsToVault(db, agentDir, vault)
    if (migration.migratedKeys.length > 0 || migration.removedFiles.length > 0) {
      mainLog.info('migrated legacy secrets to vault', {
        keyCount: migration.migratedKeys.length,
        removedFileCount: migration.removedFiles.length,
      })
    }
    ensurePiProviderSeed(db, agentDir)
    syncConfiguredPiModels(db, agentDir)
    modelProxy = createModelProxy()
    await modelProxy.start()
    const ragWorkRoot = join(userData, 'rag-work')
    const ragService = createRagService({
      db,
      workRoot: ragWorkRoot,
      parsePdf: (pdfPath, outDir) => parsePdf({ pdfPath, outDir }),
      agentDir,
      logFilePath,
    })
    let memoryIpc: ReturnType<typeof registerMemoryIpc> | null = null
    chatIpc = registerChatIpc(
      () => mainWin,
      {
        onTurnSettled: () => memoryIpc?.scheduleIdle(),
        onMemoryChanged: () => memoryIpc?.notifyExternalWrite(),
        onSessionBoundary: () => memoryIpc?.triggerBackground(),
        onSessionDeleted: () => memoryIpc?.cancelIdle(),
        onUserMessage: () => memoryIpc?.cancelIdle(),
      },
      {
        vault,
        modelProxy,
        enqueuePdfImport: (filePath, sessionId) => ragService.enqueueTemporaryPdf(filePath, sessionId),
        onSessionDeletedFinalized: (sessionId) => {
          ragService.removeTemporaryDocsBySession(sessionId)
          proactiveRuntime?.onSessionDeleted(sessionId)
        },
        getImApprovalTimeoutMs: () => imRuntime?.getImApprovalTimeoutMs() ?? 5 * 60 * 1000,
        proactiveHooks: {
          wrapUserMessage: (text) => (proactiveRuntime ? proactiveRuntime.wrapUserMessage(text) : text),
          refreshEnvContext: (text) => (proactiveRuntime ? proactiveRuntime.refreshUserEnvContext(text) : text),
          onConversationSent: (channel, ms) => proactiveRuntime?.onConversationSent(channel, ms),
          onSessionEnded: (sessionId, ms) => proactiveRuntime?.onSessionEnded(sessionId, ms),
          onSessionPaused: () => proactiveRuntime?.onSessionPaused(),
        },
      }
    )
    registerKnowledgeUploadIpc(() => mainWin, ragService, {
      getCurrentSessionId: chatIpc.getCurrentSessionId,
    })
    const adminPort = Number(process.env.SYNOVA_ADMIN_PORT ?? ADMIN_PORT_DEFAULT)
    startAdminServer({
      service: ragService,
      port: adminPort,
      rendererDir: join(import.meta.dirname, '../renderer'),
      devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    })
      .then((server) => adminLog.info(`后台网页: ${server.url}`))
      .catch((err) => adminLog.error('server start failed:', err))
    // 记忆整理完成或专题写入后仅刷新设置页 UI；当前会话保持冻结快照，新建/切换会话时生效
    memoryIpc = registerMemoryIpc({
      getWindow: () => mainWin,
      onConsolidatedTranscript: (records) => proactiveRuntime?.onConsolidatedTranscript(records),
    })
    registerMcpIpc({
      agentDir,
      vault,
      getRuntimeStatus: chatIpc.getMcpRuntimeStatus,
      onMcpUpdated: chatIpc.notifyMcpUpdated,
    })
    registerSkillsIpc({
      getWindow: () => mainWin,
      db,
      agentDir,
      onSkillsUpdated: chatIpc.notifySkillsUpdated,
    })
    registerModelsIpc({
      db,
      agentDir,
      onChatModelUpdated: async () => {
        const applied = await chatIpc!.notifyModelUpdated()
        proactiveRuntime?.onModelConfigChanged()
        return applied
      },
    })
    appTray = createAppTray({
      onShowWindow: () => {
        if (mainWin && !mainWin.isDestroyed()) {
          if (mainWin.isMinimized()) mainWin.restore()
          mainWin.show()
          mainWin.focus()
        } else {
          createWindow()
        }
      },
      onQuit: () => {
        isQuitting = true
        app.quit()
      },
    })
    imRuntime = registerImIpc({
      getWindow: () => mainWin,
      db,
      sessionHub: chatIpc.sessionHub,
      approvalBroker: chatIpc.approvalBroker,
      dispatcher: chatIpc.dispatcher,
      getConfigRevision: chatIpc.getConfigRevision,
      qqAdapter: createQqAdapter(),
      wrapUserMessage: (text) => (proactiveRuntime ? proactiveRuntime.wrapUserMessage(text) : text),
      onConversationSent: (channel, ms) => proactiveRuntime?.onConversationSent(channel, ms),
      processAttachments: createImAttachmentProcessor({
        tempRoot: join(userData, 'im-tmp'),
        sessionHub: chatIpc.sessionHub,
        ragService,
      }),
      onTrayStateChanged: (summary) => {
        imTraySummary = summary
        syncTrayStatus()
        automationsRuntime?.broadcastState()
        proactiveRuntime?.onImStateChanged()
      },
    })
    automationsRuntime = registerAutomationsIpc({
      getWindow: () => mainWin,
      db,
      sessionHub: chatIpc.sessionHub,
      agentDir,
      getConfigRevision: chatIpc.getConfigRevision,
      pushImText: (target, text) => imRuntime!.gateway.pushProactiveText(target, text),
      hasSession: chatIpc.hasSession,
      createPersistentSession: chatIpc.createPersistentSession,
      switchToSession: chatIpc.switchToSession,
      onActiveCountChanged: (count) => {
        activeAutomationCount = count
        syncTrayStatus()
      },
    })
    proactiveRuntime = createProactiveRuntime({
      db,
      agentDir,
      getWindow: () => mainWin,
      getImGateway: () => imRuntime?.gateway ?? null,
      getSessionActivityState: (sessionId) => chatIpc!.sessionHub.getSessionActivityState(sessionId),
      getRecentDialogue: (sessionId) =>
        sessionId ? chatIpc!.sessionHub.getRecentDialogueTexts(sessionId, 10, chatIpc!.openSessionManagerById) : [],
      appendProactiveMessage: (params) =>
        chatIpc!.sessionHub.appendProactiveMessage({
          ...params,
          openSessionManager: chatIpc!.openSessionManagerById,
        }),
      hasSession: chatIpc.hasSession,
      hasProactiveDelivery: (sessionId, deliveryId) => {
        const sm = chatIpc!.openSessionManagerById(sessionId)
        if (!sm) return false
        return sm
          .getBranch()
          .some(
            (entry) =>
              entry.type === 'message' &&
              entry.message.role === 'assistant' &&
              isProactiveAssistantMessage(entry.message) &&
              entry.message.model === deliveryId
          )
      },
      createPersistentSession: chatIpc.createPersistentSession,
      pushLiveProactiveMessage: (sessionId, deliveryId, text) => {
        chatIpc!.pushLiveProactiveMessage(sessionId, deliveryId, text)
      },
      notifySessionsChanged: chatIpc.notifySessionsChanged,
    })
    proactiveRuntime.start()
    powerMonitor.on('resume', () => {
      proactiveRuntime?.onSystemResume()
    })
    ipcMain.handle(WIN_SET_OVERLAY_CHANNEL, (_event, request: unknown) => {
      parseIpcRequest(windowSetOverlayRequestSchema, WIN_SET_OVERLAY_CHANNEL, request)
    })
    ipcMain.handle(WIN_CONTROL_CHANNEL, (event, request: unknown) => {
      const { action } = parseIpcRequest(windowControlRequestSchema, WIN_CONTROL_CHANNEL, request)
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win || win.isDestroyed()) return { maximized: false }
      if (action === 'minimize') win.minimize()
      else if (action === 'toggle-maximize') {
        if (win.isMaximized()) win.unmaximize()
        else win.maximize()
      } else if (action === 'close') {
        win.close()
        return { maximized: false }
      }
      return { maximized: win.isMaximized() }
    })
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
  .catch((err) => mainLog.error('app startup failed:', err))

let quitCleanupStarted = false
let quitCleanupDone = false
app.on('before-quit', (event) => {
  isQuitting = true
  chatIpc?.flushPendingDeletes()
  automationsRuntime?.dispose()
  proactiveRuntime?.dispose()
  void imRuntime?.stopAll().catch(() => {})
  if (quitCleanupDone) return
  event.preventDefault()
  if (quitCleanupStarted) return
  quitCleanupStarted = true
  void (async () => {
    await chatIpc?.shutdownTasks().catch((err) => mainLog.error('shutdown tasks failed:', err))
    await modelProxy?.close().catch((err) => mainLog.error('model proxy close failed:', err))
    chatIpc?.sessionHub.disposeAll()
    appTray?.destroy()
    quitCleanupDone = true
    app.quit()
  })()
})

app.on('window-all-closed', () => {
  if (!isQuitting && shouldKeepAliveInTray()) return
  if (process.platform !== 'darwin') app.quit()
})
