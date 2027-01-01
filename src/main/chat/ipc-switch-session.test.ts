import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it, vi } from 'vitest'
import {
  CHAT_HISTORY_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_SET_THINKING_LEVEL_CHANNEL,
  CHAT_SWITCH_SESSION_CHANNEL,
  type ChatChunkEvent,
  type ChatHistoryEvent,
} from '../../shared/protocol.ts'
import type { Router, RouterOptions } from './router.ts'
import { runWorker } from '../tasks/worker.ts'

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-ipc-switch-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const sentChunks: ChatChunkEvent[] = []
const sentHistories: ChatHistoryEvent[] = []
const createdRouters: Router[] = []
let routerCreateDelayMs = 0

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
      if (routerCreateDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, routerCreateDelayMs))
      }
      const router = await actual.createRouter(options)
      createdRouters.push(router)
      return router
    },
  }
})

afterAll(async () => {
  for (const router of createdRouters) router.dispose()
  const { openDb } = await import('../db.ts')
  openDb().$client.close()
  rmSync(tempUserData, { recursive: true, force: true })
})

function untilDone(messageId: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (sentChunks.some((c) => c.messageId === messageId && c.done)) resolve()
      else setTimeout(check, 5)
    }
    check()
  })
}

describe('chat ipc rapid consecutive session switching', () => {
  it('serializes overlapping switches and emits exactly one reset+history pair for the final target', async () => {
    const prevMode = process.env.SUPER_AGENT_MODE
    process.env.SUPER_AGENT_MODE = 'fake'
    try {
      const { registerChatIpc } = await import('./ipc.ts')
      const { CHAT_CURRENT_SESSION_KEY, getSetting, openDb } = await import('../db.ts')
      const db = openDb()

      registerChatIpc(() => fakeWindow as never, {}, { taskWorkerRunner: runWorker })

      const send = handlers.get(CHAT_SEND_CHANNEL)!
      const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
      const switchSession = handlers.get(CHAT_SWITCH_SESSION_CHANNEL)!
      const setThinking = handlers.get(CHAT_SET_THINKING_LEVEL_CHANNEL)!

      await setThinking(null, { tier: 'high' })

      // 准备 3 个带思考过程的会话 S1 / S2 / S3
      const m1 = (await send(null, { text: '会话一问题' })) as { messageId: string }
      await untilDone(m1.messageId)
      const s1 = getSetting(db, CHAT_CURRENT_SESSION_KEY)!

      await newSession(null)
      const m2 = (await send(null, { text: '会话二问题' })) as { messageId: string }
      await untilDone(m2.messageId)
      const s2 = getSetting(db, CHAT_CURRENT_SESSION_KEY)!

      await newSession(null)
      const m3 = (await send(null, { text: '会话三问题' })) as { messageId: string }
      await untilDone(m3.messageId)
      const s3 = getSetting(db, CHAT_CURRENT_SESSION_KEY)!

      sentHistories.length = 0
      routerCreateDelayMs = 40

      // 连续快速发起重叠切换：S1 → S2 → S1 → S2 → S1（不等待前一次完成）
      await Promise.all([
        switchSession(null, { id: s1 }),
        switchSession(null, { id: s2 }),
        switchSession(null, { id: s1 }),
        switchSession(null, { id: s2 }),
        switchSession(null, { id: s1 }),
      ])
      // 等待任何遗留微任务/定时器冲刷完毕
      await new Promise((resolve) => setTimeout(resolve, 100))

      assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s1, 'final active session must be s1')

      // 每次非 reset 历史都必须紧跟同会话 reset，且最终会话 s1 的历史不得被推送超过一次
      const nonResetEvents = sentHistories.filter((h) => h.reset !== true)
      assert.equal(
        nonResetEvents.length,
        1,
        `expected exactly 1 non-reset history push for final target, got ${JSON.stringify(sentHistories)}`
      )
      assert.equal(nonResetEvents[0]!.sessionId, s1)
      assert.equal(
        nonResetEvents[0]!.messages.filter((m) => m.thinking).length,
        1,
        's1 history must have exactly 1 thinking message'
      )

      // 验证连续来回切回原会话（S1 → S3 → S1 在途取消）后仍停在 S1 且不串历史
      sentHistories.length = 0
      await Promise.all([switchSession(null, { id: s3 }), switchSession(null, { id: s1 })])
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s1)
      assert.ok(
        sentHistories.every((h) => h.sessionId === s1),
        `no stale s3 history may leak after switching back to s1, got ${JSON.stringify(sentHistories)}`
      )

      // 验证交错时序（S1 已在途创建 S3，期间连续切 S1 → S3）：
      // 即使首条被取消的切换在主进程建好了 S3 Router，末条切回 S3 仍必须补推一次 reset+history 给渲染层
      sentHistories.length = 0
      const p1 = switchSession(null, { id: s3 })
      await new Promise((resolve) => setTimeout(resolve, 15))
      const p2 = switchSession(null, { id: s1 })
      const p3 = switchSession(null, { id: s3 })
      await Promise.all([p1, p2, p3])
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s3)
      const staggeredNonReset = sentHistories.filter((h) => h.reset !== true)
      assert.equal(staggeredNonReset.length, 1, `expected 1 history push for s3, got ${JSON.stringify(sentHistories)}`)
      assert.equal(staggeredNonReset[0]!.sessionId, s3)
    } finally {
      routerCreateDelayMs = 0
      if (prevMode === undefined) delete process.env.SUPER_AGENT_MODE
      else process.env.SUPER_AGENT_MODE = prevMode
    }
  })
})
