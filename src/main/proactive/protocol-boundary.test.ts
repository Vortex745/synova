import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { convertToLlm, SessionManager } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { appendPauseCheckpoint, extractTurnUserPrompt, readActivePauseCheckpoint } from '../chat/checkpoint.ts'
import {
  extractUserMetaBlocks,
  formatAttachmentBlocks,
  formatEnvContextBlock,
  formatTextFileBlocks,
  isInternalUserMessage,
  PROACTIVE_MESSAGE_PROVIDER,
  PROACTIVE_SIGNAL_PREFIX,
  stripUserMetaBlocks,
  toHistoryMessages,
  unwrapUserMessageTexts,
  USER_ENVELOPE_MARKER,
} from '../chat/pi-shared.ts'

function userMsg(text: string): UserMessage {
  return { role: 'user', content: text, timestamp: Date.now() }
}

function assistantMsg(
  text: string,
  options: { provider?: string; stopReason?: AssistantMessage['stopReason'] } = {}
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'fake-api',
    provider: options.provider ?? 'fake',
    model: options.provider === PROACTIVE_MESSAGE_PROVIDER ? 'proactive' : 'scripted-1',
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

describe('proactive protocol boundaries', () => {
  test('pause checkpoint stays intact when writeback is skipped; proactive assistant message stays separate and keeps assistant role in convertToLlm', () => {
    const sm = SessionManager.inMemory()
    sm.appendMessage(userMsg('第一轮'))
    const preTurnId = sm.appendMessage(assistantMsg('第一轮答复'))
    sm.appendMessage(userMsg('第二轮被停'))
    const abortedId = sm.appendMessage(assistantMsg('半截回答', { stopReason: 'aborted' }))
    const checkpoint = appendPauseCheckpoint(sm, {
      preTurnEntryId: preTurnId,
      pausedLeafId: abortedId,
      stoppedDuring: 'stream',
      partialChars: 4,
    })

    // Skipping writeback while paused keeps the pause checkpoint active.
    assert.equal(readActivePauseCheckpoint(sm)?.entryId, checkpoint.entryId)

    // Once a proactive greeting is appended as an assistant message, it keeps role=assistant
    // and never merges with adjacent assistant messages.
    const sm2 = SessionManager.inMemory()
    sm2.appendMessage(userMsg('早安'))
    sm2.appendMessage(assistantMsg('早上好，有什么需要帮忙的？'))
    const greeting = assistantMsg('今天是元旦，祝你新年顺遂。', { provider: PROACTIVE_MESSAGE_PROVIDER })
    sm2.appendMessage(greeting)
    sm2.appendMessage(assistantMsg('顺便提醒一下明天的安排。'))

    const projected = sm2.buildSessionProjection().messages
    const history = toHistoryMessages(projected)
    assert.deepEqual(
      history.map((m) => [m.role, m.content]),
      [
        ['user', '早安'],
        ['assistant', '早上好，有什么需要帮忙的？'],
        ['assistant', '今天是元旦，祝你新年顺遂。'],
        ['assistant', '顺便提醒一下明天的安排。'],
      ]
    )

    const llmMessages = convertToLlm(projected)
    assert.equal(llmMessages[2]?.role, 'assistant')
    assert.notEqual(llmMessages[2]?.role, 'user')
  })

  test('env_context round-trips, omits field when absent, and strips cleanly in all orders and envelopes', () => {
    const plain = extractUserMetaBlocks('普通消息')
    assert.equal('envContext' in plain, false)

    const envWrapped = formatEnvContextBlock(
      {
        sentAt: '2027-01-01 23:30:00',
        timezone: 'Asia/Shanghai',
        holidaySummary: '元旦 & 假期 <1>',
      },
      ''
    )
    const mixed = [
      '<skill name="alpha" location="C:\\skills\\alpha\\SKILL.md">\nskill body\n</skill>',
      envWrapped,
      formatTextFileBlocks([{ id: 'tf-1', fileName: 'note.md', byteSize: 5, lineCount: 1, content: 'hello' }], ''),
      formatAttachmentBlocks([{ docId: 'doc-1', fileName: 'a.pdf', pageCount: 2, status: 'ok' }], ''),
      '帮我看看今天的安排',
    ].join('\n\n')

    const extracted = extractUserMetaBlocks(mixed)
    assert.equal(extracted.text, '帮我看看今天的安排')
    assert.deepEqual(extracted.skills, ['alpha'])
    assert.deepEqual(extracted.envContext, {
      sentAt: '2027-01-01 23:30:00',
      timezone: 'Asia/Shanghai',
      body: '当前时间：2027-01-01 23:30:00（Asia/Shanghai）\n节假日：元旦 & 假期 <1>',
    })
    assert.equal(stripUserMetaBlocks(mixed), '帮我看看今天的安排')
    assert.deepEqual(unwrapUserMessageTexts(mixed), ['帮我看看今天的安排'])
    assert.deepEqual(
      unwrapUserMessageTexts(
        `${USER_ENVELOPE_MARKER}\n${formatEnvContextBlock({ sentAt: '2027-01-01 23:30', timezone: 'Asia/Shanghai' }, '晚间消息')}`
      ),
      ['晚间消息']
    )

    const history = toHistoryMessages([
      { role: 'user', content: mixed },
      { role: 'assistant', content: '好的。' },
    ])
    assert.equal(history[0]?.content, '帮我看看今天的安排')
    assert.doesNotMatch(history[0]?.content ?? '', /env_context/)

    const sm = SessionManager.inMemory()
    const preId = sm.appendMessage(assistantMsg('上一轮'))
    const userId = sm.appendMessage(
      userMsg(formatEnvContextBlock({ sentAt: '2027-01-01 23:31', timezone: 'Asia/Shanghai' }, '回退草稿原话'))
    )
    assert.equal(extractTurnUserPrompt(sm, preId, userId), '回退草稿原话')
  })

  test('PROACTIVE_SIGNAL_PREFIX is treated as internal user message and excluded from history, memory, and drafts', () => {
    const signal = `${PROACTIVE_SIGNAL_PREFIX} {"event":"check"}`
    assert.equal(isInternalUserMessage(signal), true)
    assert.deepEqual(unwrapUserMessageTexts(signal), [])

    const history = toHistoryMessages([
      { role: 'user', content: signal },
      { role: 'assistant', content: '内部忽略' },
    ])
    assert.equal(history.filter((m) => m.role === 'user').length, 0)

    const sm = SessionManager.inMemory()
    const preId = sm.appendMessage(assistantMsg('上一轮'))
    const sigId = sm.appendMessage(userMsg(signal))
    assert.equal(extractTurnUserPrompt(sm, preId, sigId), undefined)
  })
})
