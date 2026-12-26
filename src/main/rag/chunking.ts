import { WINDOW_CHARS, WINDOW_OVERLAP } from './config.ts'

export interface TextWindow {
  heading: string
  content: string
}

interface HeadingMark {
  start: number
  heading: string
}

const HEADING_LINE = /^#{1,6}\s/

// RAW-RAG 的 build 步：整篇原文摊成一条流，按固定字符窗口滑动。
// 标题只作为元数据跟着窗口走，不进入正文；跨页、跨段都允许，避免每段末尾产生短窗。
export function splitWindows(
  pageTexts: string[],
  size: number = WINDOW_CHARS,
  overlap: number = WINDOW_OVERLAP
): TextWindow[] {
  if (size <= 0) throw new Error('window size must be positive')
  if (overlap < 0 || overlap >= size) throw new Error('window overlap must be in [0, size)')

  const blocks: string[] = []
  const marks: HeadingMark[] = []
  let offset = 0
  let heading = ''

  for (const pageText of pageTexts) {
    for (const rawBlock of pageText.split(/\n\s*\n/)) {
      const block = rawBlock.trim()
      if (!block) continue
      const lines = block.split('\n')
      if (HEADING_LINE.test(lines[0])) {
        heading = lines[0].replace(/^#+\s*/, '').trim()
        marks.push({ start: offset, heading })
        const rest = lines.slice(1).join('\n').trim()
        if (!rest) continue
        blocks.push(rest)
        offset += rest.length + 2
        continue
      }
      marks.push({ start: offset, heading })
      blocks.push(block)
      offset += block.length + 2
    }
  }
  if (blocks.length === 0) return []

  const stream = blocks.join('\n\n')
  const windows: TextWindow[] = []
  const step = size - overlap
  let lastEnd = 0

  for (let start = 0; start < stream.length; start += step) {
    const end = Math.min(stream.length, start + size)
    // 尾部完全被上一窗覆盖时结束，不再产出重复的小窗
    if (end <= lastEnd) break
    const content = stream.slice(start, end).trim()
    if (content) windows.push({ heading: headingAt(marks, start), content })
    lastEnd = end
    if (end === stream.length) break
  }
  return windows
}

function headingAt(marks: HeadingMark[], start: number): string {
  let heading = ''
  for (const mark of marks) {
    if (mark.start > start) break
    heading = mark.heading
  }
  return heading
}
