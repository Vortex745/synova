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

describe('chat ipc memoryDirty lazy rebuild and hooks', () => {
  it('忙碌期 memory_write 置脏不重建当前回合，空闲后下次发送懒重建并加载新 MEMORY.md', async () => {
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

      const chatIpc = registerChatIpc(() => fakeWindow as never, {
        onTurnSettled: () => {
          settled += 1
        },
        onMemoryChanged: () => {
          changed += 1
          chatIpc.notifyMemoryUpdated()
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

      const res1 = (await send(null, { text: '记忆写入 dirty-check: # 脏记忆验证\n忙碌期写入标记' })) as {
        messageId: string
      }
      await untilDone(res1.messageId)
      assert.equal(changed, 1)
      assert.equal(settled, 1)
      assert.equal(userMsgs, 1)
      assert.equal(createdRouters.length, 1, 'must not rebuild Router mid-turn while busy')

      // 不再调用 notifyMemoryUpdated，直接覆盖磁盘 MEMORY.md：验证忙碌期留下的 memoryDirty 仍有效
      writeFileSync(join(agentDir, 'MEMORY.md'), '## 校验标记\n- DIRTY-REBUILD-OK', 'utf8')
      const res2 = (await send(null, { text: '普通消息触发懒重建' })) as { messageId: string }
      await untilDone(res2.messageId)
      assert.equal(userMsgs, 2)
      assert.equal(createdRouters.length, 2, 'idle send must lazily rebuild dirty Router')
      assert.ok(createdRouters[1].getSystemPrompt().includes('DIRTY-REBUILD-OK'))

      const res3 = (await send(null, { text: '重建后再次发送' })) as { messageId: string }
      await untilDone(res3.messageId)
      assert.equal(createdRouters.length, 2, 'clean Router must not rebuild again')

      await newSession(null)
      assert.equal(boundaries, 1)
      assert.equal(createdRouters.length, 3)
    } finally {
      if (prevMode === undefined) delete process.env.SUPER_AGENT_MODE
      else process.env.SUPER_AGENT_MODE = prevMode
      if (prevDelay === undefined) delete process.env.SUPER_AGENT_FAKE_DELAY
      else process.env.SUPER_AGENT_FAKE_DELAY = prevDelay
    }
  })
})
