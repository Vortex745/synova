import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import {
  CHAT_LARGE_PASTE_CHAR_THRESHOLD,
  CHAT_LARGE_PASTE_LINE_THRESHOLD,
  type ChatInputCapabilities,
  type ChatTextFileAttachment,
  type ChatUnstageImageRequest,
  type StagedImagePreview,
} from '../../../shared/protocol.ts'
import {
  buildPasteItem,
  classifyClientFile,
  composeTextWithPastes,
  selectSessionAttachmentError,
  selectSessionHasRichAttachments,
  selectSessionRichAttachments,
  shouldFoldLargePaste,
  useAttachmentStore,
} from './attachment-store.ts'

const originalWindow = globalThis.window

const VISION_CAPS: ChatInputCapabilities = {
  modalities: ['text', 'image'],
  maxImagesPerMessage: 2,
  maxImageBytes: 10 * 1024 * 1024,
  maxTextFilesPerMessage: 2,
  maxTextFileBytes: 128 * 1024,
  modelName: 'gpt-4o',
}

const TEXT_ONLY_CAPS: ChatInputCapabilities = {
  modalities: ['text'],
  maxImagesPerMessage: 5,
  maxImageBytes: 10 * 1024 * 1024,
  maxTextFilesPerMessage: 5,
  maxTextFileBytes: 128 * 1024,
  modelName: 'deepseek-chat',
}

function makePreview(id: string, fileName = `${id}.png`, overrides?: Partial<StagedImagePreview>): StagedImagePreview {
  return {
    id,
    fileName,
    mimeType: 'image/png',
    byteSize: 2048,
    width: 320,
    height: 240,
    thumbnailDataUrl: `data:image/png;base64,thumb-${id}`,
    ...overrides,
  }
}

function makeTextFile(id: string, fileName = `${id}.ts`): ChatTextFileAttachment {
  return {
    id,
    fileName,
    byteSize: 512,
    lineCount: 12,
    content: `export const id = '${id}'`,
  }
}

function setMockWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', {
    value,
    configurable: true,
    writable: true,
  })
}

function stubWindow(overrides: {
  stageImagePath?: (file: File, sessionId?: string) => Promise<StagedImagePreview>
  stageImageBytes?: (
    bytes: Uint8Array,
    mimeType?: string,
    fileName?: string,
    sessionId?: string
  ) => Promise<StagedImagePreview>
  unstageImage?: (request: ChatUnstageImageRequest) => Promise<void>
  readTextFileAttachment?: (file: File) => Promise<ChatTextFileAttachment>
}): void {
  setMockWindow({
    api: {
      stageImagePath: overrides.stageImagePath ?? (async () => makePreview('img-default')),
      stageImageBytes: overrides.stageImageBytes ?? (async () => makePreview('img-bytes')),
      unstageImage: overrides.unstageImage ?? (async () => {}),
      readTextFileAttachment: overrides.readTextFileAttachment ?? (async () => makeTextFile('txt-default')),
    },
  })
}

beforeEach(() => {
  useAttachmentStore.setState({
    attachmentsBySessionId: {},
    errorBySessionId: {},
  })
})

afterEach(() => {
  setMockWindow(originalWindow)
})

describe('shouldFoldLargePaste', () => {
  test('短文本不折叠，超过字符或行数阈值时折叠，且正确归一化 CRLF', () => {
    assert.equal(shouldFoldLargePaste('hello world'), false)
    assert.equal(shouldFoldLargePaste('a'.repeat(CHAT_LARGE_PASTE_CHAR_THRESHOLD)), false)
    assert.equal(shouldFoldLargePaste('a'.repeat(CHAT_LARGE_PASTE_CHAR_THRESHOLD + 1)), true)

    const exactLines = Array.from({ length: CHAT_LARGE_PASTE_LINE_THRESHOLD }, (_, i) => `line ${i}`).join('\n')
    assert.equal(shouldFoldLargePaste(exactLines), false)
    assert.equal(shouldFoldLargePaste(`${exactLines}\nextra`), true)

    // CRLF 归一化：30 行 CRLF 不应被误判为 >30 行，也不应因 \r 字节膨胀误判超长
    const crlfExactLines = Array.from({ length: CHAT_LARGE_PASTE_LINE_THRESHOLD }, () => 'x').join('\r\n')
    assert.equal(shouldFoldLargePaste(crlfExactLines), false)
    const crlfBoundaryChars = `${'a'.repeat(1999)}\r\n`
    assert.equal(crlfBoundaryChars.length, 2001)
    assert.equal(shouldFoldLargePaste(crlfBoundaryChars), false)
  })
})

describe('composeTextWithPastes', () => {
  test('无折叠粘贴原样返回草稿，空草稿与非空草稿都能整洁拼接', () => {
    const p1 = buildPasteItem('first block')
    const p2 = buildPasteItem('second block')

    assert.equal(composeTextWithPastes('only draft', []), 'only draft')
    assert.equal(composeTextWithPastes('', [p1, p2]), 'first block\n\nsecond block')
    assert.equal(composeTextWithPastes('   ', [p1]), 'first block')
    assert.equal(composeTextWithPastes('请分析这段日志：', [p1, p2]), '请分析这段日志：\n\nfirst block\n\nsecond block')
  })
})

describe('classifyClientFile', () => {
  test('正确区分 PDF、图片、文本/代码文件与不支持类型', () => {
    assert.equal(classifyClientFile({ name: 'report.PDF', type: '' }), 'pdf')
    assert.equal(classifyClientFile({ name: 'shot.png', type: 'image/png' }), 'image')
    assert.equal(classifyClientFile({ name: 'photo.jpg', type: '' }), 'image')
    assert.equal(classifyClientFile({ name: 'anim.webp', type: '' }), 'image')
    assert.equal(classifyClientFile({ name: 'clip.gif', type: '' }), 'image')
    assert.equal(classifyClientFile({ name: 'index.ts', type: '' }), 'text-file')
    assert.equal(classifyClientFile({ name: 'README.md', type: '' }), 'text-file')
    assert.equal(classifyClientFile({ name: 'config.json', type: '' }), 'text-file')
    assert.equal(classifyClientFile({ name: 'error.log', type: '' }), 'text-file')
    assert.equal(classifyClientFile({ name: 'Makefile', type: '' }), 'text-file')
    assert.equal(classifyClientFile({ name: 'setup.exe', type: '' }), 'unsupported')
    assert.equal(classifyClientFile({ name: 'audio.mp3', type: 'audio/mpeg' }), 'unsupported')
  })
})

describe('useAttachmentStore actions', () => {
  test('模型不支持 image 模态时拦截图片暂存并给出中文提示且不调 IPC', async () => {
    let called = false
    stubWindow({
      stageImagePath: async () => {
        called = true
        return makePreview('unexpected')
      },
    })

    const fakeFile = new File([new Uint8Array([1])], 'pic.png', { type: 'image/png' })
    await useAttachmentStore.getState().stageDroppedImage('sess-a', fakeFile, TEXT_ONLY_CAPS)

    assert.equal(called, false)
    const err = selectSessionAttachmentError(useAttachmentStore.getState(), 'sess-a')
    assert.ok(err)
    assert.match(err, /当前模型/)
    assert.match(err, /deepseek-chat/)
    assert.match(err, /不支持图片输入/)
    assert.match(err, /设置 → 模型/)
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-a').images.length, 0)
  })

  test('支持 image 模态时可暂存并受 maxImagesPerMessage 限制', async () => {
    let counter = 0
    const seenSessions: (string | undefined)[] = []
    stubWindow({
      stageImagePath: async (file, sessionId) => {
        counter += 1
        seenSessions.push(sessionId)
        return makePreview(`img-${counter}`, file.name)
      },
    })

    const file1 = new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })
    const file2 = new File([new Uint8Array([2])], 'b.png', { type: 'image/png' })
    const file3 = new File([new Uint8Array([3])], 'c.png', { type: 'image/png' })

    await useAttachmentStore.getState().stageDroppedImage('sess-a', file1, VISION_CAPS)
    await useAttachmentStore.getState().stageDroppedImage('sess-a', file2, VISION_CAPS)
    await useAttachmentStore.getState().stageDroppedImage('sess-a', file3, VISION_CAPS)

    assert.equal(counter, 2)
    assert.deepEqual(seenSessions, ['sess-a', 'sess-a'])
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-a').images.length, 2)
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-b').images.length, 0)
    assert.equal(selectSessionAttachmentError(useAttachmentStore.getState(), 'sess-a'), '单条消息最多附加 2 张图片')
  })

  test('stagePastedImage 将 File 转为 Uint8Array 并调用 stageImageBytes', async () => {
    let receivedBytes: Uint8Array | null = null
    let receivedMime: string | undefined
    let receivedName: string | undefined
    let receivedSession: string | undefined

    stubWindow({
      stageImageBytes: async (bytes, mimeType, fileName, sessionId) => {
        receivedBytes = bytes
        receivedMime = mimeType
        receivedName = fileName
        receivedSession = sessionId
        return makePreview('pasted-1', fileName ?? 'paste.png')
      },
    })

    const raw = new Uint8Array([137, 80, 78, 71])
    const fakeFile = new File([raw], 'clipboard.png', { type: 'image/png' })

    await useAttachmentStore.getState().stagePastedImage('sess-paste', fakeFile, VISION_CAPS)

    assert.ok(receivedBytes instanceof Uint8Array)
    assert.deepEqual(Array.from(receivedBytes), [137, 80, 78, 71])
    assert.equal(receivedMime, 'image/png')
    assert.equal(receivedName, 'clipboard.png')
    assert.equal(receivedSession, 'sess-paste')
    const stagedPasted = selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-paste').images
    assert.equal(stagedPasted.length, 1)
    assert.equal(stagedPasted[0]?.dataUrl, `data:image/png;base64,${Buffer.from(raw).toString('base64')}`)
  })

  test('旧主进程未返回 dataUrl 时，拖拽与粘贴仍从本地 File 补齐高清原图 dataUrl', async () => {
    const raw = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const expectedDataUrl = `data:image/jpeg;base64,${Buffer.from(raw).toString('base64')}`

    stubWindow({
      stageImagePath: async () => ({
        id: 'legacy-drop',
        fileName: 'diagram.jpg',
        mimeType: 'image/jpeg',
        byteSize: raw.byteLength,
        width: 1920,
        height: 1080,
        thumbnailDataUrl: 'data:image/jpeg;base64,tiny-240px-thumb',
      }),
    })

    const droppedFile = new File([raw], 'diagram.jpg', { type: 'image/jpeg' })
    await useAttachmentStore.getState().stageDroppedImage('sess-legacy', droppedFile, VISION_CAPS)

    const staged = selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-legacy').images
    assert.equal(staged.length, 1)
    assert.equal(staged[0]?.thumbnailDataUrl, 'data:image/jpeg;base64,tiny-240px-thumb')
    assert.equal(staged[0]?.dataUrl, expectedDataUrl)
  })

  test('addLargePaste 与 stageDroppedTextFile 暂存、超限保护与 removeImage 调用 unstageImage', async () => {
    const unstaged: ChatUnstageImageRequest[] = []
    let txtSeq = 0
    stubWindow({
      unstageImage: async (req) => {
        unstaged.push(req)
      },
      readTextFileAttachment: async (file) => {
        txtSeq += 1
        return makeTextFile(`txt-${txtSeq}`, file.name)
      },
    })

    const store = useAttachmentStore.getState()
    store.addImagePreview('sess-1', makePreview('img-rm'))
    store.removeImage('sess-1', 'img-rm')
    assert.deepEqual(unstaged, [{ id: 'img-rm' }])
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-1').images.length, 0)

    await store.stageDroppedTextFile('sess-1', new File(['a'], 'a.ts'), VISION_CAPS)
    await store.stageDroppedTextFile('sess-1', new File(['b'], 'b.ts'), VISION_CAPS)
    await store.stageDroppedTextFile('sess-1', new File(['c'], 'c.ts'), VISION_CAPS)
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-1').textFiles.length, 2)
    assert.equal(selectSessionAttachmentError(useAttachmentStore.getState(), 'sess-1'), '单条消息最多附加 2 个文本文件')

    for (let i = 0; i < 6; i += 1) {
      useAttachmentStore.getState().addLargePaste('sess-1', `paste-${i}`)
    }
    assert.equal(selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-1').pastes.length, 5)
    assert.equal(selectSessionAttachmentError(useAttachmentStore.getState(), 'sess-1'), '单条消息最多附加 5 段折叠粘贴')
  })

  test('consumeForSend 原子取出全部附件并清空会话暂存区，优先透传原图 dataUrl 与尺寸', () => {
    const store = useAttachmentStore.getState()
    store.addImagePreview(
      'sess-send',
      makePreview('img-1', 'chart.png', {
        dataUrl: 'data:image/png;base64,full-img-1',
        width: 1280,
        height: 720,
      })
    )
    store.addImagePreview('sess-send', makePreview('img-2', 'fallback.png', { width: 0, height: 0 }))
    store.addTextFile('sess-send', makeTextFile('txt-1', 'notes.md'))
    store.addLargePaste('sess-send', 'pasted long body')

    assert.equal(selectSessionHasRichAttachments(useAttachmentStore.getState(), 'sess-send'), true)

    const consumed = useAttachmentStore.getState().consumeForSend('sess-send')
    assert.deepEqual(consumed.imageIds, ['img-1', 'img-2'])
    assert.deepEqual(consumed.images, [
      {
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,full-img-1',
        fileName: 'chart.png',
        width: 1280,
        height: 720,
      },
      {
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,thumb-img-2',
        fileName: 'fallback.png',
      },
    ])
    assert.equal(consumed.textFiles.length, 1)
    assert.equal(consumed.textFiles[0]?.id, 'txt-1')
    assert.equal(consumed.pastes.length, 1)
    assert.equal(consumed.pastes[0]?.content, 'pasted long body')

    assert.equal(selectSessionHasRichAttachments(useAttachmentStore.getState(), 'sess-send'), false)
    const emptyBucket = selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-send')
    assert.equal(emptyBucket.images.length, 0)
    assert.equal(emptyBucket.textFiles.length, 0)
    assert.equal(emptyBucket.pastes.length, 0)
  })

  test('bindPendingSession 将 __pending__ 暂存项与错误迁移至真实 sessionId，clearSession 通知主进程释放图片', () => {
    const unstaged: ChatUnstageImageRequest[] = []
    stubWindow({
      unstageImage: async (req) => {
        unstaged.push(req)
      },
    })

    const store = useAttachmentStore.getState()
    store.addImagePreview(null, makePreview('img-pending'))
    store.addTextFile(null, makeTextFile('txt-pending'))
    store.addLargePaste(null, 'pending paste')
    store.setError(null, '暂存提示')

    useAttachmentStore.getState().bindPendingSession('sess-real')

    assert.equal(selectSessionHasRichAttachments(useAttachmentStore.getState(), null), false)
    assert.equal(selectSessionAttachmentError(useAttachmentStore.getState(), null), null)

    const migrated = selectSessionRichAttachments(useAttachmentStore.getState(), 'sess-real')
    assert.equal(migrated.images.length, 1)
    assert.equal(migrated.textFiles.length, 1)
    assert.equal(migrated.pastes.length, 1)
    assert.equal(selectSessionAttachmentError(useAttachmentStore.getState(), 'sess-real'), '暂存提示')

    useAttachmentStore.getState().clearSession('sess-real')
    assert.equal(selectSessionHasRichAttachments(useAttachmentStore.getState(), 'sess-real'), false)
    assert.deepEqual(unstaged, [{ sessionId: 'sess-real' }])
  })
})
