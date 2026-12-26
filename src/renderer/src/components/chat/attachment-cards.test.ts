import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { CHAT_LARGE_PASTE_MAX_CHARS } from '../../../../shared/protocol.ts'
import { buildPasteItem, formatByteSize } from '../../stores/attachment-store.ts'
import { toStagedLightboxImages } from './attachment-cards.tsx'

describe('toStagedLightboxImages', () => {
  test('优先使用原图 dataUrl 与真实尺寸，并保留 thumbnailSrc 供缩略图卡片使用', () => {
    const items = toStagedLightboxImages([
      {
        id: 'img-1',
        fileName: 'diagram.jpg',
        mimeType: 'image/jpeg',
        byteSize: 4096,
        width: 1920,
        height: 1080,
        thumbnailDataUrl: 'data:image/jpeg;base64,thumb',
        dataUrl: 'data:image/jpeg;base64,full',
      },
      {
        id: 'img-2',
        fileName: 'fallback.png',
        mimeType: 'image/png',
        byteSize: 512,
        width: 0,
        height: 0,
        thumbnailDataUrl: 'data:image/png;base64,only-thumb',
      },
    ])

    assert.deepEqual(items, [
      {
        id: 'img-1',
        src: 'data:image/jpeg;base64,full',
        thumbnailSrc: 'data:image/jpeg;base64,thumb',
        alt: 'diagram.jpg',
        caption: 'diagram.jpg',
        width: 1920,
        height: 1080,
      },
      {
        id: 'img-2',
        src: 'data:image/png;base64,only-thumb',
        thumbnailSrc: 'data:image/png;base64,only-thumb',
        alt: 'fallback.png',
        caption: 'fallback.png',
        width: 1200,
        height: 900,
      },
    ])
  })
})

describe('formatByteSize', () => {
  test('按 B / KB / MB 分档格式化字节数，并兜底非法值', () => {
    assert.equal(formatByteSize(0), '0 B')
    assert.equal(formatByteSize(512), '512 B')
    assert.equal(formatByteSize(1023), '1023 B')
    assert.equal(formatByteSize(1024), '1.0 KB')
    assert.equal(formatByteSize(1536), '1.5 KB')
    assert.equal(formatByteSize(1024 * 1024 - 1), '1024.0 KB')
    assert.equal(formatByteSize(1024 * 1024), '1.0 MB')
    assert.equal(formatByteSize(2.5 * 1024 * 1024), '2.5 MB')
    assert.equal(formatByteSize(-10), '0 B')
    assert.equal(formatByteSize(Number.NaN), '0 B')
  })
})

describe('buildPasteItem', () => {
  test('跳过前导空行提取首行预览并裁切至 60 字符', () => {
    const longLine = 'A'.repeat(85)
    const item = buildPasteItem(`\r\n   \r\n   ${longLine}   \r\nsecond line\r\nthird line`)

    assert.equal(item.preview, 'A'.repeat(60))
    assert.equal(item.preview.length, 60)
    assert.equal(item.lineCount, 5)
    assert.equal(item.charCount, item.content.length)
    assert.equal(item.content.includes('\r'), false)
  })

  test('超过 100000 字符时干净截断并按截断后内容计算字数与行数', () => {
    const overLimit = `${'x'.repeat(CHAT_LARGE_PASTE_MAX_CHARS)}\noverflow-tail`
    const item = buildPasteItem(overLimit)

    assert.equal(item.charCount, CHAT_LARGE_PASTE_MAX_CHARS)
    assert.equal(item.content.length, CHAT_LARGE_PASTE_MAX_CHARS)
    assert.equal(item.lineCount, 1)
    assert.equal(item.preview, 'x'.repeat(60))
  })

  test('纯空白或多行文本正确统计行数与空预览', () => {
    const empty = buildPasteItem('')
    assert.equal(empty.charCount, 0)
    assert.equal(empty.lineCount, 0)
    assert.equal(empty.preview, '')

    const blankLines = buildPasteItem('   \n\t\n  ')
    assert.equal(blankLines.lineCount, 3)
    assert.equal(blankLines.preview, '')
  })
})
