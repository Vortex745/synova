import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { ChatChunkEvent } from '../../shared/protocol.ts'
import { stripSkillBlocks, toHistoryMessages, unwrapUserMessageTexts } from './pi-shared.ts'
import { createRouter } from './router.ts'

function skillBlock(name: string, location: string, body: string): string {
  return `<skill name="${name}" location="${location}">\nReferences are relative to /skills/${name}.\n\n${body}\n</skill>`
}

describe('stripSkillBlocks and chat unwrapping', () => {
  it('strips single and multiple leading Pi <skill> blocks and keeps user prose untouched', () => {
    const single = `${skillBlock('alpha', '/skills/alpha/SKILL.md', '正文 A')}\n\n帮我用 /alpha 总结`
    assert.equal(stripSkillBlocks(single), '帮我用 /alpha 总结')

    const multi = [
      skillBlock('alpha', 'C:\\skills\\alpha\\SKILL.md', '正文 A\n多行内容'),
      skillBlock('beta', '/中文 路径/beta/SKILL.md', '正文 B'),
      '帮我用 /alpha /beta 对比一下',
    ].join('\n\n')
    assert.equal(stripSkillBlocks(multi), '帮我用 /alpha /beta 对比一下')

    // CRLF 换行兼容
    const crlf = single.replace(/\n/g, '\r\n')
    assert.equal(stripSkillBlocks(crlf), '帮我用 /alpha 总结')
  })

  it('does not strip normal text or malformed/non-leading <skill> tags', () => {
    const plain = '普通问题，提到 <skill> 标签但不是展开格式'
    assert.equal(stripSkillBlocks(plain), plain)

    const missingLocation = '<skill name="alpha">\nbody\n</skill>\n\n原文'
    assert.equal(stripSkillBlocks(missingLocation), missingLocation)

    const midMessage = `前置文本\n\n${skillBlock('alpha', '/skills/alpha/SKILL.md', 'body')}\n\n后续`
    assert.equal(stripSkillBlocks(midMessage), midMessage)
  })

  it('restores clean user text in toHistoryMessages and unwrapUserMessageTexts', () => {
    const expanded = `${skillBlock('alpha', '/skills/alpha/SKILL.md', 'SECRET-SKILL-BODY')}\n\n帮我用 /alpha 写周报`
    const history = toHistoryMessages([
      { role: 'user', content: expanded },
      { role: 'assistant', content: '好的' },
    ])
    assert.deepEqual(history, [
      { id: 'history-0', role: 'user', content: '帮我用 /alpha 写周报', skills: ['alpha'] },
      { id: 'history-1', role: 'assistant', content: '好的' },
    ])

    assert.deepEqual(unwrapUserMessageTexts(expanded), ['帮我用 /alpha 写周报'])

    // 合并信封中的用户消息也会剥离 <skill> 块
    const envelope = `[USER]\n${expanded}\n[USER]\n普通追问`
    assert.deepEqual(unwrapUserMessageTexts(envelope), ['帮我用 /alpha 写周报', '普通追问'])
  })

  it('prevents fake-mode scriptedTurn from falsely triggering tools on keywords inside skill body while echoing expanded context', async () => {
    const chunks: ChatChunkEvent[] = []
    let dispatched = false
    const router = await createRouter({
      mode: 'fake',
      onDispatchTask: () => {
        dispatched = true
        return { taskId: 'unexpected' }
      },
      onChunk: (event) => chunks.push(event),
      onNotice: () => {},
    })
    try {
      const expanded = `${skillBlock(
        'guide',
        '/skills/guide/SKILL.md',
        '不要因为这里出现 创建、停、忙、状态、查资料 这些词就触发工具。'
      )}\n\n你好 /guide`
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out')), 5000)
        const check = setInterval(() => {
          if (chunks.some((c) => c.done)) {
            clearTimeout(timer)
            clearInterval(check)
            resolve()
          }
        }, 10)
        void router.send(expanded)
      })
      const reply = chunks.map((c) => c.delta).join('')
      assert.equal(dispatched, false)
      assert.ok(reply.includes('<skill name="guide"'), 'fake echo must keep expanded <skill> block for assertions')
      assert.ok(reply.includes('你好 /guide'))
      assert.deepEqual(
        router
          .getHistory()
          .filter((m) => m.role === 'user')
          .map((m) => m.content),
        ['你好 /guide']
      )
    } finally {
      router.dispose()
    }
  })
})
