import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { parsePdf } from './pymupdf.ts'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-pdf-test-'))
  tempDirs.push(dir)
  return dir
}

function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

// 构造最小合规 PDF 1.4 字节流：每页写单行 Helvetica 文本（空字符串即空白扫描占位页）
function buildMinimalPdf(pageTexts: string[]): Buffer {
  const objects: string[] = []
  const pageIds: number[] = []
  const fontId = 3

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  objects.push('') // 2 0 obj 占位，收集完所有 pageId 后回填
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n')

  for (const text of pageTexts) {
    const contentId = objects.length + 1
    const pageId = contentId + 1
    const stream = text ? `BT /F1 12 Tf 36 720 Td (${escapePdfString(text)}) Tj ET` : ''
    objects.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`
    )
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    )
    pageIds.push(pageId)
  }

  const kids = pageIds.map((id) => `${id} 0 R`).join(' ')
  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageIds.length} >>\nendobj\n`

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'utf8')]
  const offsets: number[] = [0]
  let offset = chunks[0].length

  for (const obj of objects) {
    offsets.push(offset)
    const buf = Buffer.from(obj, 'utf8')
    chunks.push(buf)
    offset += buf.length
  }

  const xrefOffset = offset
  const xrefLines = [`xref\n0 ${offsets.length}\n`, '0000000000 65535 f \n']
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'utf8'))

  return Buffer.concat(chunks)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extracts text and skips PNG rendering when text layer meets threshold', async () => {
  const dir = makeTempDir()
  const pdfPath = join(dir, 'text.pdf')
  const outDir = join(dir, 'out')
  const expectedText = 'Synova MuPDF WASM parser extracts full text layer without rendering PNGs.'
  writeFileSync(pdfPath, buildMinimalPdf([expectedText]))

  const result = await parsePdf({ pdfPath, outDir })

  assert.equal(result.pageCount, 1)
  assert.equal(result.pages.length, 1)
  assert.equal(result.pages[0].index, 0)
  assert.match(result.pages[0].text, /Synova MuPDF WASM parser/)
  assert.equal(result.pages[0].imagePath, null)
  assert.equal(existsSync(outDir), false)
})

test('renders PNG only for pages below OCR text threshold in a mixed PDF', async () => {
  const dir = makeTempDir()
  const pdfPath = join(dir, 'mixed.pdf')
  const outDir = join(dir, 'out')
  const textPage = 'This page has enough selectable text to skip optical character recognition.'
  writeFileSync(pdfPath, buildMinimalPdf([textPage, '']))

  const result = await parsePdf({ pdfPath, outDir })

  assert.equal(result.pageCount, 2)
  assert.equal(result.pages[0].imagePath, null)
  assert.match(result.pages[0].text, /selectable text/)

  const scannedImage = result.pages[1].imagePath
  assert.ok(scannedImage, 'blank page should produce a rendered PNG path')
  assert.equal(existsSync(scannedImage), true)
  assert.deepEqual(readFileSync(scannedImage).subarray(0, 8), PNG_MAGIC)
})

test('rejects missing and corrupt PDF inputs with a parse error', async () => {
  const dir = makeTempDir()
  const outDir = join(dir, 'out')

  await assert.rejects(() => parsePdf({ pdfPath: join(dir, 'missing.pdf'), outDir }), /PDF 解析失败/)

  const corruptPath = join(dir, 'corrupt.pdf')
  writeFileSync(corruptPath, 'not a valid pdf file')
  await assert.rejects(() => parsePdf({ pdfPath: corruptPath, outDir }), /PDF 解析失败/)
})
