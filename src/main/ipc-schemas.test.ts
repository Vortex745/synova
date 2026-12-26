import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  chatSendRequestSchema,
  chatSetThinkingTierRequestSchema,
  memoryReadTopicRequestSchema,
  memorySetPinnedRequestSchema,
  parseIpcRequest,
  ragImportFileRequestSchema,
  ragSearchTestRequestSchema,
} from './ipc-schemas.ts'

test('parseIpcRequest rejects malformed payloads with the channel name', () => {
  assert.throws(() => parseIpcRequest(chatSendRequestSchema, 'chat:send', {}), /invalid chat:send request/)
  assert.throws(() => parseIpcRequest(chatSendRequestSchema, 'chat:send', { text: '' }), /invalid chat:send request/)
  assert.throws(() => parseIpcRequest(chatSendRequestSchema, 'chat:send', null), /invalid chat:send request/)
  assert.deepEqual(parseIpcRequest(chatSendRequestSchema, 'chat:send', { text: '你好' }), { text: '你好' })
})

test('thinking tier accepts only the three product tiers', () => {
  assert.deepEqual(parseIpcRequest(chatSetThinkingTierRequestSchema, 'chat:set-thinking-level', { tier: 'max' }), {
    tier: 'max',
  })
  assert.throws(() => parseIpcRequest(chatSetThinkingTierRequestSchema, 'chat:set-thinking-level', { tier: 'medium' }))
})

test('memory pinned request rejects non-positive sizes and accepts x/y only', () => {
  assert.deepEqual(parseIpcRequest(memorySetPinnedRequestSchema, 'memory:set-pinned', { pinned: true, x: 1, y: 2 }), {
    pinned: true,
    x: 1,
    y: 2,
  })
  assert.throws(() =>
    parseIpcRequest(memorySetPinnedRequestSchema, 'memory:set-pinned', { pinned: true, x: 1, y: 2, w: 0, h: 10 })
  )
  assert.throws(() => parseIpcRequest(memorySetPinnedRequestSchema, 'memory:set-pinned', { pinned: 'yes' }))
})

test('search query is trimmed, blank queries are rejected, and workbench options are bounded', () => {
  assert.deepEqual(
    parseIpcRequest(ragSearchTestRequestSchema, 'rag:search-test', {
      query: '  问题  ',
      topK: 10,
      skipRerank: true,
      generateAnswer: false,
    }),
    {
      query: '问题',
      topK: 10,
      skipRerank: true,
      generateAnswer: false,
    }
  )
  assert.throws(() => parseIpcRequest(ragSearchTestRequestSchema, 'rag:search-test', { query: '   ' }))
  assert.throws(() => parseIpcRequest(ragSearchTestRequestSchema, 'rag:search-test', { query: '问题', topK: 0 }))
  assert.throws(() => parseIpcRequest(ragSearchTestRequestSchema, 'rag:search-test', { query: '问题', topK: 99 }))
})

test('rag import file request trims path and rejects blank values', () => {
  assert.deepEqual(parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', { filePath: '  /tmp/a.pdf  ' }), {
    filePath: '/tmp/a.pdf',
  })
  assert.throws(() => parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', { filePath: '   ' }))
  assert.throws(() => parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', {}))
})

test('memory read topic request trims name and rejects blank or non-string payloads', () => {
  assert.deepEqual(parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: '  project-a.md  ' }), {
    name: 'project-a.md',
  })
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: '   ' }))
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', {}))
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: 123 }))
})
