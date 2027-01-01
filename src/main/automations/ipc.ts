import * as electron from 'electron'
import type { BrowserWindow } from 'electron'
import {
  AUTOMATIONS_ARCHIVE_RUN_CHANNEL,
  AUTOMATIONS_DELETE_CHANNEL,
  AUTOMATIONS_LIST_CHANNEL,
  AUTOMATIONS_MARK_ALL_READ_CHANNEL,
  AUTOMATIONS_MARK_RUN_READ_CHANNEL,
  AUTOMATIONS_OPEN_SESSION_CHANNEL,
  AUTOMATIONS_RUN_NOW_CHANNEL,
  AUTOMATIONS_SAVE_CHANNEL,
  AUTOMATIONS_STATE_EVENT_CHANNEL,
  AUTOMATIONS_TOGGLE_CHANNEL,
  type AutomationPushTarget,
  type AutomationRuleView,
  type AutomationRunView,
  type AutomationsOpenSessionResponse,
  type AutomationsStateResponse,
} from '../../shared/protocol.ts'
import type { SessionHub } from '../chat/session-hub.ts'
import type { AppDb } from '../db/client.ts'
import { ensureImTables, listImPushTargets } from '../im/store.ts'
import {
  automationArchiveRunRequestSchema,
  automationIdRequestSchema,
  automationRunIdRequestSchema,
  automationSaveRequestSchema,
  automationToggleRequestSchema,
  parseIpcRequest,
} from '../ipc-schemas.ts'
import { createLogger } from '../logger.ts'
import { expandExplicitSkills, resolveGlobalSkillsDir } from '../skills/service.ts'
import { createAutomationRunner, DEFAULT_AUTOMATION_MAX_CONCURRENT, type AutomationRunner } from './runner.ts'
import { validateSchedule } from './schedule.ts'
import { createAutomationScheduler, type AutomationScheduler } from './scheduler.ts'
import {
  archiveAutomationRun,
  buildAutomationsState,
  countActiveAutomationRules,
  deleteAutomationRule,
  ensureAutomationsTables,
  getAutomationRule,
  getAutomationRun,
  markAllAutomationRunsRead,
  markAutomationRunRead,
  promoteAutomationSession,
  recoverInterruptedAutomationRuns,
  saveAutomationRule,
  toggleAutomationRule,
} from './store.ts'

const automationsLog = createLogger('automations-ipc')

function getIpcMain(): typeof electron.ipcMain | undefined {
  try {
    const api = electron.ipcMain
    return api && typeof api.handle === 'function' ? api : undefined
  } catch {
    return undefined
  }
}

function getPowerMonitor(): typeof electron.powerMonitor | undefined {
  try {
    const api = electron.powerMonitor
    return api && typeof api.on === 'function' ? api : undefined
  } catch {
    return undefined
  }
}

function getNotification(): typeof electron.Notification | undefined {
  try {
    const api = electron.Notification
    return typeof api === 'function' && typeof api.isSupported === 'function' ? api : undefined
  } catch {
    return undefined
  }
}

export interface RegisterAutomationsIpcDeps {
  getWindow: () => BrowserWindow | null
  db: AppDb
  sessionHub: SessionHub
  agentDir: string
  getConfigRevision: () => number
  pushImText: (target: AutomationPushTarget, text: string) => Promise<{ ok: true } | { ok: false; error: string }>
  hasSession: (sessionId: string) => boolean
  createPersistentSession: (title: string) => { id: string; title: string }
  switchToSession: (sessionId: string) => Promise<void>
  onActiveCountChanged?: (activeCount: number) => void
  maxConcurrent?: number
}

export interface AutomationsRuntimeHandle {
  broadcastState: () => void
  getActiveRuleCount: () => number
  scheduler: AutomationScheduler
  runner: AutomationRunner
  dispose: () => void
}

export function registerAutomationsIpc(deps: RegisterAutomationsIpcDeps): AutomationsRuntimeHandle {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_AUTOMATION_MAX_CONCURRENT)
  ensureAutomationsTables(deps.db)
  recoverInterruptedAutomationRuns(deps.db)

  const getState = (): AutomationsStateResponse => {
    let pushTargets: AutomationPushTarget[] = []
    try {
      ensureImTables(deps.db)
      pushTargets = listImPushTargets(deps.db)
    } catch {
      pushTargets = []
    }
    return buildAutomationsState(deps.db, pushTargets)
  }

  const emitAndReturnState = (): AutomationsStateResponse => {
    const state = getState()
    const win = deps.getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(AUTOMATIONS_STATE_EVENT_CHANNEL, state)
    }
    deps.onActiveCountChanged?.(state.activeRuleCount)
    return state
  }

  const broadcastState = (): void => {
    void emitAndReturnState()
  }

  const showRunNotification = (run: AutomationRunView, rule: AutomationRuleView): void => {
    const NotificationApi = getNotification()
    if (!NotificationApi) return
    try {
      if (!NotificationApi.isSupported()) return
      const win = deps.getWindow()
      const windowUnavailableOrBackground =
        !win ||
        win.isDestroyed() ||
        (typeof win.isMinimized === 'function' && win.isMinimized()) ||
        (typeof win.isFocused === 'function' && !win.isFocused())
      if (run.trigger !== 'scheduled' && !windowUnavailableOrBackground) return

      const body = run.status === 'done' ? run.summary.slice(0, 120) || '运行已完成' : run.error || '运行失败'
      const notification = new NotificationApi({ title: rule.name, body })
      notification.on('click', () => {
        const target = deps.getWindow()
        if (!target || target.isDestroyed()) return
        if (typeof target.isMinimized === 'function' && target.isMinimized()) target.restore()
        target.show()
        target.focus()
      })
      notification.show()
    } catch (err) {
      automationsLog.warn('automation notification failed:', { ruleId: rule.id, err })
    }
  }

  const runner = createAutomationRunner({
    db: deps.db,
    maxConcurrent,
    hasSession: deps.hasSession,
    runTurn: ({ prompt, sessionId, onSessionCreated }) =>
      deps.sessionHub.runAutomationTurn({
        prompt,
        sessionId,
        configRevision: deps.getConfigRevision(),
        onSessionCreated,
      }),
    expandSkills: (prompt, skillIds) => expandExplicitSkills(deps.agentDir, skillIds, prompt, resolveGlobalSkillsDir()),
    pushImText: (target, text) => deps.pushImText(target, text),
    onStateChanged: broadcastState,
    onRunFinished: (run, rule) => showRunNotification(run, rule),
  })

  const scheduler = createAutomationScheduler({
    db: deps.db,
    runner,
    maxConcurrent,
    onStateChanged: broadcastState,
  })
  scheduler.start()

  const powerMonitorApi = getPowerMonitor()
  const onSystemResume = (): void => {
    scheduler.onSystemResume()
  }
  if (powerMonitorApi) {
    powerMonitorApi.on('resume', onSystemResume)
  }

  deps.onActiveCountChanged?.(countActiveAutomationRules(deps.db))

  const ipcMainApi = getIpcMain()
  if (ipcMainApi) {
    ipcMainApi.handle(AUTOMATIONS_LIST_CHANNEL, (): AutomationsStateResponse => getState())

    ipcMainApi.handle(AUTOMATIONS_SAVE_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const parsed = parseIpcRequest(automationSaveRequestSchema, AUTOMATIONS_SAVE_CHANNEL, request)
      const scheduleValid = validateSchedule(parsed.schedule)
      if (!scheduleValid.ok) {
        throw new Error(scheduleValid.error)
      }
      const existingSessionIds = parsed.sessionIds ?? []
      for (const sessionId of existingSessionIds) {
        if (!deps.hasSession(sessionId)) {
          throw new Error('包含已删除会话，请移除后重新选择')
        }
      }
      const newTitles = parsed.newSessionTitles ?? []
      const createdIds: string[] = []
      for (const [idx, rawTitle] of newTitles.entries()) {
        const fallbackTitle = newTitles.length === 1 ? parsed.name : `${parsed.name} ${idx + 1}`
        const created = deps.createPersistentSession(rawTitle.trim() || fallbackTitle)
        createdIds.push(created.id)
      }
      saveAutomationRule(deps.db, {
        ...parsed,
        sessionIds: [...existingSessionIds, ...createdIds],
      })
      scheduler.reschedule()
      return emitAndReturnState()
    })

    ipcMainApi.handle(AUTOMATIONS_DELETE_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const { id } = parseIpcRequest(automationIdRequestSchema, AUTOMATIONS_DELETE_CHANNEL, request)
      deleteAutomationRule(deps.db, id)
      scheduler.reschedule()
      return emitAndReturnState()
    })

    ipcMainApi.handle(AUTOMATIONS_TOGGLE_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const { id, enabled } = parseIpcRequest(automationToggleRequestSchema, AUTOMATIONS_TOGGLE_CHANNEL, request)
      toggleAutomationRule(deps.db, id, enabled)
      scheduler.reschedule()
      return emitAndReturnState()
    })

    ipcMainApi.handle(AUTOMATIONS_RUN_NOW_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const { id } = parseIpcRequest(automationIdRequestSchema, AUTOMATIONS_RUN_NOW_CHANNEL, request)
      const rule = getAutomationRule(deps.db, id)
      if (!rule) throw new Error('自动化规则不存在')
      if (runner.isRunning(rule.id)) throw new Error('该自动化正在运行中')
      if (runner.getActiveCount() >= maxConcurrent) throw new Error('当前并发运行任务已达上限，请稍后再试')
      void runner.run(rule, 'manual').catch((err) => {
        automationsLog.warn('manual automation run failed:', { ruleId: rule.id, err })
      })
      return getState()
    })

    ipcMainApi.handle(AUTOMATIONS_MARK_RUN_READ_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const { runId } = parseIpcRequest(automationRunIdRequestSchema, AUTOMATIONS_MARK_RUN_READ_CHANNEL, request)
      markAutomationRunRead(deps.db, runId)
      return emitAndReturnState()
    })

    ipcMainApi.handle(AUTOMATIONS_MARK_ALL_READ_CHANNEL, (): AutomationsStateResponse => {
      markAllAutomationRunsRead(deps.db)
      return emitAndReturnState()
    })

    ipcMainApi.handle(AUTOMATIONS_ARCHIVE_RUN_CHANNEL, (_event, request: unknown): AutomationsStateResponse => {
      const { runId, archived } = parseIpcRequest(
        automationArchiveRunRequestSchema,
        AUTOMATIONS_ARCHIVE_RUN_CHANNEL,
        request
      )
      archiveAutomationRun(deps.db, runId, archived)
      return emitAndReturnState()
    })

    ipcMainApi.handle(
      AUTOMATIONS_OPEN_SESSION_CHANNEL,
      async (_event, request: unknown): Promise<AutomationsOpenSessionResponse> => {
        const { runId } = parseIpcRequest(automationRunIdRequestSchema, AUTOMATIONS_OPEN_SESSION_CHANNEL, request)
        const run = getAutomationRun(deps.db, runId)
        if (!run || !run.sessionId) {
          throw new Error('运行记录不存在或未关联会话')
        }
        if (!deps.hasSession(run.sessionId)) {
          throw new Error('会话文件已被删除')
        }
        promoteAutomationSession(deps.db, run.id)
        markAutomationRunRead(deps.db, run.id)
        await deps.switchToSession(run.sessionId)
        broadcastState()
        return { sessionId: run.sessionId }
      }
    )
  }

  return {
    broadcastState,
    getActiveRuleCount: () => countActiveAutomationRules(deps.db),
    scheduler,
    runner,
    dispose: () => {
      scheduler.stop()
      if (powerMonitorApi) {
        if (typeof powerMonitorApi.removeListener === 'function') {
          powerMonitorApi.removeListener('resume', onSystemResume)
        } else if (typeof powerMonitorApi.off === 'function') {
          powerMonitorApi.off('resume', onSystemResume)
        }
      }
    },
  }
}
