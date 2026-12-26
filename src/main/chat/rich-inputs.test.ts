import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImageContent } from '@earendil-works/pi-ai'
import { afterAll, describe, it, vi } from 'vitest'
import {
  CHAT_LIST_SESSIONS_CHANNEL,
  CHAT_NEW_SESSION_CHANNEL,
  CHAT_PICK_ATTACHMENT_CHANNEL,
  CHAT_READ_TEXT_FILE_CHANNEL,
  CHAT_SEND_CHANNEL,
  CHAT_STAGE_IMAGE_CHANNEL,
  CHAT_STATUS_CHANNEL,
  CHAT_UNSTAGE_IMAGE_CHANNEL,
  type ChatChunkEvent,
  type ChatListSessionsResponse,
  type ChatPickAttachmentResponse,
  type ChatStatusResponse,
  type ChatTextFileAttachment,
  type StagedImagePreview,
} from '../../shared/protocol.ts'
import {
  extractUserMetaBlocks,
  formatAttachmentBlocks,
  formatTextFileBlocks,
  imagesOf,
  stripUserMetaBlocks,
  toHistoryMessages,
  unescapeXmlContent,
  unwrapUserMessageTexts,
  USER_ENVELOPE_MARKER,
} from './pi-shared.ts'
import { createRouter, type Router, type RouterOptions } from './router.ts'

// 1x1 透明 PNG 最小合法字节（满足 magic header 校验）
const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

const SAMPLE_IMAGE: ImageContent = {
  type: 'image',
  data: SAMPLE_PNG_BYTES.toString('base64'),
  mimeType: 'image/png',
}

// 1x1 透明 GIF 最小合法字节（满足 magic header 与 pi 图像解码校验）
const SAMPLE_GIF_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

const SAMPLE_IMAGE_2: ImageContent = {
  type: 'image',
  data: SAMPLE_GIF_BYTES.toString('base64'),
  mimeType: 'image/gif',
}

const tempUserData = mkdtempSync(join(tmpdir(), 'chat-rich-inputs-ipc-'))
const handlers = new Map<string, (event: unknown, request?: unknown) => unknown>()
const ipcChunks: ChatChunkEvent[] = []
const createdIpcRouters: Router[] = []
let mockDialogPaths: string[] = []
let lastDialogFilters: Array<{ name: string; extensions: string[] }> = []

const fakeWindow = {
  isDestroyed: () => false,
  webContents: {
    send: (channel: string, payload: unknown) => {
      if (channel === 'chat:chunk') ipcChunks.push(payload as ChatChunkEvent)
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
  dialog: {
    showOpenDialog: async (
      _winOrOpts: unknown,
      maybeOpts?: { filters?: Array<{ name: string; extensions: string[] }> }
    ) => {
      const opts = (maybeOpts ?? _winOrOpts) as { filters?: Array<{ name: string; extensions: string[] }> }
      lastDialogFilters = opts.filters ?? []
      return { canceled: mockDialogPaths.length === 0, filePaths: mockDialogPaths }
    },
  },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 480, height: 240 }),
      resize: () => ({
        toDataURL: () => 'data:image/png;base64,thumb',
      }),
      toDataURL: () => 'data:image/png;base64,full',
    }),
  },
}))

vi.mock('./router.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./router.ts')>()
  return {
    ...actual,
    createRouter: async (options: RouterOptions) => {
      const router = await actual.createRouter(options)
      if (options.sessionDir && options.sessionDir.startsWith(tempUserData)) {
        createdIpcRouters.push(router)
      }
      return router
    },
  }
})

afterAll(async () => {
  for (const router of createdIpcRouters) router.dispose()
  const { openDb } = await import('../db.ts')
  openDb().$client.close()
  rmSync(tempUserData, { recursive: true, force: true })
})

function pollUntil(desc: string, probe: () => boolean, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const check = (): void => {
      if (probe()) resolve()
      else if (Date.now() - startedAt > timeoutMs) reject(new Error(`等待超时（${desc}）`))
      else setTimeout(check, 5)
    }
    check()
  })
}

function collectReply(chunks: ChatChunkEvent[], messageId: string): string {
  return chunks
    .filter((c) => c.messageId === messageId)
    .map((c) => c.delta)
    .join('')
}

describe('text file XML formatting, extraction, and history conversion', () => {
  it('round-trips <attached_file> with XML-breaking content and mixes with <skill> and <attached_pdf>', () => {
    const trickyContent = 'const xml = "</attached_file><tag attr=\\"a&b\\">&lt;raw&gt;</tag>"'
    const textFile: ChatTextFileAttachment = {
      id: 'tf-1',
      fileName: 'config "dev" & <1>.ts',
      byteSize: Buffer.byteLength(trickyContent, 'utf8'),
      lineCount: 1,
      content: trickyContent,
    }

    assert.equal(unescapeXmlContent('&amp;lt;foo&amp;gt;'), '&lt;foo&gt;')

    const withoutText = formatTextFileBlocks([textFile], '')
    assert.ok(withoutText.endsWith('</attached_file>'), 'must not leave trailing blank lines when text is empty')
    const extractedOnlyFile = extractUserMetaBlocks(withoutText)
    assert.equal(extractedOnlyFile.text, '')
    assert.deepEqual(extractedOnlyFile.textFiles, [
      {
        fileName: 'config "dev" & <1>.ts',
        byteSize: textFile.byteSize,
        lineCount: 1,
        content: trickyContent,
      },
    ])

    const pdfOnly = formatAttachmentBlocks([{ docId: 'doc-1', fileName: 'spec.pdf', pageCount: 8, status: 'ok' }], '')
    assert.ok(pdfOnly.endsWith('</attached_pdf>'), 'formatAttachmentBlocks omits trailing blank lines on empty text')

    // 混合任意顺序：<skill> + <attached_file> + <attached_pdf> + 用户正文
    const mixed = [
      '<skill name="alpha" location="C:\\skills\\alpha\\SKILL.md">\nskill body\n</skill>',
      formatTextFileBlocks([textFile], ''),
      formatAttachmentBlocks([{ docId: 'doc-7', fileName: 'guide.pdf', pageCount: 10, status: 'ok' }], ''),
      '帮我对比两份资料',
    ].join('\n\n')

    const extracted = extractUserMetaBlocks(mixed)
    assert.equal(extracted.text, '帮我对比两份资料')
    assert.deepEqual(extracted.skills, ['alpha'])
    assert.deepEqual(extracted.attachments, [{ docId: 'doc-7', fileName: 'guide.pdf', pageCount: 10, status: 'ok' }])
    assert.deepEqual(extracted.textFiles, [
      {
        fileName: 'config "dev" & <1>.ts',
        byteSize: textFile.byteSize,
        lineCount: 1,
        content: trickyContent,
      },
    ])
    assert.equal(stripUserMetaBlocks(mixed), '帮我对比两份资料')
    assert.deepEqual(unwrapUserMessageTexts(mixed), ['帮我对比两份资料'])
    assert.deepEqual(unwrapUserMessageTexts(`${USER_ENVELOPE_MARKER}\n${mixed}`), ['帮我对比两份资料'])
    assert.deepEqual(unwrapUserMessageTexts(withoutText), [])
  })

  it('preserves image-only and text-file-only user messages in toHistoryMessages', () => {
    const tf: ChatTextFileAttachment = {
      id: 'tf-2',
      fileName: 'notes.md',
      byteSize: 12,
      lineCount: 1,
      content: '# Hello Note',
    }
    const history = toHistoryMessages([
      { role: 'user', content: [SAMPLE_IMAGE] },
      { role: 'assistant', content: [{ type: 'text', text: 'OK: [收到 1 张图片]' }] },
      { role: 'user', content: [{ type: 'text', text: formatTextFileBlocks([tf], '') }] },
      { role: 'assistant', content: [{ type: 'text', text: 'OK: [收到 1 个文件] notes.md' }] },
    ])

    assert.equal(history.length, 4)
    assert.equal(history[0]!.content, '')
    assert.deepEqual(history[0]!.images, [
      { mimeType: 'image/png', dataUrl: `data:image/png;base64,${SAMPLE_IMAGE.data}` },
    ])
    assert.equal(history[2]!.content, '')
    assert.deepEqual(history[2]!.textFiles, [
      { fileName: 'notes.md', byteSize: 12, lineCount: 1, content: '# Hello Note' },
    ])
    assert.deepEqual(imagesOf({ role: 'user', content: [SAMPLE_IMAGE, { type: 'text', text: 'hi' }] }), [SAMPLE_IMAGE])
  })
})

describe('Router multimodal capabilities, image sending, history, regenerate, queue merge, and checkpoint', () => {
  it('reports getInputCapabilities() accurately for multimodal and text-only fake models', async () => {
    const multimodal = await createRouter({
      mode: 'fake',
      fakeInputModalities: ['text', 'image'],
      onChunk: () => {},
      onNotice: () => {},
    })
    const capsMulti = multimodal.getInputCapabilities()
    assert.deepEqual(capsMulti.modalities, ['text', 'image'])
    assert.equal(capsMulti.modelName, 'Scripted')
    multimodal.dispose()

    const textOnly = await createRouter({
      mode: 'fake',
      fakeInputModalities: ['text'],
      onChunk: () => {},
      onNotice: () => {},
    })
    const capsText = textOnly.getInputCapabilities()
    assert.deepEqual(capsText.modalities, ['text'])
    textOnly.dispose()
  })

  it('handles image-only, text+image, text-file-only, history restoration, and regenerate preserving images', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-rich-history-'))
    const sessionDir = join(root, 'sessions')
    const chunks: ChatChunkEvent[] = []
    const router = await createRouter({
      mode: 'fake',
      cwd: root,
      agentDir: join(root, 'agent'),
      sessionDir,
      fakeInputModalities: ['text', 'image'],
      onChunk: (e) => chunks.push(e),
      onNotice: () => {},
    })
    try {
      // 1. 纯图片发送
      const id1 = await router.send('', [SAMPLE_IMAGE])
      await pollUntil('image-only reply done', () => chunks.some((c) => c.messageId === id1 && c.done))
      assert.equal(collectReply(chunks, id1), 'OK: [收到 1 张图片]')

      // 2. 图文混合发送
      const id2 = await router.send('请看这两张图', [SAMPLE_IMAGE, SAMPLE_IMAGE_2])
      await pollUntil('text+image reply done', () => chunks.some((c) => c.messageId === id2 && c.done))
      assert.equal(collectReply(chunks, id2), 'OK: [收到 2 张图片] 请看这两张图')

      // 3. 重新生成必须保留上一条用户消息携带的两张图片
      const idRegen = await router.regenerate()
      await pollUntil('regenerate done', () => chunks.some((c) => c.messageId === idRegen && c.done))
      assert.equal(collectReply(chunks, idRegen), 'OK: [收到 2 张图片] 请看这两张图')

      // 4. 仅文本文件发送
      const filePrompt = formatTextFileBlocks(
        [{ id: 'f1', fileName: 'hello.ts', byteSize: 20, lineCount: 1, content: 'export const x = 1\n' }],
        ''
      )
      const id3 = await router.send(filePrompt)
      await pollUntil('text-file reply done', () => chunks.some((c) => c.messageId === id3 && c.done))
      assert.equal(collectReply(chunks, id3), 'OK: [收到 1 个文件] hello.ts')
      router.dispose()

      // 5. 重启恢复会话后，getHistory() 从持久化分支完整还原图片与文本文件
      const reopened = await createRouter({
        mode: 'fake',
        cwd: root,
        agentDir: join(root, 'agent'),
        sessionDir,
        fakeInputModalities: ['text', 'image'],
        onChunk: () => {},
        onNotice: () => {},
      })
      try {
        const history = reopened.getHistory()
        const userTurns = history.filter((m) => m.role === 'user')
        assert.equal(userTurns.length, 3)
        assert.equal(userTurns[0]!.content, '')
        assert.equal(userTurns[0]!.images?.length, 1)
        assert.equal(userTurns[1]!.content, '请看这两张图')
        assert.equal(userTurns[1]!.images?.length, 2)
        assert.equal(userTurns[2]!.content, '')
        assert.equal(userTurns[2]!.textFiles?.[0]?.fileName, 'hello.ts')
      } finally {
        reopened.dispose()
      }
    } finally {
      router.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('preserves images when merging queued messages in pendingBuffer while busy', async () => {
    const chunks: ChatChunkEvent[] = []
    const router = await createRouter({
      mode: 'fake',
      fakeStreamDelayMs: 30,
      fakeInputModalities: ['text', 'image'],
      onChunk: (e) => chunks.push(e),
      onNotice: () => {},
    })
    try {
      const firstId = await router.send('先占住流式窗口')
      const q1 = await router.send('排队一', [SAMPLE_IMAGE])
      const q2 = await router.send('排队二', [SAMPLE_IMAGE_2])

      await pollUntil(
        'queued merged messages done',
        () =>
          chunks.some((c) => c.messageId === firstId && c.done) &&
          chunks.some((c) => c.messageId === q1 && c.done) &&
          chunks.some((c) => c.messageId === q2 && c.done)
      )
      const mergedReply = collectReply(chunks, q1)
      assert.ok(mergedReply.includes('[收到 2 张图片]'), `expected merged reply to keep 2 images, got: ${mergedReply}`)
    } finally {
      router.dispose()
    }
  })

  it('preserves images on resumeCheckpoint() resend_last_user branch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-cp-image-'))
    const sessionDir = join(root, 'sessions')
    const chunks: ChatChunkEvent[] = []
    try {
      const first = await createRouter({
        mode: 'fake',
        cwd: root,
        agentDir: join(root, 'agent'),
        sessionDir,
        fakeStreamDelayMs: 500,
        fakeInputModalities: ['text', 'image'],
        onChunk: (e) => chunks.push(e),
        onNotice: () => {},
      })
      const m1 = await first.send('图片首字前中断', [SAMPLE_IMAGE])
      await pollUntil('llm call started', () => first.getLLMCallCount() >= 1)
      await first.stopRun()
      await pollUntil('checkpoint saved', () => first.isIdle() && first.getCheckpoint() !== null)
      assert.equal(first.getCheckpoint()?.partialChars, 0)
      assert.ok(chunks.some((c) => c.messageId === m1 && c.done && c.stopReason === 'aborted'))
      first.dispose()

      const resumed = await createRouter({
        mode: 'fake',
        cwd: root,
        agentDir: join(root, 'agent'),
        sessionDir,
        fakeStreamDelayMs: 0,
        fakeInputModalities: ['text', 'image'],
        onChunk: (e) => chunks.push(e),
        onNotice: () => {},
      })
      const m2 = await resumed.resumeCheckpoint()
      await pollUntil('resumed done', () => chunks.some((c) => c.messageId === m2 && c.done))
      assert.equal(collectReply(chunks, m2), 'OK: [收到 1 张图片] 图片首字前中断')
      const users = resumed.getHistory().filter((m) => m.role === 'user')
      assert.equal(users.length, 1)
      assert.equal(users[0]!.images?.length, 1)
      resumed.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('chat ipc modality gating, image staging, text file reading, and attachment picker', () => {
  it('blocks image staging and sending on text-only model, then allows full multimodal flow when image input is enabled', async () => {
    const prevMode = process.env.SUPER_AGENT_MODE
    const prevImage = process.env.SUPER_AGENT_FAKE_IMAGE_INPUT
    const prevDelay = process.env.SUPER_AGENT_FAKE_DELAY
    process.env.SUPER_AGENT_MODE = 'fake'
    process.env.SUPER_AGENT_FAKE_DELAY = '0'
    process.env.SUPER_AGENT_FAKE_IMAGE_INPUT = '0'

    const workDir = mkdtempSync(join(tmpdir(), 'rich-inputs-files-'))
    const pngPath = join(workDir, 'photo.png')
    const txtPath = join(workDir, 'snippet.ts')
    const pdfPath = join(workDir, 'paper.pdf')
    writeFileSync(pngPath, SAMPLE_PNG_BYTES)
    writeFileSync(txtPath, 'export const answer = 42\n', 'utf8')
    writeFileSync(pdfPath, '%PDF-1.4\n', 'utf8')

    const importedPdfs: Array<{ filePath: string; sessionId?: string }> = []

    try {
      const { registerChatIpc } = await import('./ipc.ts')
      registerChatIpc(
        () => fakeWindow as never,
        {},
        {
          enqueuePdfImport: (filePath, sessionId) => {
            importedPdfs.push({ filePath, sessionId })
            return `job-${importedPdfs.length}`
          },
        }
      )

      const getStatus = handlers.get(CHAT_STATUS_CHANNEL)!
      const stageImage = handlers.get(CHAT_STAGE_IMAGE_CHANNEL)!
      const unstageImage = handlers.get(CHAT_UNSTAGE_IMAGE_CHANNEL)!
      const readTextFile = handlers.get(CHAT_READ_TEXT_FILE_CHANNEL)!
      const pickAttachment = handlers.get(CHAT_PICK_ATTACHMENT_CHANNEL)!
      const send = handlers.get(CHAT_SEND_CHANNEL)!
      const newSession = handlers.get(CHAT_NEW_SESSION_CHANNEL)!
      const listSessions = handlers.get(CHAT_LIST_SESSIONS_CHANNEL)!

      // 1. 纯文本模型（SUPER_AGENT_FAKE_IMAGE_INPUT=0）：状态声明仅 ['text']，暂存或发送图片均被明确拒绝
      const statusTextOnly = (await getStatus(null)) as ChatStatusResponse
      assert.deepEqual(statusTextOnly.inputCapabilities?.modalities, ['text'])

      await assert.rejects(
        () => stageImage(null, { kind: 'path', filePath: pngPath }) as Promise<unknown>,
        /不支持图片输入/
      )
      await assert.rejects(
        () => send(null, { text: '', imageIds: ['fake-img-id'] }) as Promise<unknown>,
        /不支持图片输入/
      )

      // 文本文件读取在纯文本模型下正常工作，PDF/图片会被拒绝
      const readFileRes = (await readTextFile(null, { filePath: txtPath })) as ChatTextFileAttachment
      assert.equal(readFileRes.fileName, 'snippet.ts')
      assert.equal(readFileRes.content, 'export const answer = 42\n')
      assert.throws(() => readTextFile(null, { filePath: pdfPath }), /PDF/)
      assert.throws(() => readTextFile(null, { filePath: pngPath }), /图片/)

      // 纯文本模型下 picker 过滤列表不包含图片
      mockDialogPaths = [txtPath, pngPath]
      const pickTextOnly = (await pickAttachment(null, {})) as ChatPickAttachmentResponse
      assert.equal(
        lastDialogFilters.some((f) => f.name === '图片'),
        false
      )
      assert.equal(pickTextOnly.items.length, 1)
      assert.equal(pickTextOnly.items[0]!.kind, 'text-file')
      assert.ok(pickTextOnly.errors?.some((e) => e.includes('不支持图片输入')))

      // 2. 切换为支持视觉输入并新建会话，验证图片暂存/发送/历史标题/picker 混合导入
      process.env.SUPER_AGENT_FAKE_IMAGE_INPUT = '1'
      await newSession(null)

      const statusMulti = (await getStatus(null)) as ChatStatusResponse
      assert.deepEqual(statusMulti.inputCapabilities?.modalities, ['text', 'image'])

      const staged = (await stageImage(null, {
        kind: 'bytes',
        bytes: new Uint8Array(SAMPLE_PNG_BYTES),
        mimeType: 'image/png',
        fileName: 'clip.png',
      })) as StagedImagePreview
      assert.equal(staged.fileName, 'clip.png')
      assert.equal(staged.width, 480)
      assert.equal(staged.height, 240)
      assert.equal(staged.thumbnailDataUrl, 'data:image/png;base64,thumb')

      // 取消暂存后再暂存路径文件并发送纯图片消息
      await unstageImage(null, { id: staged.id })
      const staged2 = (await stageImage(null, { kind: 'path', filePath: pngPath })) as StagedImagePreview
      const sendRes = (await send(null, { text: '', imageIds: [staged2.id] })) as { messageId: string }
      await pollUntil('ipc image send done', () => ipcChunks.some((c) => c.messageId === sendRes.messageId && c.done))
      assert.equal(collectReply(ipcChunks, sendRes.messageId), 'OK: [收到 1 张图片]')

      // 纯图片会话列表标题应显示「图片对话」而不是「（空会话）」
      const listRes = (await listSessions(null)) as ChatListSessionsResponse
      const currentSession = listRes.sessions.find((s) => s.current)
      assert.equal(currentSession?.title, '图片对话')

      // picker 混合选择 PDF + 图片 + 文本文件
      mockDialogPaths = [pdfPath, pngPath, txtPath]
      const pickMulti = (await pickAttachment(null, { sessionId: currentSession?.id })) as ChatPickAttachmentResponse
      assert.equal(
        lastDialogFilters.some((f) => f.name === '图片'),
        true
      )
      assert.equal(pickMulti.items.length, 3)
      assert.equal(pickMulti.items[0]!.kind, 'pdf')
      assert.equal(pickMulti.items[1]!.kind, 'image')
      assert.equal(pickMulti.items[2]!.kind, 'text-file')
      assert.equal(importedPdfs.length, 1)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
      if (prevMode === undefined) delete process.env.SUPER_AGENT_MODE
      else process.env.SUPER_AGENT_MODE = prevMode
      if (prevImage === undefined) delete process.env.SUPER_AGENT_FAKE_IMAGE_INPUT
      else process.env.SUPER_AGENT_FAKE_IMAGE_INPUT = prevImage
      if (prevDelay === undefined) delete process.env.SUPER_AGENT_FAKE_DELAY
      else process.env.SUPER_AGENT_FAKE_DELAY = prevDelay
    }
  })
})
