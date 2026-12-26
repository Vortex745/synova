import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import * as mupdf from 'mupdf'
import { OCR_MIN_TEXT_CHARS } from './config.ts'

const DEFAULT_DPI = 150
const PDF_POINTS_PER_INCH = 72
const TEXT_PAGE_YIELD_INTERVAL = 16

export interface ParsedPage {
  index: number
  imagePath: string | null
  text: string
}

export interface ParseResult {
  pageCount: number
  pages: ParsedPage[]
}

export interface ParsePdfOptions {
  pdfPath: string
  outDir: string
  dpi?: number
  ocrMinTextChars?: number
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveImmediate) => {
    setImmediate(resolveImmediate)
  })
}

// 用官方 MuPDF WASM 在主进程内直接解析 PDF，零外部 Python 依赖。
// 仅当页面文本层不足 ocrMinTextChars 时才渲染 PNG 落盘，避免纯文本 PDF 浪费渲染与磁盘开销。
export async function parsePdf(opts: ParsePdfOptions): Promise<ParseResult> {
  const dpi = opts.dpi ?? DEFAULT_DPI
  const ocrMinTextChars = opts.ocrMinTextChars ?? OCR_MIN_TEXT_CHARS
  const scale = dpi / PDF_POINTS_PER_INCH
  const matrix = mupdf.Matrix.scale(scale, scale)

  let doc: mupdf.Document | null = null
  try {
    const data = await readFile(opts.pdfPath)
    doc = mupdf.Document.openDocument(data, 'application/pdf')
    if (doc.needsPassword()) {
      throw new Error('PDF 已加密，需要密码才能解析')
    }

    const pageCount = doc.countPages()
    const pages: ParsedPage[] = []
    let outDirReady = false

    for (let index = 0; index < pageCount; index++) {
      const page = doc.loadPage(index)
      let renderedImage = false
      try {
        const structuredText = page.toStructuredText('')
        let text: string
        try {
          text = structuredText.asText()
        } finally {
          structuredText.destroy()
        }

        let imagePath: string | null = null
        if (text.length < ocrMinTextChars) {
          if (!outDirReady) {
            await mkdir(opts.outDir, { recursive: true })
            outDirReady = true
          }
          const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true)
          let png: Uint8Array
          try {
            png = pixmap.asPNG()
          } finally {
            pixmap.destroy()
          }
          imagePath = resolve(opts.outDir, `page-${index}.png`)
          await writeFile(imagePath, png)
          renderedImage = true
        }

        pages.push({ index, imagePath, text })
      } finally {
        page.destroy()
      }

      if (renderedImage) {
        mupdf.emptyStore()
        await yieldToEventLoop()
      } else if ((index + 1) % TEXT_PAGE_YIELD_INTERVAL === 0) {
        await yieldToEventLoop()
      }
    }

    return { pageCount, pages }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`PDF 解析失败: ${detail}`, { cause: err })
  } finally {
    doc?.destroy()
    mupdf.emptyStore()
  }
}
