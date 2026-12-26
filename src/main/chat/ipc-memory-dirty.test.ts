import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it, vi } from 'vitest'
import { CHAT_NEW_SESSION_CHANNEL, CHAT_SEND_CHANNEL, type ChatChunkEvent } from '../../shared/protocol.ts'
import type { Router, RouterOptions } from './router.ts'

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-ipc-memory-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const sentChunks: ChatChunkEvent[] = []
const createdRouters: Router[] = []
const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel === 'chat:chunk') sentChunks.push(payload as ChatChunkEvent)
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

describe('chat ipc frozen memory snapshot and hooks', () => {
  it('会话内记忆变更保持快照冻结不触发 Router 重建，新建会话后加载最新 <long_term_memory> 快照', async () => {
    const prevMode = process.env.SUPER_AGENT_MODE
    const prevDelay = process.env.SUPER_AGENT_FAKE_DELAY
    process.env.SUPER_AGENT_MODE = 'fake'
    process.env.SUPER_AGENT_FAKE_DELAY = '25'
    try {
      const { registerChatIpc } = await import('./ipc.ts')
      let settled = 0
      let changed = 0
      let boundaries = 0
      let userMsgs = 0

      registerChatIpc(() => fakeWindow as never, {
        onTurnSettled: () => {
          settled += 1
        },
        onMemoryChanged: () => {
          changed += 1
        },
        onSessionBoundary: () => {
          boundaries += 1
        },
        onUserMessage: () => {
          userMsgs += 1
        },
      })

      const send = handlers.get(CHAT_SEND_CHANNEL)!
      const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
      const agentDir = join(tempUserData, 'pi-agent')

      const res1 = (await send(null, { text: '记忆写入 frozen-check: # 冻结快照验证\n会话内写入标记' })) as {
        messageId: string
      }
      await untilDone(res1.messageId)
      assert.equal(changed, 1)
      assert.equal(settled, 1)
      assert.equal(userMsgs, 1)
      assert.equal(createdRouters.length, 1, 'must not rebuild Router mid-turn while busy')

      // 覆盖磁盘 MEMORY.md 后在同会话继续发送：会话快照保持冻结以保护 KV 前缀缓存，不重建 Router
      writeFileSync(join(agentDir, 'MEMORY.md'), '## 全局事实\n- FROZEN-NEXT-SESSION-OK', 'utf8')
      const res2 = (await send(null, { text: '同会话继续发送保持冻结' })) as { messageId: string }
      await untilDone(res2.messageId)
      assert.equal(userMsgs, 2)
      assert.equal(createdRouters.length, 1, 'same session must keep frozen memory snapshot without rebuilding Router')
      assert.ok(!createdRouters[0].getSystemPrompt().includes('FROZEN-NEXT-SESSION-OK'))

      // 新建会话时读取最新冻结快照，进入独立 <long_term_memory> 节而非 <project_instructions>
      await newSession(null)
      assert.equal(boundaries, 1)
      assert.equal(createdRouters.length, 2)
      const nextPrompt = createdRouters[1].getSystemPrompt()
      assert.ok(nextPrompt.includes('<long_term_memory>'))
      assert.ok(nextPrompt.includes('FROZEN-NEXT-SESSION-OK'))
      assert.ok(!nextPrompt.includes('MEMORY.md">'), 'MEMORY.md must never be injected as <project_instructions>')
    } finally {
      if (prevMode === undefined) delete process.env.SUPER_AGENT_MODE
      else process.env.SUPER_AGENT_MODE = prevMode
      if (prevDelay === undefined) delete process.env.SUPER_AGENT_FAKE_DELAY
      else process.env.SUPER_AGENT_FAKE_DELAY = prevDelay
    }
  })
})
