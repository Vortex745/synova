// 受控 UI 块：共享类型与纯函数（渲染层与主进程共用，不依赖 zod / node 模块）。
// 模型在 Markdown 里用 ```ui 围栏输出受限 JSX；主进程解析成 JSON IR 并校验，渲染层只渲染固定组件。

import type { UiAction, UiDerivedDecl, UiExpr, UiProp, UiStateDecl } from './ui-expr.ts'

export { isUiExprBox } from './ui-expr.ts'
export type { UiAction, UiDerivedDecl, UiExpr, UiExprBox, UiJsonValue, UiProp, UiStateDecl } from './ui-expr.ts'

export const UI_COMPONENT_NAMES = [
  'Stack',
  'Grid',
  'Card',
  'Text',
  'Stat',
  'Badge',
  'Divider',
  'Table',
  'BarChart',
  'Progress',
  'Slider',
  'Button',
  'Checkbox',
  'Tabs',
  'Callout',
] as const

export type UiComponentName = (typeof UI_COMPONENT_NAMES)[number]

export interface UiStackNode {
  type: 'Stack'
  props?: {
    direction?: 'vertical' | 'horizontal'
    gap?: 'sm' | 'md' | 'lg'
    align?: 'start' | 'center' | 'end' | 'stretch'
    justify?: 'start' | 'between' | 'end'
  }
  children?: UiNode[]
}

export interface UiGridNode {
  type: 'Grid'
  props?: {
    columns?: 2 | 3 | 4
    gap?: 'sm' | 'md' | 'lg'
  }
  children?: UiNode[]
}

export interface UiCardNode {
  type: 'Card'
  props?: {
    title?: UiProp<string>
    subtitle?: UiProp<string>
  }
  children?: UiNode[]
}

export interface UiTextNode {
  type: 'Text'
  props: {
    text: UiProp<string>
    variant?: 'title' | 'body' | 'caption'
    tone?: UiProp<'default' | 'muted' | 'ok' | 'warn'>
  }
}

export interface UiStatNode {
  type: 'Stat'
  props: {
    label: UiProp<string>
    value: UiProp<string | number>
    hint?: UiProp<string>
    tone?: UiProp<'default' | 'ok' | 'warn'>
  }
}

export interface UiBadgeNode {
  type: 'Badge'
  props: {
    text: UiProp<string>
    tone?: UiProp<'default' | 'info' | 'ok' | 'warn'>
  }
}

export interface UiDividerNode {
  type: 'Divider'
  props?: {
    label?: UiProp<string>
  }
}

export interface UiTableNode {
  type: 'Table'
  props: {
    columns: UiProp<string[]>
    rows: UiProp<(string | number)[][]>
    caption?: UiProp<string>
  }
}

export interface UiBarChartNode {
  type: 'BarChart'
  props: {
    data: UiProp<{ label: string; value: number }[]>
    title?: UiProp<string>
    unit?: UiProp<string>
  }
}

export interface UiProgressNode {
  type: 'Progress'
  props: {
    value: UiProp<number>
    max?: UiProp<number>
    label?: UiProp<string>
    hint?: UiProp<string>
    tone?: UiProp<'default' | 'ok' | 'warn'>
  }
}

export interface UiSliderNode {
  type: 'Slider'
  props: {
    id?: string
    label: UiProp<string>
    min: UiProp<number>
    max: UiProp<number>
    step?: UiProp<number>
    value: UiProp<number>
    unit?: UiProp<string>
    onChange?: UiAction
  }
}

export interface UiButtonNode {
  type: 'Button'
  props: {
    label: UiProp<string>
    variant?: 'primary' | 'secondary' | 'ghost'
    disabled?: UiProp<boolean>
    onClick?: UiAction
  }
}

export interface UiCheckboxNode {
  type: 'Checkbox'
  props: {
    id?: string
    label: UiProp<string>
    checked: UiProp<boolean>
    hint?: UiProp<string>
    onChange?: UiAction
  }
}

export interface UiTabsNode {
  type: 'Tabs'
  props: {
    id?: string
    value: UiProp<string>
    options: UiProp<{ label: string; value: string }[]>
    onChange?: UiAction
  }
}

export interface UiCalloutNode {
  type: 'Callout'
  props: {
    text: UiProp<string>
    tone?: UiProp<'info' | 'ok' | 'warn'>
    title?: UiProp<string>
  }
}

export interface UiConditionalNode {
  type: 'Conditional'
  test: UiExpr
  consequent: UiNode | null
  alternate: UiNode | null
}

export interface UiRepeatNode {
  type: 'Repeat'
  items: UiExpr
  itemParam: string
  indexParam?: string
  template: UiNode
}

export type UiNode =
  | UiStackNode
  | UiGridNode
  | UiCardNode
  | UiTextNode
  | UiStatNode
  | UiBadgeNode
  | UiDividerNode
  | UiTableNode
  | UiBarChartNode
  | UiProgressNode
  | UiSliderNode
  | UiButtonNode
  | UiCheckboxNode
  | UiTabsNode
  | UiCalloutNode
  | UiConditionalNode
  | UiRepeatNode

export type UiBlockResult =
  | { blockIndex: number; status: 'streaming'; tree: UiNode; state?: UiStateDecl[]; derived?: UiDerivedDecl[] }
  | { blockIndex: number; status: 'ready'; tree: UiNode; state?: UiStateDecl[]; derived?: UiDerivedDecl[] }
  | { blockIndex: number; status: 'error'; error: string }

export interface UiLimits {
  maxChildren: number
  maxTableRows: number
  maxTableColumns: number
  maxBars: number
  maxSourceChars: number
  maxStateVars: number
  maxDerivedVars: number
  maxTabOptions: number
  maxDepth: number
}

export const UI_LIMITS: UiLimits = {
  maxChildren: 20,
  maxTableRows: 50,
  maxTableColumns: 12,
  maxBars: 24,
  maxSourceChars: 20000,
  maxStateVars: 16,
  maxDerivedVars: 24,
  maxTabOptions: 8,
  maxDepth: 12,
}

export interface UiFence {
  index: number
  source: string
  closed: boolean
  start: number
  end: number
}

interface LineInfo {
  text: string
  start: number
  end: number
}

function scanLines(content: string): LineInfo[] {
  const lines: LineInfo[] = []
  let pos = 0
  while (pos < content.length) {
    const nl = content.indexOf('\n', pos)
    if (nl === -1) {
      let end = content.length
      if (end > pos && content[end - 1] === '\r') end -= 1
      lines.push({ text: content.slice(pos, end), start: pos, end })
      break
    }
    let end = nl
    if (end > pos && content[end - 1] === '\r') end -= 1
    lines.push({ text: content.slice(pos, end), start: pos, end })
    pos = nl + 1
  }
  return lines
}

const UI_OPEN = /^\s*(`{3,})\s*ui\s*$/i
const ANY_FENCE_OPEN = /^\s*(`{3,}|~{3,})/
const BACKTICK_CLOSE = /^\s*(`{3,})\s*$/
const TILDE_CLOSE = /^\s*(~{3,})\s*$/

// 按行扫描 ```ui 围栏：opening 允许前导空白、3 个以上反引号、大小写 ui、尾随空白；
// closing 为至少同样多反引号且只有空白。非 ui 代码围栏整体跳过（围栏内的 ```ui 行不算）。
// source 是围栏内文本（不含 opening/closing 行）；start 是 opening 行起始偏移，
// end 是 closing 行结束偏移（含 closing 行，不含其后换行）；未闭合时 closed=false，end=content.length。
export function findUiFences(content: string): UiFence[] {
  if (!content.includes('`')) return []
  const lines = scanLines(content)
  const fences: UiFence[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const open = UI_OPEN.exec(line.text)
    if (!open) {
      const anyOpen = ANY_FENCE_OPEN.exec(line.text)
      if (anyOpen) {
        const marker = anyOpen[1]![0]!
        const count = anyOpen[1]!.length
        const closePattern = marker === '`' ? BACKTICK_CLOSE : TILDE_CLOSE
        i += 1
        while (i < lines.length) {
          const close = closePattern.exec(lines[i]!.text)
          i += 1
          if (close && close[1]!.length >= count) break
        }
        continue
      }
      i += 1
      continue
    }
    const tickCount = open[1]!.length
    const start = line.start
    const sourceLines: string[] = []
    let j = i + 1
    let closed = false
    let end = content.length
    while (j < lines.length) {
      const close = BACKTICK_CLOSE.exec(lines[j]!.text)
      if (close && close[1]!.length >= tickCount) {
        closed = true
        end = lines[j]!.end
        break
      }
      sourceLines.push(lines[j]!.text)
      j += 1
    }
    fences.push({ index: fences.length, source: sourceLines.join('\n'), closed, start, end })
    i = closed ? j + 1 : lines.length
  }
  return fences
}

// 把第 N 个 ```ui opening 行改成 ```ui-N（保持行数，保留前导空白/反引号数量与尾随空白），
// 供渲染层把围栏映射到 blockIndex。
export function rewriteUiFences(content: string): string {
  if (!content.includes('`')) return content
  const fences = findUiFences(content)
  if (fences.length === 0) return content
  const lines = scanLines(content)
  const indexByStart = new Map(fences.map((fence) => [fence.start, fence.index]))
  let out = ''
  let cursor = 0
  for (const line of lines) {
    const index = indexByStart.get(line.start)
    if (index === undefined) continue
    const rewritten = line.text.replace(/^(\s*`{3,}\s*)ui(\s*)$/i, `$1ui-${index}$2`)
    out += content.slice(cursor, line.start) + rewritten
    cursor = line.end
  }
  return out + content.slice(cursor)
}

// 流式显示改写：已闭合围栏改写为 ```ui-N；若存在未闭合 ui 围栏（索引 N），
// 用闭合空占位槽 ```ui-N\n``` 替换，绝不泄露未闭合围栏里的半截 JSX 源码。
export function prepareStreamingUiDisplay(content: string): string {
  if (!content.includes('`')) return content
  const open = findUiFences(content).find((fence) => !fence.closed)
  if (!open) return rewriteUiFences(content)
  const before = rewriteUiFences(content.slice(0, open.start))
  return `${before}\`\`\`ui-${open.index}\n\`\`\``
}

// 移除所有 ui 围栏（含未闭合到末尾），保留其余 Markdown；压缩 3 个以上连续换行为 2 个并 trim。
// 用于复制/朗读与关闭开关时隐藏旧 UI 块。
export function extractVisibleText(content: string): string {
  const fences = findUiFences(content)
  let out = ''
  let cursor = 0
  for (const fence of fences) {
    out += content.slice(cursor, fence.start)
    cursor = fence.end
  }
  out += content.slice(cursor)
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

export function uiBlockKey(messageId: string, blockIndex: number): string {
  return `${messageId}:${blockIndex}`
}
