import { parseMarkdownIntoBlocks } from 'streamdown'
import { hasHan, partsOf } from '@/lib/budoux'
import {
  segmentStreamUnits,
  splitGraphemes,
  wordGroupRanges,
  type StreamChar,
  type StreamEffect,
  type StreamUnit,
} from '@/lib/stream-text'

interface Position {
  start?: { offset?: number }
  end?: { offset?: number }
}

interface HastText {
  type: 'text'
  value: string
  position?: Position
}

interface HastElement {
  type: 'element'
  tagName: string
  properties?: Record<string, unknown>
  children?: HastNode[]
  position?: Position
}

type HastNode = HastText | HastElement | { type: 'root'; children?: HastNode[] }

interface ParentNode {
  children?: HastNode[]
}

interface TextRecord {
  node: HastText
  parent: ParentNode
  graphemes: { value: string; index: number }[]
  charStart: number
  heading: boolean
}

function wbrElement(): HastElement {
  return { type: 'element', tagName: 'wbr', properties: {}, children: [] }
}

function spanElement(properties: Record<string, unknown>, children: HastNode[]): HastElement {
  return { type: 'element', tagName: 'span', properties, children }
}

function isLetterLevel(effect: StreamEffect, unit: StreamUnit): boolean {
  return effect === 'soft-edge' || effect === 'decode' || effect === 'pixel-trail' || unit === 'letter'
}

// 把每个文本节点按单位拆成 span（携带块内源偏移），单位边界跨行内格式时共享同一个 data-stream-unit。
// 作为 [plugin, options] 传入，Streamdown 的处理器缓存键会带上 options，切单位/效果不会复用旧处理器。
export interface StreamUnitsOptions {
  effect: StreamEffect
  unit: StreamUnit
}

export function streamUnitsPlugin(options: StreamUnitsOptions) {
  const { effect, unit } = options
  const letters = isLetterLevel(effect, unit)
  return (tree: HastNode) => {
    const records: TextRecord[] = []
    const chars: StreamChar[] = []

    const visit = (node: HastNode, parent: ParentNode, ancestors: HastElement[]) => {
      if (node.type === 'element') {
        if (node.tagName === 'pre') return
        const next = [...ancestors, node]
        for (const child of node.children ?? []) visit(child, node, next)
        return
      }
      if (node.type === 'text') {
        const text = node as HastText
        const start = text.position?.start?.offset
        if (typeof start !== 'number' || !text.value) return
        const inlineCode = ancestors.length > 0 && ancestors[ancestors.length - 1]!.tagName === 'code'
        const relStart = start + (inlineCode ? 1 : 0)
        const graphemes = splitGraphemes(text.value)
        const charStart = chars.length
        for (const part of graphemes) chars.push({ value: part.value, off: relStart + part.index })
        const heading = ancestors.some((a) => a.tagName === 'h1' || a.tagName === 'h2' || a.tagName === 'h3')
        records.push({ node: text, parent, graphemes, charStart, heading })
        return
      }
      const container = node as { children?: HastNode[] }
      if (container.children) {
        for (const child of container.children) visit(child, node as ParentNode, ancestors)
      }
    }

    visit(tree, tree as ParentNode, [])
    if (chars.length === 0) return

    const ranges = segmentStreamUnits(chars, unit)
    const unitOfChar: number[] = []
    const unitEnds: number[] = []
    for (let u = 0; u < ranges.length; u++) {
      const range = ranges[u]!
      unitEnds[u] = chars[range.end - 1]!.off
      for (let i = range.start; i < range.end; i++) unitOfChar[i] = u
    }
    const wordGroups = wordGroupRanges(chars)
    const wordGroupOfChar = new Map<number, number>()
    for (let g = 0; g < wordGroups.length; g++) {
      const range = wordGroups[g]!
      for (let i = range.start; i < range.end; i++) wordGroupOfChar.set(i, g)
    }

    const replacements = new Map<ParentNode, Map<HastNode, HastNode[]>>()
    for (const record of records) {
      const value = record.node.value
      const out: HastNode[] = []
      let boundaries: Set<number> | null = null
      if (record.heading && hasHan(value)) {
        const parts = partsOf(value)
        if (parts.length > 1) {
          boundaries = new Set()
          let offset = 0
          for (let i = 0; i < parts.length - 1; i++) {
            offset += parts[i]!.length
            boundaries.add(offset)
          }
        }
      }

      if (letters) {
        let wrapper: HastElement | null = null
        for (let gi = 0; gi < record.graphemes.length; gi++) {
          const grapheme = record.graphemes[gi]!
          if (boundaries?.has(grapheme.index)) {
            wrapper = null
            out.push(wbrElement())
          }
          const charIndex = record.charStart + gi
          const unitIndex = unitOfChar[charIndex]!
          const span = spanElement(
            {
              'data-stream-off': String(chars[charIndex]!.off),
              'data-stream-end': String(unitEnds[unitIndex]),
              'data-stream-unit': `u${unitIndex}`,
            },
            [{ type: 'text', value: grapheme.value }]
          )
          const group = wordGroupOfChar.get(charIndex)
          if (group !== undefined) {
            if (!wrapper) {
              wrapper = spanElement({ 'data-stream-word': '' }, [])
              out.push(wrapper)
            }
            wrapper.children!.push(span)
          } else {
            wrapper = null
            out.push(span)
          }
        }
      } else {
        let current: HastElement | null = null
        let currentUnit = -1
        const flush = () => {
          if (current) out.push(current)
          current = null
          currentUnit = -1
        }
        for (let gi = 0; gi < record.graphemes.length; gi++) {
          const grapheme = record.graphemes[gi]!
          if (boundaries?.has(grapheme.index)) {
            flush()
            out.push(wbrElement())
          }
          const charIndex = record.charStart + gi
          const unitIndex = unitOfChar[charIndex]!
          if (!current || unitIndex !== currentUnit) {
            flush()
            current = spanElement(
              {
                'data-stream-off': String(chars[charIndex]!.off),
                'data-stream-end': String(unitEnds[unitIndex]),
                'data-stream-unit': `u${unitIndex}`,
              },
              [{ type: 'text', value: grapheme.value }]
            )
            currentUnit = unitIndex
          } else {
            const last = current.children![current.children!.length - 1]
            if (last && last.type === 'text') (last as HastText).value += grapheme.value
            else current.children!.push({ type: 'text', value: grapheme.value })
          }
        }
        flush()
      }

      let parentMap = replacements.get(record.parent)
      if (!parentMap) {
        parentMap = new Map()
        replacements.set(record.parent, parentMap)
      }
      parentMap.set(record.node, out)
    }

    for (const [parent, map] of replacements) {
      parent.children = (parent.children ?? []).flatMap((child) => map.get(child) ?? [child])
    }
  }
}

export function computeBlockOffsets(display: string): number[] {
  const blocks = parseMarkdownIntoBlocks(display)
  const offsets: number[] = []
  let cursor = 0
  for (const block of blocks) {
    const found = block.length > 0 ? display.indexOf(block, cursor) : -1
    const offset = found >= 0 ? found : cursor
    offsets.push(offset)
    cursor = offset + block.length
  }
  return offsets
}

const TABLE_ROW = /^\s*\|/
const DELIMITER_ROW = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/

function isDelimiterRow(line: string): boolean {
  return line.includes('-') && DELIMITER_ROW.test(line)
}

function cellCount(line: string): number {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return Math.max(1, trimmed.split('|').length)
}

function syntheticDelimiter(count: number): string {
  return `| ${Array.from({ length: count }, () => '---').join(' | ')} |`
}

// 流式 Markdown 的进行中规则：隐藏半截标记；代码块由 PreBlock 等到首行完整；表头完整即合成分隔行成表。
export function prepareStreamingMarkdown(content: string): string {
  if (!content) return content
  const lines = content.split('\n')
  let fence: string | null = null
  let fenceLine = -1
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(/^\s*(```+|~~~+)/)
    if (!match) continue
    const marker = match[1]![0]!
    if (!fence) {
      fence = marker
      fenceLine = i
    } else if (marker === fence) {
      fence = null
      fenceLine = -1
    }
  }
  if (fence) {
    // 围栏开头还没换行：整行先藏起来，避免 ``` 裸露
    if (fenceLine === lines.length - 1) return lines.slice(0, fenceLine).join('\n')
    return content
  }

  let result = content.replace(/(^|[\s([{])(\*{1,2}|_{1,2}|`{1,2}|~{2})$/, '$1')
  const endsWithNewline = result.endsWith('\n')
  const tableLines = result.split('\n')
  const lastIdx = endsWithNewline ? tableLines.length - 2 : tableLines.length - 1
  if (lastIdx < 0) return result
  const lastLine = tableLines[lastIdx]!
  if (!endsWithNewline) {
    if (isDelimiterRow(lastLine) && lastIdx > 0 && TABLE_ROW.test(tableLines[lastIdx - 1]!)) {
      const header = tableLines[lastIdx - 1]!
      const out = [...tableLines.slice(0, lastIdx - 1), header, syntheticDelimiter(cellCount(header)), '']
      return out.join('\n')
    }
    if (TABLE_ROW.test(lastLine)) {
      const prev = tableLines.slice(0, lastIdx)
      return prev.length > 0 ? `${prev.join('\n')}\n` : ''
    }
  } else if (TABLE_ROW.test(lastLine) && !isDelimiterRow(lastLine)) {
    result += `${syntheticDelimiter(cellCount(lastLine))}\n`
  }
  return result
}
