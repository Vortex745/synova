import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  AUTOMATION_INTERVAL_MIN_MINUTES,
  AUTOMATION_MAX_PUSH_TARGETS,
  AUTOMATION_NAME_MAX_LENGTH,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_TEXT_FILE_MAX_BYTES,
  MODEL_CONTEXT_WINDOW_MAX,
  MODEL_CONTEXT_WINDOW_MIN,
} from '../shared/protocol.ts'
import {
  automationArchiveRunRequestSchema,
  automationIdRequestSchema,
  automationPushTargetSchema,
  automationRunIdRequestSchema,
  automationSaveRequestSchema,
  automationScheduleSchema,
  automationToggleRequestSchema,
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

test('automation schemas validate schedule kinds, cron expressions, cwd normalization, and deduplication', () => {
  assert.deepEqual(
    parseIpcRequest(automationScheduleSchema, 'automations:save', {
      kind: 'interval',
      everyMinutes: AUTOMATION_INTERVAL_MIN_MINUTES,
    }),
    { kind: 'interval', everyMinutes: AUTOMATION_INTERVAL_MIN_MINUTES }
  )
  assert.throws(() =>
    parseIpcRequest(automationScheduleSchema, 'automations:save', {
      kind: 'interval',
      everyMinutes: AUTOMATION_INTERVAL_MIN_MINUTES - 1,
    })
  )

  assert.deepEqual(
    parseIpcRequest(automationScheduleSchema, 'automations:save', {
      kind: 'weekly',
      weekdays: [5, 1, 5],
      hour: 9,
      minute: 30,
    }),
    { kind: 'weekly', weekdays: [1, 5], hour: 9, minute: 30 }
  )

  assert.deepEqual(
    parseIpcRequest(automationScheduleSchema, 'automations:save', {
      kind: 'cron',
      expression: '  */15 9-17 * * 1-5  ',
    }),
    { kind: 'cron', expression: '*/15 9-17 * * 1-5' }
  )
  assert.throws(() =>
    parseIpcRequest(automationScheduleSchema, 'automations:save', {
      kind: 'cron',
      expression: '*/0 * * * *',
    })
  )

  assert.deepEqual(
    parseIpcRequest(automationPushTargetSchema, 'automations:save', {
      channel: 'qq',
      chatId: '  group-1  ',
      chatKind: 'group',
      label: '  核心群  ',
    }),
    { channel: 'qq', chatId: 'group-1', chatKind: 'group', label: '核心群' }
  )

  const saved = parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
    id: '  auto-1  ',
    name: '  日报汇总  ',
    prompt: '  整理今日进度  ',
    skillIds: ['  skill-a  ', 'skill-b', 'skill-a'],
    sessionIds: ['  sess-1  ', 'sess-2', 'sess-1'],
    newSessionTitles: ['  新跟踪会话  '],
    schedule: { kind: 'daily', hour: 18, minute: 0 },
    pushTargets: [
      { channel: 'wechat', chatId: 'u1', label: 'Alice' },
      { channel: 'wechat', chatId: 'u1', label: 'Alice Duplicate' },
      { channel: 'qq', chatId: 'u1', label: 'Alice QQ' },
    ],
    enabled: true,
  })
  assert.deepEqual(saved, {
    id: 'auto-1',
    name: '日报汇总',
    prompt: '整理今日进度',
    skillIds: ['skill-a', 'skill-b'],
    sessionIds: ['sess-1', 'sess-2'],
    newSessionTitles: ['新跟踪会话'],
    schedule: { kind: 'daily', hour: 18, minute: 0 },
    pushTargets: [
      { channel: 'wechat', chatId: 'u1', label: 'Alice' },
      { channel: 'qq', chatId: 'u1', label: 'Alice QQ' },
    ],
    enabled: true,
  })

  const withNewOnly = parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
    name: '检查任务',
    prompt: '跑测试',
    newSessionTitles: [''],
    schedule: { kind: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 },
  })
  assert.deepEqual(withNewOnly.newSessionTitles, [''])

  assert.throws(() =>
    parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
      name: 'x'.repeat(AUTOMATION_NAME_MAX_LENGTH + 1),
      prompt: 'test',
      sessionIds: ['s1'],
      schedule: { kind: 'daily', hour: 9, minute: 0 },
    })
  )
  assert.throws(() =>
    parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
      name: 'test',
      prompt: 'test',
      sessionIds: [],
      schedule: { kind: 'daily', hour: 9, minute: 0 },
    })
  )
  assert.throws(() =>
    parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
      name: 'test',
      prompt: 'test',
      sessionIds: Array.from({ length: 15 }, (_, i) => `s-${i}`),
      newSessionTitles: Array.from({ length: 6 }, () => ''),
      schedule: { kind: 'daily', hour: 9, minute: 0 },
    })
  )
  assert.throws(() =>
    parseIpcRequest(automationSaveRequestSchema, 'automations:save', {
      name: 'test',
      prompt: 'test',
      sessionIds: ['s1'],
      pushTargets: Array.from({ length: AUTOMATION_MAX_PUSH_TARGETS + 1 }, (_, i) => ({
        channel: 'wechat',
        chatId: `chat-${i}`,
        label: `Chat ${i}`,
      })),
      schedule: { kind: 'daily', hour: 9, minute: 0 },
    })
  )

  assert.deepEqual(parseIpcRequest(automationIdRequestSchema, 'automations:delete', { id: '  auto-1  ' }), {
    id: 'auto-1',
  })
  assert.throws(() => parseIpcRequest(automationIdRequestSchema, 'automations:delete', { id: '   ' }))

  assert.deepEqual(
    parseIpcRequest(automationToggleRequestSchema, 'automations:toggle', { id: '  auto-1  ', enabled: false }),
    { id: 'auto-1', enabled: false }
  )
  assert.throws(() => parseIpcRequest(automationToggleRequestSchema, 'automations:toggle', { id: 'a', enabled: 1 }))

  assert.deepEqual(parseIpcRequest(automationRunIdRequestSchema, 'automations:mark-run-read', { runId: '  run-1  ' }), {
    runId: 'run-1',
  })
  assert.deepEqual(
    parseIpcRequest(automationArchiveRunRequestSchema, 'automations:archive-run', {
      runId: '  run-1  ',
      archived: true,
    }),
    { runId: 'run-1', archived: true }
  )
  assert.throws(() =>
    parseIpcRequest(automationArchiveRunRequestSchema, 'automations:archive-run', {
      runId: 'run-1',
      archived: 'true',
    })
  )
})
