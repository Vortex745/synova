import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { ChatStreamEvent } from '../../shared/protocol.ts'
import { boundText, formatToolDisplay } from './pi-shared.ts'
import { createRouter } from './router.ts'

describe('formatToolDisplay', () => {
  test('formats built-in tools with Chinese display titles and clean details without raw JSON', () => {
    const knowledge = formatToolDisplay('search_knowledge', { query: '论文 主题 摘要 结论' })
    assert.equal(knowledge.displayTitle, '检索知识库')
    assert.equal(knowledge.detail, '论文 主题 摘要 结论')
    assert.equal(knowledge.summary, '检索知识库 · 论文 主题 摘要 结论')

    const compress = formatToolDisplay('compress', {
      content: [{ startId: 'm00004', endId: 'm00005', topic: '知识库内容探查', summary: 'long text' }],
    })
    assert.equal(compress.displayTitle, '压缩上下文')
    assert.equal(compress.detail, '知识库内容探查')
    assert.doesNotMatch(compress.summary, /\[|\{/)

    const compressMulti = formatToolDisplay('compress', {
      content: [
        { startId: 'm1', endId: 'm2', topic: '第一段' },
        { startId: 'm3', endId: 'm4', topic: '第二段' },
      ],
    })
    assert.equal(compressMulti.detail, '第一段 等 2 段')

    const mcp = formatToolDisplay('mcp__probe__echo', { text: 'hello' })
    assert.equal(mcp.displayTitle, 'probe · echo')
    assert.equal(mcp.detail, 'hello')
  })
})

describe('router tool_execution_end lifecycle', () => {
  test('reports status=success and displayTitle on successful search_knowledge execution', async () => {
    const events: ChatStreamEvent[] = []
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const router = await createRouter({
      mode: 'fake',
      onSearchKnowledge: async () => '[1] 《book2-comparing》· 结论\n测试片段',
      onStreamEvent: (e) => events.push(e),
      onChunk: (e) => {
        if (e.done) resolveDone()
      },
      onNotice: () => {},
    })

    await router.send('查资料：对比结论')
    await donePromise

    const end = events.findLast((e) => e.phase === 'end')
    assert.ok(end)
    assert.equal(end.toolName, 'search_knowledge')
    assert.equal(end.displayTitle, '检索知识库')
    assert.equal(end.status, 'success')
    assert.match(end.output ?? '', /测试片段/)
    router.dispose()
  })

  test('reports status=error when tool execution returns isError=true', async () => {
    const events: ChatStreamEvent[] = []
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const router = await createRouter({
      mode: 'fake',
      onSearchKnowledge: async () => {
        throw new Error('检索服务不可用')
      },
      onStreamEvent: (e) => events.push(e),
      onChunk: (e) => {
        if (e.done) resolveDone()
      },
      onNotice: () => {},
    })

    await router.send('帮我查资料')
    await donePromise

    const end = events.findLast((e) => e.phase === 'end')
    assert.ok(end)
    assert.equal(end.toolName, 'search_knowledge')
    assert.equal(end.status, 'error')
    router.dispose()
  })
})

test('tool text strips colors and counts the truncation marker within the character limit', () => {
  assert.equal(boundText('\x1b[31m文字\x1b[0m', 2), '文字')
  assert.equal(boundText('🙂'.repeat(10), 8), '🙂\n…（已截断）')
})
