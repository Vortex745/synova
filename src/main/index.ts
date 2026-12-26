import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { ADMIN_PORT_DEFAULT } from '../shared/admin.ts'
import { WIN_SET_OVERLAY_CHANNEL, type WindowOverlayTheme } from '../shared/protocol.ts'
import { parseIpcRequest, windowSetOverlayRequestSchema } from './ipc-schemas.ts'
import { registerChatIpc } from './chat/ipc.ts'
import { openDb } from './db.ts'
import { createLogger, initLogger } from './logger.ts'
import { registerMcpIpc } from './mcp/ipc.ts'
import { registerMemoryIpc } from './memory/ipc.ts'
import { registerSkillsIpc } from './skills/ipc.ts'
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

// titleBarOverlay 的 color 需不透明色，值与 index.css 的 --shell-page（页面卡片底色）实值一致；主题同步经 win:set-overlay
const WINDOW_OVERLAY_COLORS: Record<WindowOverlayTheme, { color: string; symbolColor: string }> = {
  light: { color: '#fcfcfc', symbolColor: '#171717' },
  dark: { color: '#1c1c1c', symbolColor: '#f5f5f5' },
}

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
    titleBarStyle: isWindows ? 'hidden' : undefined,
    // height 48 与 header h-12 对齐（height 仅 Windows 支持，非 win32 不启用）
    titleBarOverlay: isWindows ? { ...WINDOW_OVERLAY_COLORS.light, height: 48 } : undefined,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.js'),
      sandbox: true,
    },
  })
  mainWin = win

  win.on('closed', () => {
    mainWin = null
  })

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
  .then(() => {
    const db = openDb()
    const userData = app.getPath('userData')
    // pi 只在 createAgentSession 时读 models.json，而 registerChatIpc 注册即建 Router：
    // seed 必须先于它落盘，否则 real 是唯一模式时首启会拿着空 provider 起会话
    ensurePiProviderSeed(db, join(userData, 'pi-agent'))
    let memoryIpc: ReturnType<typeof registerMemoryIpc> | null = null
    chatIpc = registerChatIpc(() => mainWin, {
      onTurnSettled: () => memoryIpc?.scheduleIdle(),
      onMemoryChanged: () => memoryIpc?.notifyExternalWrite(),
      onSessionBoundary: () => memoryIpc?.triggerBackground(),
      onSessionDeleted: () => memoryIpc?.cancelIdle(),
      onUserMessage: () => memoryIpc?.cancelIdle(),
    })
    const ragWorkRoot = join(userData, 'rag-work')
    const ragService = createRagService({
      db,
      workRoot: ragWorkRoot,
      parsePdf: (pdfPath, outDir) => parsePdf({ pdfPath, outDir }),
      agentDir: join(userData, 'pi-agent'),
      logFilePath,
    })
    registerKnowledgeUploadIpc(() => mainWin, ragService)
    const adminPort = Number(process.env.SYNOVA_ADMIN_PORT ?? ADMIN_PORT_DEFAULT)
    startAdminServer({
      service: ragService,
      port: adminPort,
      rendererDir: join(import.meta.dirname, '../renderer'),
      devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    })
      .then((server) => adminLog.info(`后台网页: ${server.url}`))
      .catch((err) => adminLog.error('server start failed:', err))
    // 记忆整理完成或专题写入后通知 chat：空闲立即热重建，忙碌置脏待下次空闲发送重建
    memoryIpc = registerMemoryIpc({ getWindow: () => mainWin, onMemoryUpdated: chatIpc.notifyMemoryUpdated })
    registerMcpIpc({
      agentDir: join(userData, 'pi-agent'),
      getRuntimeStatus: chatIpc.getMcpRuntimeStatus,
      onMcpUpdated: chatIpc.notifyMcpUpdated,
    })
    registerSkillsIpc({
      getWindow: () => mainWin,
      db,
      agentDir: join(userData, 'pi-agent'),
      onSkillsUpdated: chatIpc.notifySkillsUpdated,
    })
    ipcMain.handle(WIN_SET_OVERLAY_CHANNEL, (event, request: unknown) => {
      const { theme } = parseIpcRequest(windowSetOverlayRequestSchema, WIN_SET_OVERLAY_CHANNEL, request)
      if (!isWindows) return
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win && !win.isDestroyed()) win.setTitleBarOverlay(WINDOW_OVERLAY_COLORS[theme])
    })
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
  .catch((err) => mainLog.error('app startup failed:', err))

app.on('before-quit', () => {
  chatIpc?.flushPendingDeletes()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
