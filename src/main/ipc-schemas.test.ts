import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_BYTES,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
} from '../shared/protocol.ts'
import {
  chatPickAttachmentRequestSchema,
  chatReadTextFileRequestSchema,
  chatSendRequestSchema,
  chatSetThinkingTierRequestSchema,
  chatStageImageRequestSchema,
  chatUnstageImageRequestSchema,
  memoryReadTopicRequestSchema,
  memorySetPinnedRequestSchema,
  modelCheckRequestSchema,
  modelDetectRequestSchema,
  modelSlotInputSchema,
  parseIpcRequest,
  ragDiscardTempRequestSchema,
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

test('rag import file and discard temp requests trim and reject blank values', () => {
  assert.deepEqual(parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', { filePath: '  /tmp/a.pdf  ' }), {
    filePath: '/tmp/a.pdf',
  })
  assert.throws(() => parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', { filePath: '   ' }))
  assert.throws(() => parseIpcRequest(ragImportFileRequestSchema, 'rag:import-file', {}))

  assert.deepEqual(
    parseIpcRequest(ragDiscardTempRequestSchema, 'rag:discard-temp', { jobId: '  job-1  ', docId: '  doc-1  ' }),
    { jobId: 'job-1', docId: 'doc-1' }
  )
  assert.throws(() => parseIpcRequest(ragDiscardTempRequestSchema, 'rag:discard-temp', { jobId: '   ' }))
})

test('memory read topic request trims name and rejects blank or non-string payloads', () => {
  assert.deepEqual(parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: '  project-a.md  ' }), {
    name: 'project-a.md',
  })
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: '   ' }))
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', {}))
  assert.throws(() => parseIpcRequest(memoryReadTopicRequestSchema, 'memory:read-topic', { name: 123 }))
})

test('chat:send allows empty text when imageIds or textFiles are provided, and rejects empty payload otherwise', () => {
  assert.throws(() => parseIpcRequest(chatSendRequestSchema, 'chat:send', { text: '' }), /invalid chat:send request/)
  assert.throws(
    () => parseIpcRequest(chatSendRequestSchema, 'chat:send', { text: '', imageIds: [], textFiles: [] }),
    /invalid chat:send request/
  )

  const withPdf = parseIpcRequest(chatSendRequestSchema, 'chat:send', {
    text: '',
    attachments: [{ docId: 'doc-1', fileName: 'temp.pdf', pageCount: 3 }],
  })
  assert.deepEqual(withPdf, {
    text: '',
    attachments: [{ docId: 'doc-1', fileName: 'temp.pdf', pageCount: 3 }],
  })

  const withImage = parseIpcRequest(chatSendRequestSchema, 'chat:send', {
    text: '',
    imageIds: ['  img-1  '],
  })
  assert.deepEqual(withImage, { text: '', imageIds: ['img-1'] })

  const textFile = {
    id: 'tf-1',
    fileName: 'notes.md',
    byteSize: 12,
    lineCount: 2,
    content: 'hello\nworld',
  }
  const withTextFile = parseIpcRequest(chatSendRequestSchema, 'chat:send', {
    text: '',
    textFiles: [textFile],
  })
  assert.deepEqual(withTextFile, { text: '', textFiles: [textFile] })

  assert.throws(() =>
    parseIpcRequest(chatSendRequestSchema, 'chat:send', {
      text: '',
      textFiles: [{ ...textFile, byteSize: CHAT_TEXT_FILE_MAX_BYTES + 1 }],
    })
  )
})

test('chat:stage-image validates path and bytes discriminated union variants', () => {
  assert.deepEqual(
    parseIpcRequest(chatStageImageRequestSchema, 'chat:stage-image', {
      kind: 'path',
      filePath: '  /tmp/cat.png  ',
      sessionId: '  s1  ',
    }),
    { kind: 'path', filePath: '/tmp/cat.png', sessionId: 's1' }
  )
  assert.throws(() =>
    parseIpcRequest(chatStageImageRequestSchema, 'chat:stage-image', { kind: 'path', filePath: '  ' })
  )

  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const parsedBytes = parseIpcRequest(chatStageImageRequestSchema, 'chat:stage-image', {
    kind: 'bytes',
    bytes,
    mimeType: 'image/png',
    fileName: 'clip.png',
    sessionId: 's1',
  })
  assert.equal(parsedBytes.kind, 'bytes')
  assert.equal(parsedBytes.bytes, bytes)

  assert.throws(() =>
    parseIpcRequest(chatStageImageRequestSchema, 'chat:stage-image', {
      kind: 'bytes',
      bytes: new Uint8Array(0),
    })
  )
  assert.throws(() =>
    parseIpcRequest(chatStageImageRequestSchema, 'chat:stage-image', {
      kind: 'bytes',
      bytes: new Uint8Array(CHAT_IMAGE_MAX_BYTES + 1),
    })
  )
})

test('chat:read-text-file, chat:unstage-image, and chat:pick-attachment validate boundaries', () => {
  assert.deepEqual(
    parseIpcRequest(chatReadTextFileRequestSchema, 'chat:read-text-file', { filePath: '  src/app.ts  ' }),
    { filePath: 'src/app.ts' }
  )
  assert.throws(() => parseIpcRequest(chatReadTextFileRequestSchema, 'chat:read-text-file', { filePath: '   ' }))

  assert.deepEqual(
    parseIpcRequest(chatUnstageImageRequestSchema, 'chat:unstage-image', { id: '  img-1  ', sessionId: '  s1  ' }),
    { id: 'img-1', sessionId: 's1' }
  )
  assert.deepEqual(parseIpcRequest(chatUnstageImageRequestSchema, 'chat:unstage-image', {}), {})

  assert.equal(parseIpcRequest(chatPickAttachmentRequestSchema, 'chat:pick-attachment', undefined), undefined)
  assert.deepEqual(parseIpcRequest(chatPickAttachmentRequestSchema, 'chat:pick-attachment', { sessionId: '  s1  ' }), {
    sessionId: 's1',
  })
})

test('models IPC schemas validate URLs, strip trailing slashes, enforce contextWindow bounds, and reject blank models', () => {
  const validSave = parseIpcRequest(modelSlotInputSchema, 'models:save', {
    slot: 'chat',
    protocol: 'openai-compatible',
    baseUrl: '  https://api.example.com/v1///  ',
    apiKey: '  ',
    model: '  gpt-4o  ',
    supportsVision: true,
    contextWindow: 128000,
  })
  assert.deepEqual(validSave, {
    slot: 'chat',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
    model: 'gpt-4o',
    supportsVision: true,
    contextWindow: 128000,
  })

  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'ftp://api.example.com/v1',
      apiKey: '',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 8192,
    })
  )
  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'not-a-url',
      apiKey: '',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 8192,
    })
  )

  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-1',
      model: '   ',
      supportsVision: false,
      contextWindow: 8192,
    })
  )

  assert.equal(MODEL_CONTEXT_WINDOW_MAX, 1_048_576)

  assert.equal(
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-1',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 1_000_000,
    }).contextWindow,
    1_000_000
  )

  assert.equal(
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-1',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 1_048_576,
    }).contextWindow,
    1_048_576
  )

  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-1',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: MODEL_CONTEXT_WINDOW_MIN - 1,
    })
  )
  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'chat',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-1',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 1_048_577,
    })
  )

  assert.equal(
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'worker',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 128000,
      followPrimary: true,
    }).followPrimary,
    true
  )
  assert.equal(
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'worker',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 128000,
      followPrimary: false,
    }).followPrimary,
    false
  )
  assert.throws(() =>
    parseIpcRequest(modelSlotInputSchema, 'models:save', {
      slot: 'worker',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      model: 'gpt-4o',
      supportsVision: false,
      contextWindow: 128000,
      followPrimary: 'yes',
    })
  )

  assert.deepEqual(
    parseIpcRequest(modelDetectRequestSchema, 'models:detect', {
      protocol: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1/',
      apiKey: '  sk-test  ',
    }),
    {
      protocol: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'sk-test',
    }
  )
  assert.throws(() =>
    parseIpcRequest(modelDetectRequestSchema, 'models:detect', {
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-test',
    })
  )

  assert.deepEqual(parseIpcRequest(modelCheckRequestSchema, 'models:check', { slot: 'ocr' }), { slot: 'ocr' })
  assert.throws(() => parseIpcRequest(modelCheckRequestSchema, 'models:check', { slot: 'unknown' }))
})
