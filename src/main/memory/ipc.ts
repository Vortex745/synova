import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain, type BrowserWindow } from 'electron'
import {
  MEMORY_EVENT_CHANNEL,
  MEMORY_READ_TOPIC_CHANNEL,
  MEMORY_RUN_CHANNEL,
  MEMORY_SET_PINNED_CHANNEL,
  MEMORY_STATE_CHANNEL,
  type MemoryEvent,
  type MemoryState,
  type MemoryTopicContent,
} from '../../shared/protocol.ts'
import { MEMORY_PINNED_KEY, MEMORY_PINNED_POS_KEY, getSetting, openDb, setSetting } from '../db.ts'
import {
  memoryPinnedPosSchema,
  memoryReadTopicRequestSchema,
  memorySetPinnedRequestSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'
import { errorMessageOf } from '../chat/pi-shared.ts'
import { createLogger } from '../logger.ts'
import { getModelSlotConfig } from '../models/service.ts'
import { MODEL_LLM } from '../rag/config.ts'
import { createSiliconFlowClient } from '../rag/siliconflow.ts'
import {
  MEMORY_FILE_NAME,
  createFakeMemoryClient,
  hasNewContent,
  readMemoryMeta,
  runConsolidation,
  type ConsolidatedUserRecord,
  type MemoryChatClient,
} from './consolidator.ts'
import { listTopics, normalizeTopicName, readTopic } from './store.ts'

const DEFAULT_IDLE_MS = 10 * 60 * 1000

function resolveIdleMs(): number {
  const raw = process.env.SYNOVA_MEMORY_IDLE_MS
  if (!raw) return DEFAULT_IDLE_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IDLE_MS
}

export interface MemoryIpcController {
  triggerBackground: () => void
  scheduleIdle: () => void
  cancelIdle: () => void
  notifyExternalWrite: () => void
}

function parsePos(raw: string | undefined): {
  pos?: { x: number; y: number }
  size?: { w: number; h: number }
} {
  if (!raw) return {}
  try {
    const value = memoryPinnedPosSchema.safeParse(JSON.parse(raw))
    if (!value.success) return {}
    // 老值只有 x/y：尺寸缺省，卡片回落默认正方形
    return {
      pos: { x: value.data.x, y: value.data.y },
      ...(value.data.w !== undefined && value.data.h !== undefined
        ? { size: { w: value.data.w, h: value.data.h } }
        : {}),
    }
  } catch {
    // 坏 JSON 按缺省位置处理
    return {}
  }
}

export function registerMemoryIpc(options: {
  getWindow: () => BrowserWindow | null
  onConsolidatedTranscript?: (records: ConsolidatedUserRecord[]) => void | Promise<void>
}): MemoryIpcController {
  const { getWindow, onConsolidatedTranscript } = options
  const db = openDb()
  // 与 chat 同款目录与模式开关：fake 只用于离线验收（3s 延迟给 UI 留出可观测的整理中窗口）
  const agentDir = join(app.getPath('userData'), 'pi-agent')
  const fakeClient: MemoryChatClient | null =
    process.env.SUPER_AGENT_MODE === 'fake' ? createFakeMemoryClient(3000) : null
  const idleMs = resolveIdleMs()

  let running = false
  let lastError: string | undefined
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  const state = (): MemoryState => {
    const file = join(agentDir, MEMORY_FILE_NAME)
    const { pos, size } = parsePos(getSetting(db, MEMORY_PINNED_POS_KEY))
    return {
      status: running ? 'summarizing' : lastError !== undefined ? 'error' : 'idle',
      content: existsSync(file) ? readFileSync(file, 'utf8') : '',
      updatedAt: readMemoryMeta(agentDir).updatedAt,
      topics: listTopics(agentDir),
      pinned: getSetting(db, MEMORY_PINNED_KEY) === '1',
      ...(pos ? { pos } : {}),
      ...(size ? { size } : {}),
      ...(lastError !== undefined ? { error: lastError } : {}),
    }
  }

  const sendToWindow = (event: MemoryEvent): void => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(MEMORY_EVENT_CHANNEL, event)
  }

  const consolidate = async (manual: boolean): Promise<MemoryState> => {
    if (running) {
      if (manual) throw new Error('记忆整理进行中')
      return state()
    }
    // 后台触发：无新增连事件都不发（状态保持 idle）；手动触发照常走（runConsolidation 自带无新增短路）
    if (!manual && !hasNewContent(agentDir)) return state()
    running = true
    lastError = undefined
    sendToWindow({ status: 'summarizing' })
    try {
      let activeClient: MemoryChatClient
      let activeModel: string
      if (fakeClient) {
        activeClient = fakeClient
        activeModel = MODEL_LLM
      } else {
        const memoryCfg = getModelSlotConfig(db, 'memory', agentDir)
        activeClient = createSiliconFlowClient({ baseUrl: memoryCfg.baseUrl, apiKey: memoryCfg.apiKey })
        activeModel = memoryCfg.model
      }
      const result = await runConsolidation({
        agentDir,
        client: activeClient,
        model: activeModel,
        ...(onConsolidatedTranscript ? { onConsolidatedTranscript } : {}),
      })
      if (result.kind === 'ok') {
        sendToWindow(result.updatedAt ? { status: 'idle', updatedAt: result.updatedAt } : { status: 'idle' })
      } else {
        sendToWindow({ status: 'idle' })
      }
    } catch (err) {
      lastError = errorMessageOf(err)
      sendToWindow({ status: 'error', error: lastError })
    } finally {
      running = false
    }
    return state()
  }

  const cancelIdle = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const memoryLog = createLogger('memory')

  const triggerBackground = (): void => {
    void consolidate(false).catch((err) => memoryLog.error('consolidate failed:', err))
  }

  const scheduleIdle = (): void => {
    cancelIdle()
    idleTimer = setTimeout(() => {
      idleTimer = null
      triggerBackground()
    }, idleMs)
    idleTimer.unref?.()
  }

  const notifyExternalWrite = (): void => {
    sendToWindow({ status: running ? 'summarizing' : 'idle' })
  }

  ipcMain.handle(MEMORY_STATE_CHANNEL, (): MemoryState => state())

  ipcMain.handle(MEMORY_RUN_CHANNEL, async (): Promise<MemoryState> => consolidate(true))

  ipcMain.handle(MEMORY_READ_TOPIC_CHANNEL, (_event, request: unknown): MemoryTopicContent => {
    const { name } = parseIpcRequest(memoryReadTopicRequestSchema, MEMORY_READ_TOPIC_CHANNEL, request)
    const fileName = normalizeTopicName(name)
    return { name: fileName, content: readTopic(agentDir, fileName) }
  })

  ipcMain.handle(MEMORY_SET_PINNED_CHANNEL, (_event, request: unknown): void => {
    const req = parseIpcRequest(memorySetPinnedRequestSchema, MEMORY_SET_PINNED_CHANNEL, request)
    setSetting(db, MEMORY_PINNED_KEY, req.pinned ? '1' : '0')
    if (req.x !== undefined && req.y !== undefined) {
      const hasSize = req.w !== undefined && req.h !== undefined
      // 拖动位置时本次可能不带尺寸：合并旧值，别把尺寸丢掉
      const prev = parsePos(getSetting(db, MEMORY_PINNED_POS_KEY))
      const size = hasSize ? { w: req.w, h: req.h } : prev.size
      setSetting(
        db,
        MEMORY_PINNED_POS_KEY,
        JSON.stringify({ x: req.x, y: req.y, ...(size ? { w: size.w, h: size.h } : {}) })
      )
    }
  })

  // 启动即静默整理（有新增才真正跑）；事件早于渲染层就绪会被丢弃，就绪后的 getState 兜底拿全量状态
  triggerBackground()

  return {
    triggerBackground,
    scheduleIdle,
    cancelIdle,
    notifyExternalWrite,
  }
}
