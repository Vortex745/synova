import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it, vi } from 'vitest'
import {
  CHAT_DELETE_SESSION_CHANNEL,
  CHAT_HISTORY_CHANNEL,
  CHAT_LIST_SESSIONS_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_SWITCH_SESSION_CHANNEL,
  CHAT_UNDO_DELETE_SESSION_CHANNEL,
  type ChatChunkEvent,
  type ChatDeleteSessionResponse,
  type ChatHistoryEvent,
  type ChatListSessionsResponse,
  type ChatUndoDeleteSessionResponse,
} from '../../shared/protocol.ts'
import type { Router, RouterOptions } from './router.ts'
import { runWorker } from '../tasks/worker.ts'
import { queryMemoryIndex, syncMemoryIndex } from '../memory/fts-index.ts'
import { readMemoryMeta } from '../memory/consolidator.ts'

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-ipc-delete-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const sentChunks: ChatChunkEvent[] = []
const sentHistories: ChatHistoryEvent[] = []
const createdRouters: Router[] = []
let chatIpcRef: { flushPendingDeletes: () => void } | null = null

const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel === 'chat:chunk') sentChunks.push(payload as ChatChunkEvent)
      else if (channel === CHAT_HISTORY_CHANNEL) sentHistories.push(payload as ChatHistoryEvent)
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

vi.mock('./router.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./router.ts')>()
  return {
    ...actual,
    createRouter: async (options: RouterOptions) => {
      const router = await actual.createRouter(options)
      createdRouters.push(router)
      return router
    },
  }
})

afterAll(async () => {
  chatIpcRef?.flushPendingDeletes()
  for (const router of createdRouters) router.dispose()
  const { openDb } = await import('../db.ts')
  openDb().$client.close()
  rmSync(tempUserData, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function untilDone(messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (sentChunks.some((c) => c.messageId === messageId && c.done)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

function untilFirstDelta(messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (sentChunks.some((c) => c.messageId === messageId && c.delta.length > 0)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

describe('chat ipc session deletion with deferred undo and cleanup', () => {
  it('覆盖非法 ID、非当前删除+撤销+定时真删、FTS5 立即不可召回、当前空闲/流式/末条删除与退出清扫', async () => {
    const prevMode = process.env.SUPER_AGENT_MODE
    const prevDelay = process.env.SUPER_AGENT_FAKE_DELAY
    const prevUndo = process.env.SYNOVA_DELETE_UNDO_MS
    process.env.SUPER_AGENT_MODE = 'fake'
    process.env.SUPER_AGENT_FAKE_DELAY = '30'
    process.env.SYNOVA_DELETE_UNDO_MS = '120'

    const agentDir = join(tempUserData, 'pi-agent')
    const pendingDir = join(agentDir, '.pending-delete')
    mkdirSync(pendingDir, { recursive: true })
    // 预置上次崩溃残留的暂存文件与 memory.meta.json 偏移，验证启动清扫
    writeFileSync(join(pendingDir, '2026-12-01T00-00-00-000Z_orphan.jsonl'), '{}\n', 'utf8')
    writeFileSync(
      join(agentDir, 'memory.meta.json'),
      JSON.stringify({ offsets: { '2026-12-01T00-00-00-000Z_orphan.jsonl': 42 }, updatedAt: null }),
      'utf8'
    )

    try {
      const { registerChatIpc } = await import('./ipc.ts')
      const { CHAT_CURRENT_SESSION_KEY, getSetting, openDb } = await import('../db.ts')
      const db = openDb()

      let boundaryCount = 0
      let deletedHookCount = 0

      const chatIpc = registerChatIpc(
        () => fakeWindow as never,
        {
          onSessionBoundary: () => {
            boundaryCount += 1
          },
          onSessionDeleted: () => {
            deletedHookCount += 1
          },
        },
        { taskWorkerRunner: runWorker }
      )
      chatIpcRef = chatIpc

      // 1. 启动清扫已移除上次残留暂存文件及对应 meta 偏移
      assert.equal(existsSync(join(pendingDir, '2026-12-01T00-00-00-000Z_orphan.jsonl')), false)
      assert.equal(readMemoryMeta(agentDir).offsets['2026-12-01T00-00-00-000Z_orphan.jsonl'], undefined)

      const send = handlers.get(CHAT_SEND_CHANNEL)!
      const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
      const listSessions = handlers.get(CHAT_LIST_SESSIONS_CHANNEL)!
      const switchSession = handlers.get(CHAT_SWITCH_SESSION_CHANNEL)!
      const deleteSession = handlers.get(CHAT_DELETE_SESSION_CHANNEL)!
      const undoDelete = handlers.get(CHAT_UNDO_DELETE_SESSION_CHANNEL)!

      // 2. 非法 / 路径穿越 / 不存在的 session id 必须拒绝
      await assert.rejects(() => deleteSession(null, { id: '' }) as Promise<unknown>)
      await assert.rejects(() => deleteSession(null, { id: '../secret' }) as Promise<unknown>)
      await assert.rejects(() => deleteSession(null, { id: 'a/b' }) as Promise<unknown>)
      await assert.rejects(() => deleteSession(null, { id: 'a\\b' }) as Promise<unknown>)
      await assert.rejects(() => deleteSession(null, { id: 'nonexistent-session-id' }) as Promise<unknown>)

      // 准备两条持久化会话 S1（含独特检索词）与 S2（当前）
      const m1 = (await send(null, { text: '会话一独有标记 ZYXELQ9917' })) as { messageId: string }
      await untilDone(m1.messageId)
      const s1Id = getSetting(db, CHAT_CURRENT_SESSION_KEY)!
      assert.ok(s1Id)

      await newSession(null)
      const boundaryAfterNew = boundaryCount
      const m2 = (await send(null, { text: '会话二内容 MNBVCX4421' })) as { messageId: string }
      await untilDone(m2.messageId)
      const s2Id = getSetting(db, CHAT_CURRENT_SESSION_KEY)!
      assert.notEqual(s2Id, s1Id)

      // 构建 FTS5 索引并写入 memory.meta.json，验证删除后立即不可召回 + 超时清偏移
      syncMemoryIndex(agentDir)
      assert.ok(queryMemoryIndex(agentDir, 'ZYXELQ9917').length >= 1)
      const s1FileName = readdirSync(agentDir).find((f) => f.endsWith('.jsonl') && f.includes(s1Id))!
      assert.ok(s1FileName)
      writeFileSync(
        join(agentDir, 'memory.meta.json'),
        JSON.stringify({ offsets: { [s1FileName]: 123 }, updatedAt: null }),
        'utf8'
      )

      // 3. 删除非当前会话 S1 → 立即从列表消失 & FTS5 立即不可召回 & 不影响当前会话
      const delS1 = (await deleteSession(null, { id: s1Id })) as ChatDeleteSessionResponse
      assert.equal(delS1.deleted, true)
      assert.equal(delS1.wasCurrent, false)
      assert.equal(delS1.undoMs, 120)
      assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s2Id)
      assert.equal(boundaryCount, boundaryAfterNew, 'deleting session must not trigger onSessionBoundary')
      const listAfterDelS1 = (await listSessions(null)) as ChatListSessionsResponse
      assert.equal(
        listAfterDelS1.sessions.some((s) => s.id === s1Id),
        false
      )
      assert.equal(queryMemoryIndex(agentDir, 'ZYXELQ9917').length, 0, 'FTS5 must immediately stop recalling S1')

      // 重复删除已暂存 ID 幂等返回 deleted: false
      const delS1Again = (await deleteSession(null, { id: s1Id })) as ChatDeleteSessionResponse
      assert.equal(delS1Again.deleted, false)

      // 4. 窗口期内撤销 S1 → 原文件原子迁回，重新出现在列表，且可再次检索
      const undoS1 = (await undoDelete(null, { id: s1Id })) as ChatUndoDeleteSessionResponse
      assert.equal(undoS1.restored, true)
      assert.equal(undoS1.switched, false)
      const listAfterUndoS1 = (await listSessions(null)) as ChatListSessionsResponse
      assert.equal(
        listAfterUndoS1.sessions.some((s) => s.id === s1Id),
        true
      )
      assert.ok(queryMemoryIndex(agentDir, 'ZYXELQ9917').length >= 1)

      // 再次删除 S1 并等待撤销超时 → 彻底真删且 memory.meta.json 偏移清理
      await deleteSession(null, { id: s1Id })
      await sleep(220)
      assert.equal(existsSync(join(agentDir, s1FileName)), false)
      assert.equal(existsSync(join(pendingDir, s1FileName)), false)
      assert.equal(readMemoryMeta(agentDir).offsets[s1FileName], undefined)
      // 超时后撤销返回 restored: false
      const undoExpired = (await undoDelete(null, { id: s1Id })) as ChatUndoDeleteSessionResponse
      assert.equal(undoExpired.restored, false)

      // 5. 删除当前空闲会话 S2 → 切回空的新会话，撤销时自动切回 S2 并恢复历史
      const historyCountBeforeDelS2 = sentHistories.length
      const delS2 = (await deleteSession(null, { id: s2Id })) as ChatDeleteSessionResponse
      assert.equal(delS2.deleted, true)
      assert.equal(delS2.wasCurrent, true)
      assert.equal(deletedHookCount, 1)
      const afterDelS2Current = getSetting(db, CHAT_CURRENT_SESSION_KEY)!
      assert.notEqual(afterDelS2Current, s2Id)
      assert.ok(sentHistories.slice(historyCountBeforeDelS2).some((h) => h.reset === true && h.messages.length === 0))

      const undoS2 = (await undoDelete(null, { id: s2Id })) as ChatUndoDeleteSessionResponse
      assert.equal(undoS2.restored, true)
      assert.equal(undoS2.switched, true)
      assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s2Id)

      // 6. 删除正在流式输出中的当前会话（也是列表最后一条会话）→ 先 stopRun 再 dispose + 暂存，绝不复活 .jsonl
      await switchSession(null, { id: s2Id })
      const s2FileName = readdirSync(agentDir).find((f) => f.endsWith('.jsonl') && f.includes(s2Id))!
      const streamMsg = (await send(null, { text: '请回复一段流式文本用于流中删除压测' })) as { messageId: string }
      await untilFirstDelta(streamMsg.messageId)

      const delStream = (await deleteSession(null, { id: s2Id })) as ChatDeleteSessionResponse
      assert.equal(delStream.deleted, true)
      assert.equal(delStream.wasCurrent, true)
      assert.equal(existsSync(join(agentDir, s2FileName)), false)

      // 立即模拟退出前 flushPendingDeletes() 同步真删
      chatIpc.flushPendingDeletes()
      assert.equal(existsSync(join(pendingDir, s2FileName)), false)

      // 等待超过假模型流式时长，验证原 .jsonl 绝不复活，且列表为空
      await sleep(350)
      assert.equal(existsSync(join(agentDir, s2FileName)), false, 'deleted streaming session must not resurrect')
      const listFinal = (await listSessions(null)) as ChatListSessionsResponse
      assert.equal(listFinal.sessions.length, 0)
    } finally {
      if (prevMode === undefined) delete process.env.SUPER_AGENT_MODE
      else process.env.SUPER_AGENT_MODE = prevMode
      if (prevDelay === undefined) delete process.env.SUPER_AGENT_FAKE_DELAY
      else process.env.SUPER_AGENT_FAKE_DELAY = prevDelay
      if (prevUndo === undefined) delete process.env.SYNOVA_DELETE_UNDO_MS
      else process.env.SYNOVA_DELETE_UNDO_MS = prevUndo
    }
  })
})
