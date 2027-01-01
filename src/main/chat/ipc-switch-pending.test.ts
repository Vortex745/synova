import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import {
  CHAT_HISTORY_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_SWITCH_SESSION_CHANNEL,
  type ChatHistoryEvent,
} from '../../shared/protocol.ts'
import { getTask, listTasks } from '../tasks/store.ts'
import { runWorker } from '../tasks/worker.ts'

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-ipc-switch-pend-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const sentHistories: ChatHistoryEvent[] = []
const sentChunks: Array<{ messageId: string; done: boolean; delta: string }> = []

const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel === CHAT_HISTORY_CHANNEL) sentHistories.push(payload as ChatHistoryEvent)
      else if (channel === 'chat:chunk') sentChunks.push(payload as { messageId: string; done: boolean; delta: string })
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
  process.env.SUPER_AGENT_FAKE_DELAY = '90'
  const { registerChatIpc } = await import('./ipc.ts')
  chatIpc = registerChatIpc(() => fakeWindow as never, {}, { taskWorkerRunner: runWorker })
  chatIpc.flushToRenderer(fakeWindow as never)
})

afterAll(async () => {
  process.env.SUPER_AGENT_FAKE_DELAY = '0'
  if (chatIpc) {
    await chatIpc.sessionHub
      .getDesktopRouter()
      ?.stopRun()
      .catch(() => {})
    for (const row of listTasks(chatIpc.db)) {
      if (row.status === 'queued' || row.status === 'running') {
        await chatIpc.dispatcher.interrupt(row.id).catch(() => {})
      }
    }
  }
  chatIpc?.sessionHub.disposeAll()
  const { openDb } = await import('../db.ts')
  openDb().$client.close()
  rmSync(tempUserData, { recursive: true, force: true })
})

function until(predicate: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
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

describe('session switch confirmation for pending desktop follow-ups', () => {
  it('requires confirmation, keeps originals as draft on target switch-back, and never cancels dispatched workers', async () => {
    const { CHAT_CURRENT_SESSION_KEY, getSetting } = await import('../db.ts')
    const db = chatIpc!.db
    const send = handlers.get(CHAT_SEND_CHANNEL)!
    const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
    const switchSession = handlers.get(CHAT_SWITCH_SESSION_CHANNEL)!

    const m0 = (await send(null, { text: '建立持久会话 S1' })) as { messageId: string }
    await until(() => sentChunks.some((c) => c.messageId === m0.messageId && c.done), 'S1 initial turn done')
    const s1 = getSetting(db, CHAT_CURRENT_SESSION_KEY)!

    const createdS2 = chatIpc!.createPersistentSession('目标会话 S2')
    const s2 = createdS2.id

    const a = (await send(null, { text: '第一条慢回复 A' })) as { messageId: string }
    await until(() => sentChunks.some((c) => c.messageId === a.messageId && c.delta.length > 0), 'A streaming')
    const b = (await send(null, { text: '排队追问 B 原文' })) as { messageId: string }
    const c = (await send(null, { text: '排队追问 C 原文' })) as { messageId: string }
    assert.ok(b.messageId && c.messageId && b.messageId !== c.messageId)

    const worker = chatIpc!.dispatcher.handleDispatch({
      title: '后台不被切换取消',
      prompt: '写一个 keep-worker.js',
      sessionId: s1,
      source: 'desktop',
    })
    await until(() => getTask(db, worker.taskId)?.status === 'running', 'worker running before switch')

    const routerBefore = chatIpc!.sessionHub.getDesktopRouter()!
    assert.equal(routerBefore.getPendingInputs({ source: 'desktop' }).length, 2, 'B and C buffered in Router')

    const unconfirmed = (await switchSession(null, { id: s2 })) as {
      switched: boolean
      pendingCount?: number
    }
    assert.equal(unconfirmed.switched, false)
    assert.equal(unconfirmed.pendingCount, 2)
    assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s1)
    assert.equal(routerBefore.getPendingInputs({ source: 'desktop' }).length, 2)
    assert.notEqual(getTask(db, worker.taskId)?.status, 'aborted')

    sentHistories.length = 0
    const confirmed = (await switchSession(null, { id: s2, confirmCancelPending: true })) as { switched: boolean }
    assert.equal(confirmed.switched, true)
    assert.equal(getSetting(db, CHAT_CURRENT_SESSION_KEY), s2)
    assert.equal(getTask(db, worker.taskId)?.status, 'running', 'switch never cancels dispatched background worker')

    sentHistories.length = 0
    await switchSession(null, { id: s1 })
    const backNonReset = sentHistories.find((h) => h.sessionId === s1 && h.reset !== true)
    assert.ok(backNonReset, 'history pushed when switching back to S1')
    assert.ok(backNonReset.draft?.includes('排队追问 B 原文'), `draft contains B original text: ${backNonReset.draft}`)
    assert.ok(backNonReset.draft?.includes('排队追问 C 原文'), `draft contains C original text: ${backNonReset.draft}`)
    const draftText = backNonReset.draft ?? ''
    assert.ok(draftText.indexOf('排队追问 B 原文') < draftText.indexOf('排队追问 C 原文'), 'draft keeps original order')
    assert.ok(!draftText.includes('第一条慢回复 A'), 'in-flight A was not cancelled into draft')

    sentHistories.length = 0
    await chatIpc!.switchToSession(s2)
    sentHistories.length = 0
    await switchSession(null, { id: s1 })
    const secondBack = sentHistories.find((h) => h.sessionId === s1 && h.reset !== true)
    assert.equal(secondBack?.draft, undefined, 'memory draft is delivered only once')

    await send(null, { text: '再发一条慢的' })
    await send(null, { text: '新会话前的追问' })
    await until(
      () => (chatIpc!.sessionHub.getDesktopRouter()?.getPendingInputs({ source: 'desktop' }).length ?? 0) === 1,
      'one follow-up buffered before newSession'
    )
    const newUnconfirmed = (await newSession(null, {})) as { switched?: boolean; pendingCount?: number }
    assert.equal(newUnconfirmed.switched, false)
    assert.equal(newUnconfirmed.pendingCount, 1)

    await chatIpc!.dispatcher.interruptSessionTasks(s1)
  }, 60_000)
})
