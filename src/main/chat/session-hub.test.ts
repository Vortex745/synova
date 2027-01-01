import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { createTestDb } from '../db/test-db.ts'
import { createTaskDispatcher } from '../tasks/dispatcher.ts'
import { getTask } from '../tasks/store.ts'
import { createSessionHub, type SessionReplyResult } from './session-hub.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-session-hub-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('session hub multi-session routing and eviction', () => {
  it('isolates IM sessions, enforces maxActiveImRouters LRU eviction, and shares live router with desktop', async () => {
    const dir = makeTempDir()
    let clock = 1_000
    const desktopChunks: string[] = []

    const hub = createSessionHub({
      now: () => clock,
      maxActiveImRouters: 2,
      imIdleTtlMs: 60_000,
      desktopCallbacks: {
        onChunk: (ev) => {
          if (ev.delta) desktopChunks.push(ev.delta)
        },
        onNotice: () => {},
        onStreamEvent: () => {},
        onThinking: () => {},
        onCompaction: () => {},
        onContext: () => {},
        onCheckpoint: () => {},
      },
      buildRouterOptions: ({ sessionId, newSession, uiBlocksEnabled, callbacks }) => ({
        mode: 'fake',
        cwd: dir,
        agentDir: dir,
        sessionDir: dir,
        resumeSessionId: sessionId,
        newSession,
        uiBlocksEnabled,
        onChunk: callbacks.onChunk,
        onNotice: callbacks.onNotice,
        onStreamEvent: callbacks.onStreamEvent,
        onThinking: callbacks.onThinking,
        onCompaction: callbacks.onCompaction,
        onContext: callbacks.onContext,
        onCheckpoint: callbacks.onCheckpoint,
        onTurnSettled: callbacks.onTurnSettled,
      }),
    })

    try {
      const r1 = await hub.sendImMessage({ channel: 'wechat', text: '微信会话一', configRevision: 1 })
      assert.ok(r1.text.includes('微信会话一'))
      clock += 10_000

      const r2 = await hub.sendImMessage({ channel: 'qq', text: 'QQ会话二', configRevision: 1 })
      assert.ok(r2.text.includes('QQ会话二'))
      assert.notEqual(r1.sessionId, r2.sessionId)
      assert.equal(hub.getActiveImSessionCount(), 2)
      clock += 10_000

      // 第 3 个 IM 会话触发并发上限 2，淘汰最久未用的 r1
      const r3 = await hub.sendImMessage({ channel: 'wechat', text: '微信会话三', configRevision: 1 })
      assert.ok(r3.text.includes('微信会话三'))
      assert.equal(hub.getActiveImSessionCount(), 2)

      // 桌面端切换到 r2：应复用同一活跃 Router 实例而非重复打开 .jsonl
      const desktopRouter = await hub.acquireDesktopRouter({
        target: { resumeId: r2.sessionId },
        uiBlocksEnabled: true,
        configRevision: 1,
      })
      assert.equal(desktopRouter.getSessionId(), r2.sessionId)
      const before = desktopChunks.length
      const r2Follow = await hub.sendImMessage({
        channel: 'qq',
        sessionId: r2.sessionId,
        text: '同会话桌面同步',
        configRevision: 1,
      })
      assert.ok(r2Follow.text.includes('同会话桌面同步'))
      assert.ok(desktopChunks.length > before, 'shared session should stream to desktop too')

      // 超过空闲 TTL 时仅淘汰非桌面占用的 IM 会话（r3），不淘汰桌面正在查看的 r2
      clock += 120_000
      const evicted = hub.evictIdleImSessions(clock)
      assert.deepEqual(evicted, [r3.sessionId])
    } finally {
      hub.disposeAll()
    }
  })

  it('routes asynchronous Worker task reports back to the originating IM session instead of desktop session', async () => {
    const dir = makeTempDir()
    const db = createTestDb()
    const desktopTaskIds: string[] = []
    const desktopTexts: string[] = []
    const imReplies: SessionReplyResult[] = []

    const hub = createSessionHub({
      desktopCallbacks: {
        onChunk: (ev) => {
          if (ev.delta) desktopTexts.push(ev.delta)
        },
        onNotice: () => {},
        onStreamEvent: () => {},
        onThinking: () => {},
        onCompaction: () => {},
        onContext: () => {},
        onCheckpoint: () => {},
      },
      buildRouterOptions: ({ source, sessionId, newSession, uiBlocksEnabled, callbacks, getBoundSessionId }) => ({
        mode: 'fake',
        cwd: dir,
        agentDir: dir,
        sessionDir: dir,
        resumeSessionId: sessionId,
        newSession,
        uiBlocksEnabled,
        onDispatchTask: (input) =>
          dispatcher.handleDispatch({
            ...input,
            sessionId: getBoundSessionId(),
            source,
          }),
        onChunk: callbacks.onChunk,
        onNotice: callbacks.onNotice,
        onStreamEvent: callbacks.onStreamEvent,
        onThinking: callbacks.onThinking,
        onCompaction: callbacks.onCompaction,
        onContext: callbacks.onContext,
        onCheckpoint: callbacks.onCheckpoint,
        onTurnSettled: callbacks.onTurnSettled,
      }),
    })

    const dispatcher = createTaskDispatcher({
      db,
      workspaceRoot: join(dir, 'workspace'),
      agentDir: dir,
      workerMode: 'fake',
      resolveRouter: (sessionId) => hub.resolveRouterForSession(sessionId),
      getDesktopSessionId: () => 'unrelated-desktop-session',
      onTaskEvent: (event) => desktopTaskIds.push(event.taskId),
      onActivity: (event) => desktopTaskIds.push(event.taskId),
      onSubagentStep: (event) => desktopTaskIds.push(event.taskId),
      onNotice: () => {},
    })

    try {
      const desktop = await hub.acquireDesktopRouter({
        target: { new: true },
        uiBlocksEnabled: true,
        configRevision: 1,
      })
      dispatcher.attachRouter(desktop)

      const imSession = await hub.acquireImSession({ channel: 'wechat', configRevision: 1 })
      hub.subscribeSessionReplies(imSession.sessionId, (reply) => imReplies.push(reply))

      const initial = await hub.sendImMessage({
        channel: 'wechat',
        sessionId: imSession.sessionId,
        text: '写一个 report-route.js',
        configRevision: 1,
      })
      assert.ok(initial.text.includes('已收到任务回执'))

      // 等待后台 Worker 完成并回注到 IM 会话而非桌面会话
      await new Promise<void>((resolve, reject) => {
        const started = Date.now()
        const check = () => {
          if (imReplies.some((r) => r.text.includes('report-route.js'))) resolve()
          else if (Date.now() - started > 10_000) reject(new Error('timeout waiting for IM task report'))
          else setTimeout(check, 20)
        }
        check()
      })

      assert.deepEqual(desktopTaskIds, [], 'desktop must not receive IM worker events')
      assert.equal(desktopTexts.join(''), '', 'desktop session must not receive IM task report')
      const allTasks = db.$client.prepare('SELECT id FROM tasks').all() as Array<{ id: string }>
      assert.equal(allTasks.length, 1)
      assert.equal(getTask(db, allTasks[0]!.id)?.sessionId, imSession.sessionId)
    } finally {
      hub.disposeAll()
      db.$client.close()
    }
  })

  it('runs automation turn with isolated cwd/source, disposes when unopened, and keeps alive when opened on desktop mid-run', async () => {
    const sessionDir = makeTempDir()
    const seenOptions: Array<{ source: string; cwd?: string; uiBlocksEnabled: boolean; newSession?: boolean }> = []
    const desktopChunks: string[] = []

    const hub = createSessionHub({
      desktopCallbacks: {
        onChunk: (ev) => {
          if (ev.delta) desktopChunks.push(ev.delta)
        },
        onNotice: () => {},
        onStreamEvent: () => {},
        onThinking: () => {},
        onCompaction: () => {},
        onContext: () => {},
        onCheckpoint: () => {},
      },
      buildRouterOptions: ({ source, sessionId, newSession, cwd, uiBlocksEnabled, callbacks }) => {
        seenOptions.push({ source, cwd, uiBlocksEnabled, newSession })
        return {
          mode: 'fake',
          cwd: cwd ?? sessionDir,
          sessionCwd: sessionDir,
          agentDir: sessionDir,
          sessionDir,
          resumeSessionId: sessionId,
          newSession,
          fakeStreamDelayMs: 60,
          uiBlocksEnabled,
          onChunk: callbacks.onChunk,
          onNotice: callbacks.onNotice,
          onStreamEvent: callbacks.onStreamEvent,
          onThinking: callbacks.onThinking,
          onCompaction: callbacks.onCompaction,
          onContext: callbacks.onContext,
          onCheckpoint: callbacks.onCheckpoint,
          onTurnSettled: callbacks.onTurnSettled,
        }
      },
    })

    try {
      let createdId = ''
      const firstReply = await hub.runAutomationTurn({
        prompt: '每日晨报',
        configRevision: 1,
        onSessionCreated: (id) => {
          createdId = id
        },
      })
      assert.ok(createdId)
      assert.equal(firstReply.sessionId, createdId)
      assert.ok(firstReply.text.includes('每日晨报'))
      assert.deepEqual(seenOptions[0], {
        source: 'automation',
        cwd: undefined,
        uiBlocksEnabled: false,
        newSession: true,
      })
      assert.equal(hub.getActiveImSessionCount(), 0)
      assert.equal(await hub.resolveRouterForSession(createdId), null)

      // 复用已有会话（先离屏恢复再释放）
      const resumedReply = await hub.runAutomationTurn({
        prompt: '续写晨报',
        sessionId: createdId,
        configRevision: 1,
      })
      assert.equal(resumedReply.sessionId, createdId)
      assert.ok(resumedReply.text.includes('续写晨报'))
      assert.equal(seenOptions[1]?.newSession, false)
      assert.equal(await hub.resolveRouterForSession(createdId), null)

      // 桌面已打开该会话时直接复用同一 Router，不重复 spawn 且完成后保留桌面占用
      await hub.acquireDesktopRouter({
        target: { resumeId: createdId },
        uiBlocksEnabled: true,
        configRevision: 1,
      })
      const optionsCountBeforeShared = seenOptions.length
      const sharedReply = await hub.runAutomationTurn({
        prompt: '桌面在线期间触发自动化',
        sessionId: createdId,
        configRevision: 1,
      })
      assert.equal(seenOptions.length, optionsCountBeforeShared)
      assert.equal(sharedReply.sessionId, createdId)
      assert.equal(hub.getDesktopRouter()?.getSessionId(), createdId)
      assert.ok(await hub.resolveRouterForSession(createdId))
      assert.ok(desktopChunks.join('').includes('桌面在线期间触发自动化'))
    } finally {
      hub.disposeAll()
    }
  })
})

describe('session hub pending desktop inputs and idle-merged task reports', () => {
  function makeReportHub(delayMs = 45) {
    const dir = makeTempDir()
    const desktopChunks: Array<{ messageId: string; delta: string; done: boolean; time: number }> = []
    const desktopNotices: string[] = []
    const hub = createSessionHub({
      desktopCallbacks: {
        onChunk: (ev) =>
          desktopChunks.push({ messageId: ev.messageId, delta: ev.delta, done: ev.done, time: Date.now() }),
        onNotice: (ev) => desktopNotices.push(ev.message),
        onStreamEvent: () => {},
        onThinking: () => {},
        onCompaction: () => {},
        onContext: () => {},
        onCheckpoint: () => {},
      },
      buildRouterOptions: ({ sessionId, newSession, uiBlocksEnabled, callbacks }) => ({
        mode: 'fake',
        cwd: dir,
        agentDir: dir,
        sessionDir: dir,
        resumeSessionId: sessionId,
        newSession,
        uiBlocksEnabled,
        fakeStreamDelayMs: delayMs,
        onChunk: callbacks.onChunk,
        onNotice: callbacks.onNotice,
        onStreamEvent: callbacks.onStreamEvent,
        onThinking: callbacks.onThinking,
        onCompaction: callbacks.onCompaction,
        onContext: callbacks.onContext,
        onCheckpoint: callbacks.onCheckpoint,
        onTurnSettled: callbacks.onTurnSettled,
      }),
    })
    return { hub, desktopChunks, desktopNotices }
  }

  function until(predicate: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
    return new Promise((resolve, reject) => {
      const started = Date.now()
      const check = (): void => {
        if (predicate()) resolve()
        else if (Date.now() - started > timeoutMs) reject(new Error(`timeout waiting for ${what}`))
        else setTimeout(check, 15)
      }
      check()
    })
  }

  it('desktop task reports wait for queued user turns and merge into one summary bubble when idle', async () => {
    const { hub, desktopChunks, desktopNotices } = makeReportHub(40)
    try {
      const router = await hub.acquireDesktopRouter({
        target: { new: true },
        uiBlocksEnabled: false,
        configRevision: 1,
      })
      const sid = router.getSessionId()
      const userA = await router.send('用户问题A', undefined, { source: 'desktop', messageId: 'uA' })
      const userB = await router.send('用户追问B', undefined, { source: 'desktop', messageId: 'uB' })
      assert.equal(router.getPendingInputs({ source: 'desktop' }).length, 1, 'user B queued behind running A')

      hub.notifyTaskReport({ sessionId: sid, taskId: 't1', text: '[task-report] 任务「甲」已完成：artifact-one.js' })
      hub.notifyTaskReport({ sessionId: sid, taskId: 't2', text: '[task-report] 任务「乙」已完成：artifact-two.js' })

      await until(
        () =>
          desktopChunks.some((c) => c.messageId === userA && c.done) &&
          desktopChunks.some((c) => c.messageId === userB && c.done),
        'user A and B turns finished first'
      )
      assert.equal(
        desktopChunks.some((c) => c.delta.includes('artifact-one.js') || c.delta.includes('artifact-two.js')),
        false,
        'report summary must not start before queued user follow-ups finish'
      )

      await until(() => {
        const byId = new Map<string, string>()
        for (const c of desktopChunks) byId.set(c.messageId, (byId.get(c.messageId) ?? '') + c.delta)
        return [...byId.values()].some((t) => t.includes('artifact-one.js') && t.includes('artifact-two.js'))
      }, 'merged summary containing both reports')
      const summaryTexts = new Map<string, string>()
      for (const c of desktopChunks) summaryTexts.set(c.messageId, (summaryTexts.get(c.messageId) ?? '') + c.delta)
      const summaryIds = [...summaryTexts.entries()]
        .filter(([, text]) => text.includes('artifact-one.js') || text.includes('artifact-two.js'))
        .map(([id]) => id)
      assert.deepEqual(summaryIds.length, 1, 'both same-window reports merge into exactly one summary message')
      const summaryId = [...summaryIds][0]!
      assert.notEqual(summaryId, userA)
      assert.notEqual(summaryId, userB)
      assert.equal(router.getLLMCallCount(), 3, 'two user turns + one merged summary call, no auto re-dispatch')
      assert.equal(desktopNotices.length, 0)
    } finally {
      hub.disposeAll()
    }
  })

  it('off-screen desktop summaries are dropped and never fall back to current desktop; IM keeps targeted push', async () => {
    const { hub, desktopChunks } = makeReportHub(10)
    try {
      const r1 = await hub.acquireDesktopRouter({ target: { new: true }, uiBlocksEnabled: false, configRevision: 1 })
      const s1 = r1.getSessionId()
      const r2 = await hub.acquireDesktopRouter({ target: { new: true }, uiBlocksEnabled: false, configRevision: 1 })
      const s2 = r2.getSessionId()
      assert.notEqual(s1, s2)

      hub.notifyTaskReport({ sessionId: s1, taskId: 'off1', text: '[task-report] 离屏完成标记 OFFSCREEN_MARK_991' })
      hub.notifyTaskReport({
        sessionId: undefined,
        taskId: 'no-owner',
        text: '[task-report] 无目标标记 NO_OWNER_MARK_991',
      })
      await new Promise((res) => setTimeout(res, 250))
      const allDesktopText = desktopChunks.map((c) => c.delta).join('')
      assert.ok(
        !allDesktopText.includes('OFFSCREEN_MARK_991'),
        'off-screen desktop report never injected into current desktop'
      )
      assert.ok(!allDesktopText.includes('NO_OWNER_MARK_991'), 'report without target never falls back to desktop')

      const im = await hub.acquireImSession({ channel: 'wechat', configRevision: 1 })
      const imReplies: SessionReplyResult[] = []
      hub.subscribeSessionReplies(im.sessionId, (r) => imReplies.push(r))
      hub.notifyTaskReport({
        sessionId: im.sessionId,
        taskId: 'imt1',
        text: '[task-report] 任务「IM活」已完成：IM-DONE-MARK',
      })
      await until(
        () => imReplies.some((r) => r.text.includes('IM-DONE-MARK')),
        'IM targeted task report reply delivered'
      )
    } finally {
      hub.disposeAll()
    }
  })

  it('cancelDesktopPendingInputs removes only desktop waiting items, saves draft in order, keeps in-flight turn', async () => {
    const { hub } = makeReportHub(60)
    try {
      const router = await hub.acquireDesktopRouter({
        target: { new: true },
        uiBlocksEnabled: false,
        configRevision: 1,
      })
      const sid = router.getSessionId()
      await router.send('首句落盘', undefined, { source: 'desktop' })
      await until(() => router.isIdle(), 'first turn idle')

      await router.send('正在生成的主回答', undefined, { source: 'desktop', messageId: 'inflight-1' })
      await router.send('排队追问一', undefined, { source: 'desktop', messageId: 'pend-d1' })
      await router.send('排队追问二', undefined, { source: 'desktop', messageId: 'pend-d2' })
      await router.send('IM 追问不被误删', undefined, { source: 'qq', messageId: 'pend-qq' })

      assert.equal(hub.getPendingDesktopInputCount(sid), 2)
      const cancelled = hub.cancelDesktopPendingInputs(sid)
      assert.deepEqual(
        cancelled.map((c) => c.text),
        ['排队追问一', '排队追问二']
      )
      assert.deepEqual(router.getPendingInputs({ source: 'desktop' }), [])
      assert.deepEqual(
        router.getPendingInputs({ source: 'qq' }).map((i) => i.id),
        ['pend-qq'],
        'IM waiting item untouched'
      )

      const draft = hub.consumeSessionDraft(sid)
      assert.equal(draft, '排队追问一\n\n排队追问二', 'cancelled texts preserved in memory draft in order')
      assert.equal(hub.consumeSessionDraft(sid), undefined, 'draft consumed once')

      await until(
        () => router.getHistory().some((m) => m.role === 'assistant' && m.content.length > 0),
        'in-flight answer produced'
      )
    } finally {
      hub.disposeAll()
    }
  })
})
