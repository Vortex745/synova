import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { CHAT_TEXT_FILE_MAX_BYTES } from '../../shared/protocol.ts'
import {
  classifyLocalFilePath,
  createImageStageStore,
  detectImageMimeFromMagicBytes,
  readAndValidateTextFile,
} from './attachments.ts'

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF87_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00])
const GIF89_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00])
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56])

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-attachments-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('classifyLocalFilePath', () => {
  test('classifies PDF, image, text/code, extensionless basenames, dotfiles, and unsupported binaries', () => {
    assert.equal(classifyLocalFilePath('/docs/spec.pdf'), 'pdf')
    assert.equal(classifyLocalFilePath('C:\\docs\\REPORT.PDF'), 'pdf')

    assert.equal(classifyLocalFilePath('photo.png'), 'image')
    assert.equal(classifyLocalFilePath('photo.JPG'), 'image')
    assert.equal(classifyLocalFilePath('photo.jpeg'), 'image')
    assert.equal(classifyLocalFilePath('photo.webp'), 'image')
    assert.equal(classifyLocalFilePath('anim.gif'), 'image')

    assert.equal(classifyLocalFilePath('src/index.ts'), 'text-file')
    assert.equal(classifyLocalFilePath('notes.md'), 'text-file')
    assert.equal(classifyLocalFilePath('config.yaml'), 'text-file')
    assert.equal(classifyLocalFilePath('/repo/Makefile'), 'text-file')
    assert.equal(classifyLocalFilePath('/repo/README'), 'text-file')
    assert.equal(classifyLocalFilePath('/repo/Dockerfile'), 'text-file')
    assert.equal(classifyLocalFilePath('/repo/.gitignore'), 'text-file')
    assert.equal(classifyLocalFilePath('/repo/.editorconfig'), 'text-file')

    assert.equal(classifyLocalFilePath('setup.exe'), 'unsupported')
    assert.equal(classifyLocalFilePath('archive.zip'), 'unsupported')
    assert.equal(classifyLocalFilePath('audio.mp3'), 'unsupported')
    assert.equal(classifyLocalFilePath('   '), 'unsupported')
  })
})

describe('detectImageMimeFromMagicBytes', () => {
  test('detects PNG, JPEG, GIF87a/GIF89a, WebP and rejects fake text disguised as PNG', () => {
    assert.equal(detectImageMimeFromMagicBytes(PNG_BYTES), 'image/png')
    assert.equal(detectImageMimeFromMagicBytes(JPEG_BYTES), 'image/jpeg')
    assert.equal(detectImageMimeFromMagicBytes(GIF87_BYTES), 'image/gif')
    assert.equal(detectImageMimeFromMagicBytes(GIF89_BYTES), 'image/gif')
    assert.equal(detectImageMimeFromMagicBytes(WEBP_BYTES), 'image/webp')

    assert.equal(detectImageMimeFromMagicBytes(new TextEncoder().encode('not a real png image')), null)
    assert.equal(detectImageMimeFromMagicBytes(Uint8Array.from([0x89, 0x50])), null)
    assert.equal(detectImageMimeFromMagicBytes(new Uint8Array(0)), null)
  })
})

describe('readAndValidateTextFile', () => {
  test('reads valid UTF-8 text and normalizes CRLF/CR line endings', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'sample.ts')
    writeFileSync(filePath, 'const a = 1\r\nconst b = 2\rconst c = "中文"', 'utf8')

    const attachment = readAndValidateTextFile(filePath)
    assert.ok(attachment.id.length > 0)
    assert.equal(attachment.fileName, 'sample.ts')
    assert.equal(attachment.content, 'const a = 1\nconst b = 2\nconst c = "中文"')
    assert.equal(attachment.lineCount, 3)
    assert.equal(attachment.byteSize, Buffer.byteLength('const a = 1\r\nconst b = 2\rconst c = "中文"', 'utf8'))
  })

  test('rejects missing, empty, oversized, NUL-byte binary, and invalid UTF-8 files', () => {
    const dir = makeTempDir()

    assert.throws(() => readAndValidateTextFile(join(dir, 'missing.txt')), /文件不存在或不可读取/)

    const emptyPath = join(dir, 'empty.txt')
    writeFileSync(emptyPath, '')
    assert.throws(() => readAndValidateTextFile(emptyPath), /文件内容为空/)

    const hugePath = join(dir, 'huge.txt')
    writeFileSync(hugePath, 'a'.repeat(CHAT_TEXT_FILE_MAX_BYTES + 1), 'utf8')
    assert.throws(() => readAndValidateTextFile(hugePath), /文本文件超过 128 KB 上限/)

    const nulPath = join(dir, 'binary.txt')
    writeFileSync(nulPath, Buffer.from([0x68, 0x69, 0x00, 0x21]))
    assert.throws(() => readAndValidateTextFile(nulPath), /不支持二进制或非 UTF-8 编码文件/)

    const invalidUtf8Path = join(dir, 'gbk.txt')
    writeFileSync(invalidUtf8Path, Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
    assert.throws(() => readAndValidateTextFile(invalidUtf8Path), /不支持二进制或非 UTF-8 编码文件/)
  })
})

describe('createImageStageStore', () => {
  test('stages from path and bytes with custom thumbnail hook and default filename fallback', () => {
    const dir = makeTempDir()
    const imgPath = join(dir, 'diagram.png')
    writeFileSync(imgPath, PNG_BYTES)

    const store = createImageStageStore({
      createThumbnail: (_bytes, mimeType) => ({
        width: 320,
        height: 240,
        thumbnailDataUrl: `data:${mimeType};base64,thumb`,
      }),
    })

    const fromPath = store.stageFromPath(imgPath, 'sess-1')
    assert.equal(fromPath.fileName, 'diagram.png')
    assert.equal(fromPath.mimeType, 'image/png')
    assert.equal(fromPath.byteSize, PNG_BYTES.byteLength)
    assert.equal(fromPath.width, 320)
    assert.equal(fromPath.height, 240)
    assert.equal(fromPath.thumbnailDataUrl, 'data:image/png;base64,thumb')
    assert.equal(fromPath.dataUrl, `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`)

    const fromBytes = store.stageFromBytes(WEBP_BYTES, { sessionId: 'sess-1' })
    assert.equal(fromBytes.fileName, '粘贴图片.webp')
    assert.equal(fromBytes.mimeType, 'image/webp')
    assert.equal(store.getSessionCount('sess-1'), 2)

    const taken = store.takeImages([fromPath.id, fromBytes.id])
    assert.equal(store.getSessionCount('sess-1'), 0)
    assert.deepEqual(taken.images, [
      { type: 'image', data: Buffer.from(PNG_BYTES).toString('base64'), mimeType: 'image/png' },
      { type: 'image', data: Buffer.from(WEBP_BYTES).toString('base64'), mimeType: 'image/webp' },
    ])
    assert.deepEqual(taken.previews, [
      {
        mimeType: 'image/png',
        dataUrl: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`,
        fileName: 'diagram.png',
      },
      {
        mimeType: 'image/webp',
        dataUrl: `data:image/webp;base64,${Buffer.from(WEBP_BYTES).toString('base64')}`,
        fileName: '粘贴图片.webp',
      },
    ])
  })

  test('rejects spoofed magic bytes, oversized files, and enforces per-session cap', () => {
    const dir = makeTempDir()
    const fakePngPath = join(dir, 'fake.png')
    writeFileSync(fakePngPath, 'not a png', 'utf8')
    const bigPngPath = join(dir, 'big.png')
    const oversized = new Uint8Array(17)
    oversized.set(PNG_BYTES, 0)
    writeFileSync(bigPngPath, oversized)

    const store = createImageStageStore({ maxPerSession: 2, maxBytes: 16 })

    assert.throws(() => store.stageFromPath(fakePngPath, 'sess-1'), /不支持的图片格式/)
    assert.throws(
      () => store.stageFromBytes(new TextEncoder().encode('hello'), { sessionId: 'sess-1' }),
      /不支持的图片格式/
    )
    assert.throws(() => store.stageFromPath(bigPngPath, 'sess-1'), /图片超过 16 字节上限/)
    assert.throws(() => store.stageFromBytes(oversized, { sessionId: 'sess-1' }), /图片超过 16 字节上限/)

    store.stageFromBytes(PNG_BYTES, { sessionId: 'sess-1' })
    store.stageFromBytes(JPEG_BYTES, { sessionId: 'sess-1' })
    assert.throws(() => store.stageFromBytes(GIF89_BYTES, { sessionId: 'sess-1' }), /最多暂存 2 张图片/)

    // Other sessions remain independent
    store.stageFromBytes(GIF89_BYTES, { sessionId: 'sess-2' })
    assert.equal(store.getSessionCount('sess-2'), 1)
  })

  test('takeImages is atomic when any id is missing, and remove/clearSession work cleanly', () => {
    const store = createImageStageStore()
    const first = store.stageFromBytes(PNG_BYTES, { fileName: 'first.png', sessionId: 's1' })
    const second = store.stageFromBytes(JPEG_BYTES, { fileName: 'second.jpg', sessionId: 's1' })
    const other = store.stageFromBytes(GIF89_BYTES, { fileName: 'other.gif', sessionId: 's2' })

    assert.throws(() => store.takeImages([first.id, 'missing-id']), /暂存图片不存在或已失效/)
    // First image was NOT consumed on failure
    assert.equal(store.getSessionCount('s1'), 2)

    assert.equal(store.remove(first.id), true)
    assert.equal(store.remove(first.id), false)
    assert.equal(store.getSessionCount('s1'), 1)

    store.clearSession('s1')
    assert.equal(store.getSessionCount('s1'), 0)
    assert.equal(store.getSessionCount('s2'), 1)

    const takenOther = store.takeImages([other.id])
    assert.equal(takenOther.images.length, 1)
    assert.equal(takenOther.images[0].mimeType, 'image/gif')
    assert.equal(store.getSessionCount('s2'), 0)

    // Sanity check second was cleared with s1
    assert.throws(() => store.takeImages([second.id]), /暂存图片不存在或已失效/)
  })
})
