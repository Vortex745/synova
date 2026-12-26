import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import {
  appendPauseCheckpoint,
  extractTurnUserPrompt,
  readActivePauseCheckpoint,
  rollbackToEntry,
  sanitizeResumableTail,
} from './checkpoint.ts'

function userMsg(text: string): UserMessage {
  return { role: 'user', content: text, timestamp: Date.now() }
}

function assistantMsg(options: {
  text?: string
  thinking?: string
  toolCalls?: Array<{ id: string; name: string }>
  stopReason?: AssistantMessage['stopReason']
}): AssistantMessage {
  const content: AssistantMessage['content'] = []
  if (options.thinking) content.push({ type: 'thinking', thinking: options.thinking })
  if (options.text) content.push({ type: 'text', text: options.text })
  for (const tc of options.toolCalls ?? []) {
    content.push({ type: 'toolCall', id: tc.id, name: tc.name, arguments: {} })
  }
  return {
    role: 'assistant',
    content,
    api: 'fake-api',
    provider: 'fake',
    model: 'scripted-1',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.stopReason ?? 'stop',
    timestamp: Date.now(),
  }
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: Date.now(),
  }
}

test('pause checkpoint survives reload, ignores metadata entries, and clears on next message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkpoint-lifecycle-'))
  try {
    const sm = SessionManager.create(dir, dir)
    sm.appendMessage(userMsg('第一轮'))
    const preTurnId = sm.appendMessage(assistantMsg({ text: '第一轮答复' }))
    sm.appendMessage(userMsg('第二轮被停'))
    const abortedId = sm.appendMessage(assistantMsg({ text: '半截回答', stopReason: 'aborted' }))

    const saved = appendPauseCheckpoint(sm, {
      preTurnEntryId: preTurnId,
      pausedLeafId: abortedId,
      stoppedDuring: 'stream',
      partialChars: 4,
    })

    // 切换思考档位不清除暂停存档
    sm.appendThinkingLevelChange('high')
    const active = readActivePauseCheckpoint(sm)
    assert.equal(active?.entryId, saved.entryId)
    assert.equal(active?.preTurnEntryId, preTurnId)
    assert.equal(active?.partialChars, 4)

    // 模拟重启：SessionManager.open 后存档仍有效，且 custom 条目不污染上下文
    const file = sm.getSessionFile()!
    const reopened = SessionManager.open(file, dir, dir)
    const afterReload = readActivePauseCheckpoint(reopened)
    assert.equal(afterReload?.entryId, saved.entryId)
    assert.equal(reopened.buildSessionProjection().messages.length, 4)
    assert.equal(extractTurnUserPrompt(reopened, preTurnId, afterReload?.pausedLeafId), '第二轮被停')

    // 后续新消息自动消费掉激活态暂停点
    reopened.appendMessage(userMsg('继续聊别的'))
    assert.equal(readActivePauseCheckpoint(reopened), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rollbackToEntry persists branch across SessionManager.open (both mid-session and root)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkpoint-rollback-'))
  try {
    const sm = SessionManager.create(dir, dir)
    sm.appendMessage(userMsg('首轮问题'))
    const preTurnId = sm.appendMessage(assistantMsg({ text: '首轮回答' }))
    sm.appendMessage(userMsg('要撤回的问题'))
    const abortedId = sm.appendMessage(assistantMsg({ text: '要撤回的半截回答', stopReason: 'aborted' }))
    appendPauseCheckpoint(sm, {
      preTurnEntryId: preTurnId,
      pausedLeafId: abortedId,
      stoppedDuring: 'stream',
      partialChars: 8,
    })

    rollbackToEntry(sm, preTurnId)
    assert.equal(readActivePauseCheckpoint(sm), null)
    assert.equal(sm.buildSessionProjection().messages.length, 2)

    // 重启打开同一文件：必须仍然停在回退后的 2 条消息，不能复活被回退分支
    const reopened = SessionManager.open(sm.getSessionFile()!, dir, dir)
    assert.equal(readActivePauseCheckpoint(reopened), null)
    const messages = reopened.buildSessionProjection().messages
    assert.equal(messages.length, 2)
    assert.equal(messages[0]?.role, 'user')
    assert.equal(messages[1]?.role, 'assistant')

    // 回退到根（targetEntryId = null）：重启后上下文为空
    rollbackToEntry(reopened, null)
    const reopenedEmpty = SessionManager.open(reopened.getSessionFile()!, dir, dir)
    assert.equal(reopenedEmpty.buildSessionProjection().messages.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeResumableTail handles all four tail shapes cleanly', () => {
  // 1. 带半截正文的 aborted assistant → 保留正文，continue_prompt
  {
    const sm = SessionManager.inMemory()
    sm.appendMessage(userMsg('写一段话'))
    sm.appendMessage(assistantMsg({ text: '已经写出了一半', stopReason: 'aborted' }))
    const plan = sanitizeResumableTail(sm)
    assert.equal(plan.action, 'continue_prompt')
    assert.equal(plan.hasPartialText, true)
    assert.deepEqual(plan.omittedEntryIds, [])
  }

  // 2. 无正文（仅思考或空）的 aborted assistant → 省略空消息，退回 resend_last_user
  {
    const sm = SessionManager.inMemory()
    const uId = sm.appendMessage(userMsg('思考中叫停'))
    const aId = sm.appendMessage(assistantMsg({ thinking: '还没说完思路', stopReason: 'aborted' }))
    const plan = sanitizeResumableTail(sm)
    assert.equal(plan.action, 'resend_last_user')
    if (plan.action === 'resend_last_user') {
      assert.equal(plan.lastUserEntryId, uId)
      assert.equal(plan.lastUserParentId, null)
      assert.equal(plan.lastUserText, '思考中叫停')
      assert.deepEqual(plan.omittedEntryIds, [aId])
    }
    assert.equal(sm.buildSessionProjection().messages.length, 1)
  }

  // 3. 崩溃遗留未配对 toolCall（两个工具调用只落盘了一个结果）→ 整组省略，退回 resend_last_user
  {
    const sm = SessionManager.inMemory()
    sm.appendMessage(userMsg('跑两个工具'))
    const aId = sm.appendMessage(
      assistantMsg({
        toolCalls: [
          { id: 'tc-1', name: 'read' },
          { id: 'tc-2', name: 'write' },
        ],
        stopReason: 'toolUse',
      })
    )
    const trId = sm.appendMessage(toolResultMsg('tc-1', 'read', 'ok'))
    const plan = sanitizeResumableTail(sm)
    assert.equal(plan.action, 'resend_last_user')
    assert.deepEqual(plan.omittedEntryIds.sort(), [aId, trId].sort())
    assert.equal(sm.buildSessionProjection().messages.length, 1)
  }

  // 4. 完整配对的中止 toolResult → 保持不变，走 continue_prompt
  {
    const sm = SessionManager.inMemory()
    sm.appendMessage(userMsg('执行长命令'))
    sm.appendMessage(assistantMsg({ toolCalls: [{ id: 'tc-1', name: 'bash' }], stopReason: 'toolUse' }))
    sm.appendMessage(toolResultMsg('tc-1', 'bash', 'Operation aborted', true))
    const plan = sanitizeResumableTail(sm)
    assert.equal(plan.action, 'continue_prompt')
    assert.equal(plan.hasPartialText, false)
    assert.deepEqual(plan.omittedEntryIds, [])
  }
})
