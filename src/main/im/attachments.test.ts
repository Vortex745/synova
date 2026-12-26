import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import type { ChatInputCapabilities, RagImportEvent } from '../../shared/protocol.ts'
import type { Router } from '../chat/router.ts'
import { createImAttachmentProcessor } from './attachments.ts'
import type { ImAdapter } from './types.ts'

// 合法 1×1 PNG 字节
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-im-att-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function mockRouter(modalities: ChatInputCapabilities['modalities']): Router {
  return {
    getInputCapabilities: () => ({
      modalities,
      maxImagesPerMessage: 5,
      maxImageBytes: 10 * 1024 * 1024,
      maxTextFilesPerMessage: 5,
      maxTextFileBytes: 128 * 1024,
    }),
  } as unknown as Router
}

describe('im attachment processor', () => {
  it('routes valid images to ImageContent, UTF-8 code files to <attached_file>, and PDFs to temporary RAG', async () => {
    const tempRoot = makeTempDir()
    const listeners = new Set<(event: RagImportEvent) => void>()

    const processor = createImAttachmentProcessor({
      tempRoot,
      sessionHub: {
        resolveRouterForSession: async () => mockRouter(['text', 'image']),
      },
      ragService: {
        enqueueTemporaryPdf: (_filePath, sessionId) => {
          const jobId = 'job-pdf-1'
          setTimeout(() => {
            for (const listener of listeners) {
              listener({
                jobId,
                stage: 'done',
                docId: 'doc-temp-1',
                fileName: 'spec.pdf',
                pageCount: 3,
                sessionId,
                status: 'ok',
              })
            }
          }, 10)
          return jobId
        },
        onImportEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    })

    const adapter: ImAdapter = {
      channel: 'wechat',
      maxChunkChars: 1800,
      start: async () => {},
      stop: async () => {},
      getRuntimeStatus: () => ({ channel: 'wechat', enabled: true, configured: true, state: 'connected' }),
      sendText: async () => {},
      downloadAttachment: async (att) => {
        if (att.fileName === 'shot.png') return { bytes: TINY_PNG, fileName: 'shot.png' }
        if (att.fileName === 'app.ts')
          return { bytes: Buffer.from('export const ok = 1\n', 'utf8'), fileName: 'app.ts' }
        if (att.fileName === 'spec.pdf') return { bytes: Buffer.from('%PDF-1.4\n', 'utf8'), fileName: 'spec.pdf' }
        return { bytes: Buffer.from([0x4d, 0x5a]), fileName: 'evil.exe' }
      },
    }

    const res = await processor({
      adapter,
      sessionId: 'sess-im-att',
      attachments: [
        { kind: 'image', fileName: 'shot.png' },
        { kind: 'file', fileName: 'app.ts' },
        { kind: 'file', fileName: 'spec.pdf' },
        { kind: 'file', fileName: 'evil.exe' },
      ],
    })

    assert.equal(res.images?.length, 1)
    assert.equal(res.images![0]!.mimeType, 'image/png')
    assert.ok(res.promptPrefix?.includes('<attached_file file_name="app.ts"'))
    assert.ok(res.promptPrefix?.includes('export const ok = 1'))
    assert.ok(res.promptPrefix?.includes('<attached_pdf doc_id="doc-temp-1"'))
    assert.ok(res.warnings?.some((w) => w.includes('evil.exe')))
    // 临时目录内所有中转文件应被清理干净
    assert.equal(readdirSync(tempRoot).length, 0)
  })

  it('warns instead of silently dropping image when model does not support vision', async () => {
    const tempRoot = makeTempDir()
    const processor = createImAttachmentProcessor({
      tempRoot,
      sessionHub: {
        resolveRouterForSession: async () => mockRouter(['text']),
      },
    })
    const adapter: ImAdapter = {
      channel: 'qq',
      maxChunkChars: 1900,
      start: async () => {},
      stop: async () => {},
      getRuntimeStatus: () => ({ channel: 'qq', enabled: true, configured: true, state: 'connected' }),
      sendText: async () => {},
      downloadAttachment: async () => ({ bytes: TINY_PNG, fileName: 'photo.png' }),
    }
    const res = await processor({
      adapter,
      sessionId: 'sess-no-vision',
      attachments: [{ kind: 'image', fileName: 'photo.png' }],
    })
    assert.equal(res.images, undefined)
    assert.ok(res.warnings?.some((w) => w.includes('未开启图片识别')))
  })
})
