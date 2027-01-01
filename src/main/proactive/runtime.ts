// Thin runtime assembler wiring proactive awareness, calendar sensor, dream extraction, delivery, and scheduler.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import type { ImChannel, ModelSlotConfig } from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { getSystemPromptSetting } from '../db.ts'
import type { ImGateway } from '../im/gateway.ts'
import { getImConfig, listImBindings } from '../im/store.ts'
import { MEMORY_FILE_NAME, type ConsolidatedUserRecord } from '../memory/consolidator.ts'
import { getModelSlotConfig } from '../models/service.ts'
import { createSiliconFlowClient } from '../rag/siliconflow.ts'
import { createLogger } from '../logger.ts'
import {
  getDefaultTimeZone,
  parseHolidayCalendarData,
  rolloverYearlyEvent,
  scanAndSyncCalendarEvents,
} from './calendar-sensor.ts'
import { DesktopFallbackTracker, deliverProactiveMessage, resolveProactiveTarget } from './delivery.ts'
import { ingestDreamTranscript } from './dream-extractor.ts'
import { replaceEnvContextBlock, wrapUserMessageWithEnvContext } from './env-context.ts'
import { generateProactiveMessage } from './generator.ts'
import { createProactiveScheduler, type ProactiveScheduler } from './scheduler.ts'
import {
  deleteSessionLastEndedAt,
  ensureProactiveTables,
  getCalendarCache,
  recordLastConversationAt,
  recordSessionLastEndedAt,
} from './store.ts'
import type { HolidayCalendarData, ProactiveChannel, ProactiveTarget } from './types.ts'

const proactiveLog = createLogger('proactive')
const DEFAULT_FALLBACK_TITLE = 'Synova 问候'
const DEFAULT_MAX_CHUNK_CHARS: Record<ProactiveChannel, number> = {
  wechat: 1800,
  qq: 1900,
  desktop: 4000,
}

export function isLocalhostBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl)
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function isChatModelConfigured(db: AppDb, agentDir: string): boolean {
  if (process.env.SUPER_AGENT_MODE === 'fake') return true
  const cfg = getModelSlotConfig(db, 'chat', agentDir)
  return Boolean(cfg.baseUrl.trim() && cfg.model.trim() && (cfg.apiKey.trim() || isLocalhostBaseUrl(cfg.baseUrl)))
}

function isMemoryModelConfigured(cfg: ModelSlotConfig): boolean {
  if (process.env.SUPER_AGENT_MODE === 'fake') return true
  return Boolean(cfg.baseUrl.trim() && cfg.model.trim() && (cfg.apiKey.trim() || isLocalhostBaseUrl(cfg.baseUrl)))
}

export interface ProactiveRuntimeDeps {
  db: AppDb
  agentDir: string
  getWindow: () => BrowserWindow | null
  getImGateway: () => ImGateway | null
  getSessionActivityState: (sessionId: string) => {
    exists: boolean
    loaded: boolean
    busy: boolean
    paused: boolean
    hasActiveTasks: boolean
  }
  getRecentDialogue: (sessionId: string | null) => Array<{ role: 'user' | 'assistant'; text: string }>
  appendProactiveMessage: (params: {
    sessionId: string
    deliveryId: string
    eventId?: string
    text: string
    createdAt?: string
  }) => Promise<{ appended: boolean; reason?: 'paused' | 'busy' | 'duplicate' | 'missing' }>
  hasSession: (id: string) => boolean
  hasProactiveDelivery?: (sessionId: string, deliveryId: string) => boolean
  createPersistentSession: (title: string) => { id: string; title: string }
  pushLiveProactiveMessage: (sessionId: string, deliveryId: string, text: string) => void
  notifySessionsChanged: (switchToSessionId?: string) => void
  showOsNotification?: (params: { title: string; body: string; onClick: () => void }) => void
  now?: () => number
  timeZone?: string
}

export interface ProactiveRuntimeHandle {
  start: () => void
  dispose: () => void
  onWindowClosed: () => void
  onWindowShown: () => void
  onSystemResume: () => void
  onModelConfigChanged: () => void
  onImStateChanged: () => void
  onConversationSent: (channel: ProactiveChannel, ms: number) => void
  onSessionEnded: (sessionId: string, ms: number) => void
  onSessionPaused: () => void
  onSessionDeleted: (sessionId: string) => void
  onConsolidatedTranscript: (records: ConsolidatedUserRecord[]) => Promise<void>
  wrapUserMessage: (text: string) => string
  refreshUserEnvContext: (text: string) => string
  isEnabled: () => boolean
  getScheduler: () => ProactiveScheduler
}

export function createProactiveRuntime(deps: ProactiveRuntimeDeps): ProactiveRuntimeHandle {
  ensureProactiveTables(deps.db)
  const now = deps.now ?? Date.now
  const tracker = new DesktopFallbackTracker()
  let calendarCache = new Map<number, { data: HolidayCalendarData; expiresAtMs: number }>()
  let dreamAbort: AbortController | null = null

  function loadCalendarsFromDb(year: number): Map<number, HolidayCalendarData> {
    const out = new Map<number, HolidayCalendarData>()
    const nowMs = now()
    for (const targetYear of [year, year + 1]) {
      const cached = calendarCache.get(targetYear)
      if (cached) {
        if (cached.expiresAtMs > nowMs) {
          out.set(targetYear, cached.data)
          continue
        }
        calendarCache.delete(targetYear)
      }
      const row = getCalendarCache(deps.db, targetYear)
      if (!row) continue
      const expiresAtMs = Date.parse(row.expiresAt)
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue
      try {
        const parsed = parseHolidayCalendarData(JSON.parse(row.payloadJson), targetYear)
        if (parsed) {
          out.set(targetYear, parsed)
          calendarCache.set(targetYear, { data: parsed, expiresAtMs })
        }
      } catch {
        // Ignore malformed cache rows.
      }
    }
    return out
  }

  function getEnvOptions() {
    const nowDate = new Date(now())
    const timeZone = deps.timeZone ?? getDefaultTimeZone()
    return {
      now: nowDate,
      timeZone,
      calendars: loadCalendarsFromDb(nowDate.getUTCFullYear()),
    }
  }

  function readMemorySnapshot(): string | undefined {
    const filePath = join(deps.agentDir, MEMORY_FILE_NAME)
    if (!existsSync(filePath)) return undefined
    try {
      const text = readFileSync(filePath, 'utf8').trim()
      return text || undefined
    } catch {
      return undefined
    }
  }

  function shouldShowNotification(): boolean {
    const win = deps.getWindow()
    if (!win || win.isDestroyed()) return true
    return !win.isVisible() || !win.isFocused()
  }

  function defaultShowNotification(params: { title: string; body: string; onClick: () => void }): void {
    if (deps.showOsNotification) {
      deps.showOsNotification(params)
      return
    }
    void import('electron')
      .then(({ Notification }) => {
        if (!Notification.isSupported()) return
        const notification = new Notification({ title: params.title, body: params.body })
        notification.on('click', params.onClick)
        notification.show()
      })
      .catch((err) => proactiveLog.warn('show OS notification failed:', err))
  }

  function resolveTarget(): ProactiveTarget {
    const gateway = deps.getImGateway()
    const imConfig = getImConfig(deps.db)
    const bindings = listImBindings(deps.db)
    return resolveProactiveTarget({
      imConfig,
      bindings,
      hasProactiveContext: (channel: ImChannel, chatId: string) =>
        gateway ? gateway.hasProactiveContext(channel, chatId) : false,
      tracker,
      hasSession: deps.hasSession,
    })
  }

  function isTargetAuthorized(target: ProactiveTarget): boolean {
    if (target.channel === 'desktop') return true
    const imConfig = getImConfig(deps.db)
    if (!imConfig.enabled) return false
    const channelEnabled = target.channel === 'wechat' ? imConfig.wechat.enabled : imConfig.qq.enabled
    if (!channelEnabled) return false
    if (!imConfig.allowlist[target.channel].map((id) => id.trim()).includes(target.chatId)) return false
    const bindings = listImBindings(deps.db)
    const bound = bindings.find((b) => b.channel === target.channel && b.externalChatId === target.chatId)
    if (target.channel === 'qq' && bound && bound.replyContext.chatKind !== 'c2c') return false
    if (target.sessionId !== null && bound && bound.sessionId !== target.sessionId) return false
    return true
  }

  const scheduler = createProactiveScheduler({
    db: deps.db,
    now,
    timeZone: deps.timeZone,
    isModelConfigured: () => isChatModelConfigured(deps.db, deps.agentDir),
    scanCalendar: async (nowDate) => {
      await scanAndSyncCalendarEvents({ db: deps.db, now: nowDate, timeZone: deps.timeZone })
      calendarCache = new Map()
    },
    resolveTarget,
    isTargetAuthorized,
    hasPersistedDelivery: (deliveryId, sessionId) =>
      Boolean(sessionId && deps.hasProactiveDelivery?.(sessionId, deliveryId)),
    peekDesktopFallbackSessionId: () => tracker.peekReusableSessionId(deps.hasSession),
    getSessionActivityState: (sessionId) => {
      if (!sessionId) {
        return { exists: false, busy: false, paused: false, hasActiveTasks: false }
      }
      const state = deps.getSessionActivityState(sessionId)
      return {
        exists: state.loaded || deps.hasSession(sessionId),
        busy: state.busy,
        paused: state.paused,
        hasActiveTasks: state.hasActiveTasks,
      }
    },
    getMaxChunkChars: (channel) => {
      if (channel === 'desktop') return DEFAULT_MAX_CHUNK_CHARS.desktop
      return deps.getImGateway()?.getAdapter(channel)?.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS[channel]
    },
    getMemorySnapshotText: readMemorySnapshot,
    getRecentDialogue: deps.getRecentDialogue,
    getResponsePreferences: () => {
      const prompt = getSystemPromptSetting(deps.db).trim()
      return prompt || undefined
    },
    generate: async ({ input, signal }) => {
      if (process.env.SUPER_AGENT_MODE === 'fake') {
        const first = input.items[0]!
        return {
          action: 'send',
          title: first.title,
          message: `想跟你说一声：${first.changeSummary}。`,
          reason: 'fake-mode',
        }
      }
      const cfg = getModelSlotConfig(deps.db, 'chat', deps.agentDir)
      const client = createSiliconFlowClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, maxRetries: 0 })
      return generateProactiveMessage({ client, model: cfg.model, input, signal })
    },
    deliver: async ({ target, deliveryId, eventId, title, text, createdAt }) => {
      const gateway = deps.getImGateway()
      return deliverProactiveMessage({
        target,
        deliveryId,
        eventId,
        title,
        text,
        createdAt,
        fallbackTitle: DEFAULT_FALLBACK_TITLE,
        tracker,
        pushImDetailed: (imTarget, body, id) => {
          if (!gateway || imTarget.channel === 'desktop') {
            return Promise.resolve({ status: 'failed', reason: 'adapter-missing', error: 'IM gateway unavailable' })
          }
          return gateway.pushProactiveTextDetailed(
            {
              channel: imTarget.channel,
              chatId: imTarget.chatId,
              ...(imTarget.chatKind ? { chatKind: imTarget.chatKind } : {}),
            },
            body,
            id
          )
        },
        hasSession: deps.hasSession,
        createSession: deps.createPersistentSession,
        appendProactiveMessage: deps.appendProactiveMessage,
        onSessionsChanged: () => deps.notifySessionsChanged(),
        pushLiveProactiveMessage: deps.pushLiveProactiveMessage,
        shouldShowNotification,
        showNotification: defaultShowNotification,
        onNotificationClick: (sessionId) => {
          const win = deps.getWindow()
          if (win && !win.isDestroyed()) {
            if (win.isMinimized()) win.restore()
            win.show()
            win.focus()
          }
          deps.notifySessionsChanged(sessionId)
        },
      })
    },
    appendProactiveMessage: deps.appendProactiveMessage,
    pushLiveProactiveMessage: deps.pushLiveProactiveMessage,
    rolloverYearly: (event, nowIso, tz) => {
      rolloverYearlyEvent(deps.db, event, nowIso, tz)
    },
  })

  return {
    start: () => scheduler.start(),
    dispose: () => {
      dreamAbort?.abort()
      dreamAbort = null
      scheduler.stop()
    },
    onWindowClosed: () => tracker.onWindowClosed(),
    onWindowShown: () => tracker.onWindowShown(),
    onSystemResume: () => scheduler.onSystemResume(),
    onModelConfigChanged: () => {
      scheduler.reschedule()
      if (isChatModelConfigured(deps.db, deps.agentDir)) void scheduler.runTick()
    },
    onImStateChanged: () => scheduler.reschedule(),
    onConversationSent: (channel, ms) => {
      recordLastConversationAt(deps.db, channel, ms)
      scheduler.reschedule()
    },
    onSessionEnded: (sessionId, ms) => {
      recordSessionLastEndedAt(deps.db, sessionId, ms)
      scheduler.reschedule()
    },
    onSessionPaused: () => scheduler.reschedule(),
    onSessionDeleted: (sessionId) => deleteSessionLastEndedAt(deps.db, sessionId),
    onConsolidatedTranscript: async (records) => {
      if (records.length === 0) return
      const memoryCfg = getModelSlotConfig(deps.db, 'memory', deps.agentDir)
      if (!isChatModelConfigured(deps.db, deps.agentDir) || !isMemoryModelConfigured(memoryCfg)) return
      if (process.env.SUPER_AGENT_MODE === 'fake') return
      dreamAbort?.abort()
      const controller = new AbortController()
      dreamAbort = controller
      try {
        const client = createSiliconFlowClient({ baseUrl: memoryCfg.baseUrl, apiKey: memoryCfg.apiKey, maxRetries: 0 })
        await ingestDreamTranscript({
          db: deps.db,
          records,
          client,
          model: memoryCfg.model,
          now: new Date(now()),
          defaultTimeZone: deps.timeZone,
          signal: controller.signal,
        })
        scheduler.reschedule()
      } catch (err) {
        proactiveLog.warn('dream transcript ingestion failed:', err)
      } finally {
        if (dreamAbort === controller) dreamAbort = null
      }
    },
    wrapUserMessage: (text) => wrapUserMessageWithEnvContext(text, getEnvOptions()),
    refreshUserEnvContext: (text) => replaceEnvContextBlock(text, getEnvOptions()),
    isEnabled: () => isChatModelConfigured(deps.db, deps.agentDir),
    getScheduler: () => scheduler,
  }
}
