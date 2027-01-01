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
