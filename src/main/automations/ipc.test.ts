import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, it, vi } from 'vitest'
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
  type AutomationsStateResponse,
} from '../../shared/protocol.ts'
import type { SessionHub, SessionReplyResult } from '../chat/session-hub.ts'
import { ensureSettingsTable } from '../db.ts'
import { createDb } from '../db/client.ts'
import { ensureImTables, upsertImBinding } from '../im/store.ts'
import { listHiddenAutomationSessionIds } from './store.ts'

const { handlers, powerMonitorMock, shownNotifications, FakeNotification } = vi.hoisted(() => {
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events')
  const shown: Array<{ title: string; body: string; emitter: EventEmitter }> = []
  class MockNotification extends EE {
    static isSupported = vi.fn<() => boolean>(() => true)
    title: string
    body: string
    constructor(opts: { title: string; body: string }) {
      super()
      this.title = opts.title
      this.body = opts.body
    }
    show(): void {
      shown.push({ title: this.title, body: this.body, emitter: this })
    }
  }
  return {
    handlers: new Map<string, (event: unknown, request?: unknown) => unknown>(),
    powerMonitorMock: new EE(),
    shownNotifications: shown,
    FakeNotification: MockNotification,
  }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, request?: unknown) => unknown) => {
      handlers.set(channel, handler)
    },
  },
  powerMonitor: powerMonitorMock,
  Notification: FakeNotification,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeWindow(opts?: { focused?: boolean; minimized?: boolean }) {
  const events: Array<{ channel: string; payload: AutomationsStateResponse }> = []
  return {
    events,
    window: {
      isDestroyed: () => false,
      isFocused: () => opts?.focused ?? true,
      isMinimized: () => opts?.minimized ?? false,
      restore: vi.fn<() => void>(),
      show: vi.fn<() => void>(),
      focus: vi.fn<() => void>(),
      webContents: {
        send: (channel: string, payload: unknown) => {
          if (channel === AUTOMATIONS_STATE_EVENT_CHANNEL) {
            events.push({ channel, payload: payload as AutomationsStateResponse })
          }
        },
      },
    },
  }
}

function makeSessionHub(runAutomationTurn: SessionHub['runAutomationTurn']): SessionHub {
  return { runAutomationTurn } as unknown as SessionHub
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(() => {
  handlers.clear()
  shownNotifications.length = 0
  powerMonitorMock.removeAllListeners()
  FakeNotification.isSupported.mockReturnValue(true)
})

describe('automations ipc', () => {
  it('supports save/list/toggle/delete lifecycle, materializes new sessions on save, and rejects invalid cron or deleted sessions without orphan files', async () => {
    const { registerAutomationsIpc } = await import('./ipc.ts')
    const db = createDb(new DatabaseSync(':memory:'))
    ensureSettingsTable(db)
    ensureImTables(db)
    upsertImBinding(db, {
      channel: 'wechat',
      externalChatId: 'wx-user-1',
      sessionId: 'im-sess-1',
      replyContext: { userId: 'wx-user-1' },
    })

    const win = makeWindow()
    const activeCounts: number[] = []
    const existingSessions = new Set<string>(['existing-sess-1'])
    const createdSessions: Array<{ id: string; title: string }> = []
    let createdSeq = 0
    const runtime = registerAutomationsIpc({
      getWindow: () => win.window as never,
      db,
      sessionHub: makeSessionHub(async ({ sessionId }) => ({
        sessionId: sessionId ?? 's',
        messageId: 'm',
        text: 'ok',
        stopReason: 'stop',
      })),
      agentDir: 'C:\\nonexistent-agent',
      getConfigRevision: () => 1,
      pushImText: async () => ({ ok: true }),
      hasSession: (sid) => existingSessions.has(sid),
      createPersistentSession: (title) => {
        createdSeq += 1
        const id = `created-sess-${createdSeq}`
        existingSessions.add(id)
        const item = { id, title }
        createdSessions.push(item)
        return item
      },
      switchToSession: async () => {},
      onActiveCountChanged: (count) => activeCounts.push(count),
    })

    try {
      const list = handlers.get(AUTOMATIONS_LIST_CHANNEL)!
      const save = handlers.get(AUTOMATIONS_SAVE_CHANNEL)!
      const toggle = handlers.get(AUTOMATIONS_TOGGLE_CHANNEL)!
      const del = handlers.get(AUTOMATIONS_DELETE_CHANNEL)!

      assert.equal(activeCounts[0], 0)
      assert.equal(powerMonitorMock.listenerCount('resume'), 1)

      const initial = list(null) as AutomationsStateResponse
      assert.equal(initial.rules.length, 0)
      assert.equal(initial.pushTargets.length, 1)
      assert.equal(initial.pushTargets[0]!.chatId, 'wx-user-1')

      // Invalid cron rejected before creating new session files
      assert.throws(() =>
        save(null, {
          name: '坏规则',
          prompt: 'hi',
          newSessionTitles: [''],
          schedule: { kind: 'cron', expression: 'invalid cron' },
        })
      )
      assert.equal(createdSessions.length, 0)

      // Missing existing session rejected before creating new session files
      assert.throws(
        () =>
          save(null, {
            name: '坏会话',
            prompt: 'hi',
            sessionIds: ['deleted-sess'],
            newSessionTitles: [''],
            schedule: { kind: 'daily', hour: 9, minute: 0 },
          }),
        /包含已删除会话/
      )
      assert.equal(createdSessions.length, 0)

      // Empty sessions rejected by zod
      assert.throws(() =>
        save(null, {
          name: '无会话',
          prompt: 'hi',
          sessionIds: [],
          schedule: { kind: 'daily', hour: 9, minute: 0 },
        })
      )

      // Mixing existing + new sessions materializes new session with fallback rule name
      const afterSave = save(null, {
        name: '每日简报',
        prompt: '总结今天动态',
        sessionIds: ['existing-sess-1'],
        newSessionTitles: [''],
        schedule: { kind: 'daily', hour: 9, minute: 0 },
        pushTargets: [{ channel: 'wechat', chatId: 'wx-user-1', label: '微信 · wx-user-1' }],
      }) as AutomationsStateResponse
      assert.equal(afterSave.rules.length, 1)
      assert.deepEqual(afterSave.rules[0]!.sessionIds, ['existing-sess-1', 'created-sess-1'])
      assert.deepEqual(createdSessions, [{ id: 'created-sess-1', title: '每日简报' }])
      assert.equal(afterSave.activeRuleCount, 1)
      assert.equal(activeCounts.at(-1), 1)
      const ruleId = afterSave.rules[0]!.id

      const afterToggle = toggle(null, { id: ruleId, enabled: false }) as AutomationsStateResponse
      assert.equal(afterToggle.rules[0]!.enabled, false)
      assert.equal(afterToggle.activeRuleCount, 0)
      assert.equal(activeCounts.at(-1), 0)

      const afterDelete = del(null, { id: ruleId }) as AutomationsStateResponse
      assert.equal(afterDelete.rules.length, 0)
      assert.equal(afterDelete.activeRuleCount, 0)
    } finally {
      runtime.dispose()
      assert.equal(powerMonitorMock.listenerCount('resume'), 0)
      db.$client.close()
    }
  })

  it('run-now returns immediately with running row, blocks duplicate trigger, enforces cap, and records IM delivery', async () => {
    const { registerAutomationsIpc } = await import('./ipc.ts')
    const db = createDb(new DatabaseSync(':memory:'))
    const win = makeWindow({ focused: false })
    const gate = deferred<SessionReplyResult>()
    const pushed: Array<{ target: AutomationPushTarget; text: string }> = []

    const runtime = registerAutomationsIpc({
      getWindow: () => win.window as never,
      db,
      sessionHub: makeSessionHub(async () => gate.promise),
      agentDir: 'C:\\nonexistent-agent',
      getConfigRevision: () => 2,
      pushImText: async (target, text) => {
        pushed.push({ target, text })
        return { ok: true }
      },
      hasSession: () => true,
      createPersistentSession: (title) => ({ id: 'auto-sess-1', title }),
      switchToSession: async () => {},
      maxConcurrent: 1,
    })

    try {
      const save = handlers.get(AUTOMATIONS_SAVE_CHANNEL)!
      const runNow = handlers.get(AUTOMATIONS_RUN_NOW_CHANNEL)!
      const list = handlers.get(AUTOMATIONS_LIST_CHANNEL)!

      const created = save(null, {
        name: '推送任务',
        prompt: '汇报状态',
        sessionIds: ['auto-sess-1'],
        schedule: { kind: 'interval', everyMinutes: 30 },
        pushTargets: [{ channel: 'qq', chatId: 'qq-1', chatKind: 'c2c', label: 'QQ 私聊 · qq-1' }],
      }) as AutomationsStateResponse
      const second = save(null, {
        name: '第二任务',
        prompt: '汇报状态 2',
        sessionIds: ['auto-sess-2'],
        schedule: { kind: 'interval', everyMinutes: 30 },
      }) as AutomationsStateResponse
      const ruleId = created.rules[0]!.id
      const secondId = second.rules[1]!.id

      assert.throws(() => runNow(null, { id: 'missing' }), /自动化规则不存在/)

      const immediate = runNow(null, { id: ruleId }) as AutomationsStateResponse
      assert.equal(immediate.runs.length, 1)
      assert.equal(immediate.runs[0]!.status, 'running')
      assert.equal(immediate.runs[0]!.trigger, 'manual')

      assert.throws(() => runNow(null, { id: ruleId }), /该自动化正在运行中/)
      assert.throws(() => runNow(null, { id: secondId }), /并发运行任务已达上限/)

      gate.resolve({
        sessionId: 'auto-sess-1',
        messageId: 'm-1',
        text: '一切正常',
        stopReason: 'stop',
      })

      await waitFor(() => (list(null) as AutomationsStateResponse).runs[0]?.status === 'done')

      const settled = list(null) as AutomationsStateResponse
      assert.equal(settled.runs[0]!.sessionId, 'auto-sess-1')
      assert.equal(settled.runs[0]!.summary, '一切正常')
      assert.equal(settled.runs[0]!.imDelivery.length, 1)
      assert.equal(settled.runs[0]!.imDelivery[0]!.status, 'sent')
      assert.equal(pushed.length, 1)
      assert.match(pushed[0]!.text, /推送任务/)
      assert.match(pushed[0]!.text, /一切正常/)
      assert.equal(shownNotifications.length, 1)
      assert.equal(shownNotifications[0]!.title, '推送任务')
      shownNotifications[0]!.emitter.emit('click')
      assert.equal(win.window.show.mock.calls.length, 1)
      assert.equal(win.window.focus.mock.calls.length, 1)
    } finally {
      runtime.dispose()
      db.$client.close()
    }
  })

  it('open-session switches and marks read, validates deleted session, and read/archive handlers update unreadCount', async () => {
    const { registerAutomationsIpc } = await import('./ipc.ts')
    const db = createDb(new DatabaseSync(':memory:'))
    const win = makeWindow()
    let runCounter = 0
    const existingSessions = new Set<string>(['auto-sess-1', 'auto-sess-2', 'auto-sess-3'])
    const switchedTo: string[] = []

    const runtime = registerAutomationsIpc({
      getWindow: () => win.window as never,
      db,
      sessionHub: makeSessionHub(async ({ sessionId }) => {
        runCounter += 1
        return {
          sessionId: sessionId ?? `auto-sess-${runCounter}`,
          messageId: `m-${runCounter}`,
          text: `结果 ${runCounter}`,
          stopReason: 'stop',
        }
      }),
      agentDir: 'C:\\nonexistent-agent',
      getConfigRevision: () => 1,
      pushImText: async () => ({ ok: true }),
      hasSession: (sid) => existingSessions.has(sid),
      createPersistentSession: (title) => ({ id: 'created-unused', title }),
      switchToSession: async (sid) => {
        switchedTo.push(sid)
      },
    })

    try {
      const save = handlers.get(AUTOMATIONS_SAVE_CHANNEL)!
      const runNow = handlers.get(AUTOMATIONS_RUN_NOW_CHANNEL)!
      const list = handlers.get(AUTOMATIONS_LIST_CHANNEL)!
      const openSession = handlers.get(AUTOMATIONS_OPEN_SESSION_CHANNEL)!
      const markRead = handlers.get(AUTOMATIONS_MARK_RUN_READ_CHANNEL)!
      const markAllRead = handlers.get(AUTOMATIONS_MARK_ALL_READ_CHANNEL)!
      const archiveRun = handlers.get(AUTOMATIONS_ARCHIVE_RUN_CHANNEL)!

      const saved = save(null, {
        name: '巡检',
        prompt: 'check',
        sessionIds: ['auto-sess-1', 'auto-sess-2', 'auto-sess-3'],
        schedule: { kind: 'daily', hour: 8, minute: 0 },
      }) as AutomationsStateResponse
      const ruleId = saved.rules[0]!.id

      runNow(null, { id: ruleId })
      await waitFor(() => (list(null) as AutomationsStateResponse).runs.filter((r) => r.status === 'done').length === 3)

      const allState = list(null) as AutomationsStateResponse
      assert.equal(allState.unreadCount, 3)
      const r1 = allState.runs.find((r) => r.sessionId === 'auto-sess-1')!
      const r2 = allState.runs.find((r) => r.sessionId === 'auto-sess-2')!
      const r3 = allState.runs.find((r) => r.sessionId === 'auto-sess-3')!
      // Bound sessions stay visible in sidebar immediately
      assert.equal(listHiddenAutomationSessionIds(db).size, 0)

      // Simulate deleting auto-sess-2 after the run completed
      existingSessions.delete('auto-sess-2')

      await assert.rejects(
        () => openSession(null, { runId: 'missing' }) as Promise<unknown>,
        /运行记录不存在或未关联会话/
      )
      await assert.rejects(() => openSession(null, { runId: r2.id }) as Promise<unknown>, /会话文件已被删除/)

      const opened = await (openSession(null, { runId: r1.id }) as Promise<{ sessionId: string }>)
      assert.deepEqual(opened, { sessionId: 'auto-sess-1' })
      assert.deepEqual(switchedTo, ['auto-sess-1'])
      assert.equal((list(null) as AutomationsStateResponse).unreadCount, 2)

      const afterArchive = archiveRun(null, { runId: r2.id, archived: true }) as AutomationsStateResponse
      assert.equal(afterArchive.unreadCount, 1)

      const afterUnarchive = archiveRun(null, { runId: r2.id, archived: false }) as AutomationsStateResponse
      assert.equal(afterUnarchive.unreadCount, 2)

      const afterMarkOne = markRead(null, { runId: r2.id }) as AutomationsStateResponse
      assert.equal(afterMarkOne.unreadCount, 1)

      const afterMarkAll = markAllRead(null) as AutomationsStateResponse
      assert.equal(afterMarkAll.unreadCount, 0)
      assert.ok(afterMarkAll.runs.find((r) => r.id === r3.id)?.readAt)
    } finally {
      runtime.dispose()
      db.$client.close()
    }
  })
})
