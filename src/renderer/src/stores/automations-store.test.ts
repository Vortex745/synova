import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import type {
  AutomationRuleView,
  AutomationRunView,
  AutomationSaveInput,
  AutomationsStateResponse,
} from '../../../shared/protocol.ts'
import {
  AUTOMATION_TEMPLATES,
  defaultScheduleForKind,
  formatNextRunTime,
  formatScheduleLabel,
  formatShortTime,
  WEEKDAY_LABELS,
} from '../components/automations/schedule-format.ts'
import { useAutomationsStore } from './automations-store.ts'

const originalWindow = globalThis.window

function makeRule(overrides?: Partial<AutomationRuleView>): AutomationRuleView {
  return {
    id: 'rule-1',
    name: '每日巡检',
    prompt: '检查工作区',
    skillIds: [],
    sessionIds: ['sess-1'],
    schedule: { kind: 'daily', hour: 9, minute: 0 },
    pushTargets: [],
    enabled: true,
    nextRunAt: '2026-12-27T01:00:00.000Z',
    lastRunAt: null,
    consecutiveFailures: 0,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  }
}

function makeRun(overrides?: Partial<AutomationRunView>): AutomationRunView {
  return {
    id: 'run-1',
    automationId: 'rule-1',
    automationName: '每日巡检',
    sessionId: 'sess-1',
    trigger: 'scheduled',
    status: 'done',
    summary: '一切正常',
    error: null,
    imDelivery: [],
    readAt: null,
    archivedAt: null,
    startedAt: '2026-12-26T09:00:00.000Z',
    finishedAt: '2026-12-26T09:00:05.000Z',
    promotedAt: null,
    ...overrides,
  }
}

function makeState(overrides?: Partial<AutomationsStateResponse>): AutomationsStateResponse {
  return {
    rules: [makeRule()],
    runs: [makeRun()],
    unreadCount: 1,
    pushTargets: [{ channel: 'wechat', chatId: 'wx-1', label: '张三' }],
    activeRuleCount: 1,
    ...overrides,
  }
}

function setMockWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', {
    value,
    configurable: true,
    writable: true,
  })
}

function stubWindow(overrides: Partial<Window['api']> = {}): void {
  const defaultState = makeState()
  setMockWindow({
    api: {
      listAutomations: async () => defaultState,
      saveAutomation: async (_input: AutomationSaveInput) => defaultState,
      deleteAutomation: async (_id: string) => makeState({ rules: [], activeRuleCount: 0 }),
      toggleAutomation: async (id: string, enabled: boolean) =>
        makeState({ rules: [makeRule({ id, enabled })], activeRuleCount: enabled ? 1 : 0 }),
      runAutomationNow: async (id: string) =>
        makeState({ runs: [makeRun({ id: 'run-manual', automationId: id, trigger: 'manual', status: 'running' })] }),
      markAutomationRunRead: async (runId: string) =>
        makeState({
          runs: [makeRun({ id: runId, readAt: '2026-12-26T09:05:00.000Z' })],
          unreadCount: 0,
        }),
      markAllAutomationRunsRead: async () =>
        makeState({
          runs: [makeRun({ readAt: '2026-12-26T09:05:00.000Z' })],
          unreadCount: 0,
        }),
      archiveAutomationRun: async (runId: string, archived: boolean) =>
        makeState({
          runs: [makeRun({ id: runId, archivedAt: archived ? '2026-12-26T09:10:00.000Z' : null })],
          unreadCount: archived ? 0 : 1,
        }),
      openAutomationSession: async (_runId: string) => ({ sessionId: 'sess-opened' }),
      listChatSessions: async () => ({
        sessions: [
          {
            id: 'sess-1',
            title: '日常助手',
            messageCount: 4,
            modified: '2026-12-26T09:00:00.000Z',
            current: true,
          },
        ],
      }),
      onAutomationsState: () => () => {},
      ...overrides,
    },
  })
}

beforeEach(() => {
  useAutomationsStore.setState({
    rules: [],
    runs: [],
    unreadCount: 0,
    pushTargets: [],
    activeRuleCount: 0,
    sessions: [],
    sessionsLoaded: false,
    sessionsVersion: 0,
    loaded: false,
    loading: false,
    saving: false,
    runningRuleIds: {},
    error: null,
    subscribed: false,
  })
})

afterEach(() => {
  setMockWindow(originalWindow)
})

describe('useAutomationsStore', () => {
  test('load populates state, respects silent flag, and strips IPC error prefix', async () => {
    stubWindow({})
    await useAutomationsStore.getState().load()

    const loaded = useAutomationsStore.getState()
    assert.equal(loaded.loaded, true)
    assert.equal(loaded.loading, false)
    assert.equal(loaded.rules.length, 1)
    assert.equal(loaded.runs.length, 1)
    assert.equal(loaded.unreadCount, 1)
    assert.equal(loaded.activeRuleCount, 1)
    assert.equal(loaded.pushTargets.length, 1)
    assert.equal(loaded.error, null)

    stubWindow({
      listAutomations: async () => {
        throw new Error("Error invoking remote method 'automations:list': Error: 读取失败")
      },
    })
    await useAutomationsStore.getState().load({ silent: true })
    assert.equal(useAutomationsStore.getState().error, '读取失败')
    assert.equal(useAutomationsStore.getState().loading, false)
  })

  test('saveRule applies state on success and preserves stripped error on failure', async () => {
    stubWindow({
      saveAutomation: async (input) =>
        makeState({
          rules: [makeRule({ id: 'rule-new', name: input.name, prompt: input.prompt })],
        }),
    })

    const ok = await useAutomationsStore.getState().saveRule({
      name: '新规则',
      prompt: '执行检查',
      sessionIds: ['sess-1'],
      schedule: { kind: 'interval', everyMinutes: 30 },
    })
    assert.equal(ok, true)
    assert.equal(useAutomationsStore.getState().saving, false)
    assert.equal(useAutomationsStore.getState().sessionsVersion, 1)
    assert.equal(useAutomationsStore.getState().rules[0]?.name, '新规则')
    assert.equal(useAutomationsStore.getState().error, null)

    stubWindow({
      saveAutomation: async () => {
        throw new Error("Error invoking remote method 'automations:save': Error: Cron 表达式无效")
      },
    })
    const failed = await useAutomationsStore.getState().saveRule({
      name: '坏规则',
      prompt: '执行检查',
      sessionIds: ['sess-1'],
      schedule: { kind: 'cron', expression: 'invalid' },
    })
    assert.equal(failed, false)
    assert.equal(useAutomationsStore.getState().saving, false)
    assert.equal(useAutomationsStore.getState().error, 'Cron 表达式无效')
  })

  test('toggleRule, deleteRule, markRunRead, markAllRead, archiveRun, openSession, loadSessions', async () => {
    stubWindow({})

    await useAutomationsStore.getState().loadSessions()
    assert.equal(useAutomationsStore.getState().sessionsLoaded, true)
    assert.equal(useAutomationsStore.getState().sessions[0]?.title, '日常助手')

    assert.equal(await useAutomationsStore.getState().toggleRule('rule-1', false), true)
    assert.equal(useAutomationsStore.getState().rules[0]?.enabled, false)
    assert.equal(useAutomationsStore.getState().activeRuleCount, 0)

    assert.equal(await useAutomationsStore.getState().markRunRead('run-1'), true)
    assert.equal(useAutomationsStore.getState().unreadCount, 0)
    assert.ok(useAutomationsStore.getState().runs[0]?.readAt)

    assert.equal(await useAutomationsStore.getState().markAllRead(), true)
    assert.equal(useAutomationsStore.getState().unreadCount, 0)

    assert.equal(await useAutomationsStore.getState().archiveRun('run-1', true), true)
    assert.ok(useAutomationsStore.getState().runs[0]?.archivedAt)

    assert.equal(await useAutomationsStore.getState().openSession('run-1'), 'sess-opened')

    assert.equal(await useAutomationsStore.getState().deleteRule('rule-1'), true)
    assert.equal(useAutomationsStore.getState().rules.length, 0)

    stubWindow({
      openAutomationSession: async () => {
        throw new Error("Error invoking remote method 'automations:open-session': Error: 会话不存在")
      },
    })
    assert.equal(await useAutomationsStore.getState().openSession('missing'), null)
    assert.equal(useAutomationsStore.getState().error, '会话不存在')
    useAutomationsStore.getState().clearError()
    assert.equal(useAutomationsStore.getState().error, null)
  })

  test('runNow tracks runningRuleIds while in flight and clears on settle', async () => {
    let resolveRun!: (value: AutomationsStateResponse) => void
    stubWindow({
      runAutomationNow: () =>
        new Promise<AutomationsStateResponse>((resolve) => {
          resolveRun = resolve
        }),
    })

    const promise = useAutomationsStore.getState().runNow('rule-1')
    assert.equal(useAutomationsStore.getState().runningRuleIds['rule-1'], true)

    resolveRun(makeState({ runs: [makeRun({ status: 'running', trigger: 'manual' })] }))
    assert.equal(await promise, true)
    assert.equal('rule-1' in useAutomationsStore.getState().runningRuleIds, false)
    assert.equal(useAutomationsStore.getState().runs[0]?.trigger, 'manual')

    stubWindow({
      runAutomationNow: async () => {
        throw new Error("Error invoking remote method 'automations:run-now': Error: 规则运行中")
      },
    })
    assert.equal(await useAutomationsStore.getState().runNow('rule-1'), false)
    assert.equal('rule-1' in useAutomationsStore.getState().runningRuleIds, false)
    assert.equal(useAutomationsStore.getState().error, '规则运行中')
  })

  test('init loads, subscribes to live state updates, and unsubscribes cleanly', async () => {
    let listener: ((state: AutomationsStateResponse) => void) | null = null
    let unsubCalled = 0
    let loadCalls = 0
    stubWindow({
      listAutomations: async () => {
        loadCalls += 1
        return makeState({ unreadCount: 0 })
      },
      onAutomationsState: (cb) => {
        listener = cb
        return () => {
          unsubCalled += 1
          listener = null
        }
      },
    })

    const cleanup = useAutomationsStore.getState().init()
    await Promise.resolve()
    assert.equal(loadCalls, 1)
    assert.equal(useAutomationsStore.getState().subscribed, true)
    assert.ok(listener)

    listener!(makeState({ unreadCount: 3, activeRuleCount: 2 }))
    assert.equal(useAutomationsStore.getState().unreadCount, 3)
    assert.equal(useAutomationsStore.getState().activeRuleCount, 2)

    cleanup()
    assert.equal(unsubCalled, 1)
    assert.equal(useAutomationsStore.getState().subscribed, false)
  })
})

describe('schedule-format', () => {
  test('formats all schedule kinds and weekdays', () => {
    assert.deepEqual(WEEKDAY_LABELS, ['日', '一', '二', '三', '四', '五', '六'])
    assert.equal(formatScheduleLabel({ kind: 'interval', everyMinutes: 30 }), '每 30 分钟')
    assert.equal(formatScheduleLabel({ kind: 'interval', everyMinutes: 120 }), '每 2 小时')
    assert.equal(formatScheduleLabel({ kind: 'daily', hour: 9, minute: 0 }), '每天 09:00')
    assert.equal(
      formatScheduleLabel({ kind: 'weekly', weekdays: [5, 1, 3], hour: 9, minute: 0 }),
      '每周一、三、五 09:00'
    )
    assert.equal(formatScheduleLabel({ kind: 'monthly', dayOfMonth: 1, hour: 9, minute: 0 }), '每月 1 日 09:00')
    assert.equal(formatScheduleLabel({ kind: 'cron', expression: '0 9 * * 1-5' }), 'Cron 0 9 * * 1-5')
  })

  test('formats short time, next run time, defaults, and templates', () => {
    const base = new Date(2026, 11, 27, 9, 0, 0).getTime()
    assert.equal(formatShortTime(new Date(base - 15_000).toISOString(), base), '刚刚')
    assert.equal(formatShortTime(new Date(base - 5 * 60_000).toISOString(), base), '5 分钟前')
    assert.equal(formatShortTime(new Date(base - 2 * 3_600_000).toISOString(), base), '2 小时前')
    assert.equal(formatShortTime(new Date(2026, 11, 25, 9, 5, 0).toISOString(), base), '12/25 09:05')

    assert.equal(formatNextRunTime(null), '未计划')
    assert.equal(formatNextRunTime('invalid'), '未计划')
    assert.equal(formatNextRunTime(new Date(2026, 11, 27, 9, 0, 0).toISOString()), '12/27 09:00')

    assert.equal(defaultScheduleForKind('interval').kind, 'interval')
    assert.equal(defaultScheduleForKind('daily').kind, 'daily')
    assert.equal(defaultScheduleForKind('weekly').kind, 'weekly')
    assert.equal(defaultScheduleForKind('monthly').kind, 'monthly')
    assert.equal(defaultScheduleForKind('cron').kind, 'cron')

    assert.equal(AUTOMATION_TEMPLATES.length, 3)
  })
})
