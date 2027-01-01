import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import {
  CHAT_CANCEL_TASK_CHANNEL,
  CHAT_DELETE_SESSION_CHANNEL,
  CHAT_HISTORY_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_RESUME_TASK_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_STOP_CHANNEL,
  CHAT_SWITCH_SESSION_CHANNEL,
  CHAT_TASK_EVENT_CHANNEL,
  CHAT_UNDO_DELETE_SESSION_CHANNEL,
  type ChatCancelTaskResponse,
  type ChatDeleteSessionResponse,
  type ChatHistoryEvent,
  type ChatResumeTaskResponse,
  type ChatTaskEvent,
  type ChatUndoDeleteSessionResponse,
} from '../../shared/protocol.ts'
import { getTask, insertTask } from '../tasks/store.ts'
import { runWorker } from '../tasks/worker.ts'

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-ipc-tasks-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const sentHistories: ChatHistoryEvent[] = []
const sentChunksRef: Array<{ messageId: string; done: boolean }> = []
const sentTaskEvents: ChatTaskEvent[] = []

const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel === CHAT_HISTORY_CHANNEL) sentHistories.push(payload as ChatHistoryEvent)
      else if (channel === 'chat:chunk') sentChunksRef.push(payload as { messageId: string; done: boolean })
      else if (channel === CHAT_TASK_EVENT_CHANNEL) sentTaskEvents.push(payload as ChatTaskEvent)
    },
  },
}

vi.mock('electron', () => ({
  app: { getPath: () => tempUserData },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, request?: unknown) => unknown) => {
      handlers.set(channel, handler)
    },
  },
}))

let chatIpc: Awaited<ReturnType<typeof import('./ipc.ts').registerChatIpc>> | undefined

beforeAll(async () => {
  process.env.SUPER_AGENT_MODE = 'fake'
  process.env.SUPER_AGENT_WORKER_DELAY = '60'
  const { registerChatIpc } = await import('./ipc.ts')
  chatIpc = registerChatIpc(() => fakeWindow as never, {}, { taskWorkerRunner: runWorker })
  chatIpc.flushToRenderer(fakeWindow as never)
})

afterAll(async () => {
  process.env.SUPER_AGENT_WORKER_DELAY = '0'
  chatIpc?.sessionHub.disposeAll()
  const { openDb } = await import('../db.ts')
  openDb().$client.close()
  rmSync(tempUserData, { recursive: true, force: true })
})

function waitFor(predicate: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('chat ipc task ownership, history snapshots and delete cleanup', () => {
  it('scopes cancel/resume/status to current session, restores tasks in history, and stops generation without killing tasks', async () => {
    const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
    const switchSession = handlers.get(CHAT_SWITCH_SESSION_CHANNEL)!
    const cancelTask = handlers.get(CHAT_CANCEL_TASK_CHANNEL)!
    const resumeTask = handlers.get(CHAT_RESUME_TASK_CHANNEL)!
    const stopChat = handlers.get(CHAT_STOP_CHANNEL)!
    const db = chatIpc!.db

    await newSession(null)
    const s1 = chatIpc!.getCurrentSessionId()!
    const hello = (await handlers.get(CHAT_SEND_CHANNEL)!(null, { text: '初始化 s1 会话落盘' })) as {
      messageId: string
    }
    await waitFor(() => sentChunksRef.some((c) => c.messageId === hello.messageId && c.done), 's1 initial reply done')
    assert.ok(s1)
    const other = chatIpc!.createPersistentSession('S2 归属测试会话')
    const s2 = other.id

    const first = chatIpc!.dispatcher.handleDispatch({
      title: 'S1 运行任务',
      prompt: '写一个 ipc-s1-first.js',
      sessionId: s1,
      source: 'desktop',
      exclusive: true,
    })
    const second = chatIpc!.dispatcher.handleDispatch({
      title: 'S1 排队任务',
      prompt: '写一个 ipc-s1-second.js',
      sessionId: s1,
      source: 'desktop',
    })
    const foreign = chatIpc!.dispatcher.handleDispatch({
      title: 'S2 任务',
      prompt: '写一个 ipc-s2.js',
      sessionId: s2,
      source: 'desktop',
    })

    await waitFor(() => getTask(db, first.taskId)?.status === 'running', 's1 first task running')
    assert.equal(getTask(db, second.taskId)?.status, 'queued')
    assert.equal(getTask(db, foreign.taskId)?.status, 'queued')

    sentHistories.length = 0
    await switchSession(null, { id: s2 })
    const s2Snap = sentHistories.find((h) => h.reset === true)
    assert.ok(s2Snap, 'reset history pushed on switch to s2')
    assert.deepEqual(
      (s2Snap.tasks ?? []).map((t) => t.taskId),
      [foreign.taskId],
      's2 history snapshot contains only s2 tasks'
    )

    await switchSession(null, { id: s1 })
    const s1Snap = sentHistories.filter((h) => h.sessionId === s1 && h.reset === true).at(-1)
    const s1TaskIds = (s1Snap?.tasks ?? []).map((t) => t.taskId)
    assert.ok(s1TaskIds.includes(first.taskId) && s1TaskIds.includes(second.taskId))
    assert.ok(!s1TaskIds.includes(foreign.taskId), 'other session task never appears in s1 history')

    const crossCancel = (await cancelTask(null, { taskId: foreign.taskId })) as ChatCancelTaskResponse
    assert.equal(crossCancel.ok, false)
    assert.match(crossCancel.message, /任务不存在/)
    assert.equal(getTask(db, foreign.taskId)?.status, 'queued')

    const crossResume = (await resumeTask(null, { taskId: foreign.taskId })) as ChatResumeTaskResponse
    assert.equal(crossResume.ok, false)

    await stopChat(null)
    assert.notEqual(getTask(db, first.taskId)?.status, 'aborted')

    const ownCancel = (await cancelTask(null, { taskId: second.taskId })) as ChatCancelTaskResponse
    assert.equal(ownCancel.ok, true)
    assert.equal(getTask(db, second.taskId)?.status, 'aborted')
    assert.deepEqual(
      sentTaskEvents.filter((e) => e.taskId === second.taskId).map((e) => e.status),
      ['queued', 'aborted']
    )
    assert.ok(sentTaskEvents.filter((e) => e.taskId === second.taskId).every((e) => e.sessionId === s1))

    await assert.rejects(() => cancelTask(null, { taskId: '  ' }) as Promise<unknown>)

    await chatIpc!.dispatcher.interrupt(first.taskId, s1)
    await chatIpc!.dispatcher.interruptSessionTasks(s2)
  }, 40_000)

  it('deleting a session aborts queued+running tasks and approvals, and undo never redoes them', async () => {
    const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
    const deleteSession = handlers.get(CHAT_DELETE_SESSION_CHANNEL)!
    const undoDelete = handlers.get(CHAT_UNDO_DELETE_SESSION_CHANNEL)!

    await newSession(null)
    const target = chatIpc!.createPersistentSession('待删除任务会话')
    const id = target.id

    const r1 = chatIpc!.dispatcher.handleDispatch({
      title: '删除会话运行项',
      prompt: '写一个 del-run.js',
      sessionId: id,
      source: 'desktop',
      exclusive: true,
    })
    const r2 = chatIpc!.dispatcher.handleDispatch({
      title: '删除会话排队项',
      prompt: '写一个 del-queued.js',
      sessionId: id,
      source: 'desktop',
    })
    await waitFor(() => getTask(chatIpc!.db, r1.taskId)?.status === 'running', 'delete-target running task')

    const approvalPromise = chatIpc!.approvalBroker.requestApproval({
      taskId: r1.taskId,
      taskTitle: '删除会话运行项',
      toolName: 'bash',
      risk: 'high',
      summary: '测试删除撤销审批',
      commandOrPath: 'echo hi',
      reason: '测试',
      sessionId: id,
      source: 'desktop',
    })
    assert.equal(chatIpc!.approvalBroker.listPending(id).length, 1)

    const del = (await deleteSession(null, { id })) as ChatDeleteSessionResponse
    assert.equal(del.deleted, true)
    assert.deepEqual(del.affectedTasks?.slice().sort(), ['删除会话排队项', '删除会话运行项'].sort())
    assert.equal(getTask(chatIpc!.db, r1.taskId)?.status, 'aborted')
    assert.equal(getTask(chatIpc!.db, r2.taskId)?.status, 'aborted')
    assert.equal(chatIpc!.approvalBroker.listPending(id).length, 0, 'session pending approvals cleared')
    assert.equal(await approvalPromise, 'deny', 'pending approval resolved to deny')
    assert.equal(
      sentTaskEvents.some((e) => e.taskId === r2.taskId && e.status === 'running'),
      false
    )

    const undo = (await undoDelete(null, { id })) as ChatUndoDeleteSessionResponse
    assert.equal(undo.restored, true)
    await sleep(80)
    assert.equal(getTask(chatIpc!.db, r1.taskId)?.status, 'aborted', 'undo must not rerun tasks')
    assert.equal(getTask(chatIpc!.db, r2.taskId)?.status, 'aborted')
    chatIpc!.flushPendingDeletes()
  }, 40_000)

  it('history returns all unfinished plus only the latest 20 terminal tasks of that session', async () => {
    const switchSession = handlers.get(CHAT_SWITCH_SESSION_CHANNEL)!
    const created = chatIpc!.createPersistentSession('二十条终态窗口会话')
    const sid = created.id
    const db = chatIpc!.db
    const baseMs = Date.parse('2026-03-01T00:00:00.000Z')
    for (let i = 0; i < 25; i += 1) {
      insertTask(db, {
        id: `term-${i}`,
        title: `终态 ${i}`,
        status: 'done',
        createdAt: new Date(baseMs + i * 1000).toISOString(),
        sessionId: sid,
      })
    }
    for (let i = 0; i < 3; i += 1) {
      insertTask(db, {
        id: `act-${i}`,
        title: `未完 ${i}`,
        status: i === 0 ? 'running' : 'queued',
        createdAt: new Date(baseMs + (100 + i) * 1000).toISOString(),
        sessionId: sid,
      })
    }
    insertTask(db, {
      id: 'orphan-row',
      title: '无归属历史',
      status: 'done',
      createdAt: new Date(baseMs).toISOString(),
    })

    sentHistories.length = 0
    await switchSession(null, { id: sid })
    const resetSnap = sentHistories.find((h) => h.sessionId === sid && h.reset === true)
    assert.ok(resetSnap)
    const ids = (resetSnap.tasks ?? []).map((t) => t.taskId)
    assert.equal(ids.length, 23, '3 active + 20 recent terminal = 23 rows')
    for (let i = 5; i < 25; i += 1) assert.ok(ids.includes(`term-${i}`), `term-${i} included`)
    for (let i = 0; i < 5; i += 1) assert.ok(!ids.includes(`term-${i}`), `term-${i} older than 20 excluded`)
    for (const a of ['act-0', 'act-1', 'act-2']) assert.ok(ids.includes(a))
    assert.ok(!ids.includes('orphan-row'))
  })

  it('re-pushes current history and task snapshots on renderer reload flushToRenderer calls', async () => {
    const win2Histories: ChatHistoryEvent[] = []
    const win2 = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: unknown) => {
          if (channel === CHAT_HISTORY_CHANNEL) win2Histories.push(payload as ChatHistoryEvent)
        },
      },
    }
    chatIpc!.flushToRenderer(win2 as never)
    await waitFor(() => win2Histories.some((h) => h.reset !== true), 'history pushed on reload flush', 3000)
    const latest = win2Histories.filter((h) => h.reset !== true).at(-1)!
    assert.ok(Array.isArray(latest.tasks), 'reload history carries task snapshots array')
    assert.ok(Array.isArray(latest.messages), 'reload history carries messages array')
  })
})
