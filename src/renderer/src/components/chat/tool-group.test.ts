import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { buildToolGroupLabels } from './tool-group.tsx'
import type { ToolLine } from '@/stores/chat-store'

describe('buildToolGroupLabels', () => {
  test('formats running single and multi-tool progress labels', () => {
    const singleRunning: ToolLine[] = [
      { key: 'k1', phase: 'start', toolName: 'search_knowledge', displayTitle: '检索知识库' },
    ]
    assert.equal(buildToolGroupLabels(singleRunning).running, true)
    assert.equal(buildToolGroupLabels(singleRunning).activeLabel, '正在检索知识库')

    const multiRunning: ToolLine[] = [
      { key: 'k1', phase: 'end', toolName: 'search_transcripts', displayTitle: '检索历史对话', status: 'success' },
      { key: 'k2', phase: 'start', toolName: 'search_knowledge', displayTitle: '检索知识库' },
      { key: 'k3', phase: 'start', toolName: 'compress', displayTitle: '压缩上下文' },
    ]
    const res = buildToolGroupLabels(multiRunning)
    assert.equal(res.running, true)
    assert.equal(res.activeLabel, '正在调用工具 (1/3)')
  })

  test('formats completed single, multi-tool, and partial-failure summaries', () => {
    const singleDone: ToolLine[] = [
      { key: 'k1', phase: 'end', toolName: 'search_knowledge', displayTitle: '检索知识库', status: 'success' },
    ]
    assert.equal(buildToolGroupLabels(singleDone).summary, '已调用 检索知识库')

    const singleFail: ToolLine[] = [
      { key: 'k1', phase: 'end', toolName: 'compress', displayTitle: '压缩上下文', status: 'error' },
    ]
    assert.equal(buildToolGroupLabels(singleFail).summary, '压缩上下文失败')
    assert.equal(buildToolGroupLabels(singleFail).failedCount, 1)

    const multiDone: ToolLine[] = [
      { key: 'k1', phase: 'end', toolName: 'search_transcripts', displayTitle: '检索历史对话', status: 'success' },
      { key: 'k2', phase: 'end', toolName: 'search_knowledge', displayTitle: '检索知识库', status: 'success' },
      { key: 'k3', phase: 'end', toolName: 'compress', displayTitle: '压缩上下文', status: 'error' },
    ]
    const res = buildToolGroupLabels(multiDone)
    assert.equal(res.running, false)
    assert.equal(res.failedCount, 1)
    assert.match(res.summary, /已调用 3\s+个工具/)
    assert.match(res.summary, /1\s+项失败/)
  })
})
