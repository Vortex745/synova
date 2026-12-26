// 受控 UI 块编译器：@babel/parser 把 ```ui 围栏里的受限 React JSX（含 useState / 派生变量 / 表达式 / 动作）
// 编译为纯 JSON IR，再用 Zod 校验。模型代码绝不执行：所有求值均走共享白名单解释器。
import { parse } from '@babel/parser'
import { z } from 'zod'
import type { ChatUiEvent } from '../../shared/protocol.ts'
import {
  findUiFences,
  isUiExprBox,
  UI_COMPONENT_NAMES,
  UI_LIMITS,
  type UiAction,
  type UiBlockResult,
  type UiDerivedDecl,
  type UiExpr,
  type UiJsonValue,
  type UiNode,
  type UiStateDecl,
} from '../../shared/ui-blocks.ts'
import {
  createEvalBudget,
  evaluateUiExpr,
  evaluateUiScope,
  UI_BANNED_KEYS,
  type UiArrayOp,
  type UiBinaryOp,
  type UiCallTarget,
  type UiSafeMethod,
} from '../../shared/ui-expr.ts'

interface AstNode {
  type: string
  [key: string]: unknown
}

interface JsxElementNode extends AstNode {
  openingElement: {
    name: AstNode
    attributes: AstNode[]
  }
  children: AstNode[]
}

interface JsxAttributeNode extends AstNode {
  name?: AstNode
  value?: AstNode | null
}

interface CompileContext {
  scope: Set<string>
  setters: Map<string, string>
  renames: Map<string, string>
}

export type UiCompileResult =
  | { status: 'ready'; tree: UiNode; state?: UiStateDecl[]; derived?: UiDerivedDecl[] }
  | { status: 'error'; error: string }

export type UiPartialCompileResult = {
  status: 'streaming'
  tree: UiNode
  state?: UiStateDecl[]
  derived?: UiDerivedDecl[]
}

const COMPONENT_SET = new Set<string>(UI_COMPONENT_NAMES)
const TEXT_CHILDREN_PROP: Record<string, 'text' | 'label'> = {
  Text: 'text',
  Badge: 'text',
  Callout: 'text',
  Button: 'label',
}
const ONCLICK_COMPONENTS = new Set<string>(['Button'])
const ONCHANGE_COMPONENTS = new Set<string>(['Slider', 'Checkbox', 'Tabs'])

const RESERVED_NAMES = new Set<string>([
  'Math',
  'Number',
  'String',
  'Boolean',
  'useState',
  'React',
  'Infinity',
  'NaN',
  'undefined',
  'window',
  'document',
  'globalThis',
  'process',
  'require',
  'eval',
  'Function',
])

const BINARY_OPS = new Set<string>(['+', '-', '*', '/', '%', '===', '!==', '==', '!=', '<', '<=', '>', '>='])
const LOGICAL_OPS = new Set<string>(['&&', '||', '??'])
const GLOBAL_CALL_TARGETS = new Set<string>(['Number', 'String', 'Boolean'])
const MATH_CALL_TARGETS = new Set<string>([
  'Math.round',
  'Math.floor',
  'Math.ceil',
  'Math.abs',
  'Math.min',
  'Math.max',
  'Math.pow',
  'Math.sqrt',
  'Math.sin',
  'Math.cos',
  'Math.trunc',
])
const SAFE_METHODS = new Set<string>(['toFixed', 'trim', 'toLowerCase', 'toUpperCase', 'includes', 'slice', 'join'])
const ARRAY_OPS = new Set<string>(['map', 'filter', 'find', 'some', 'every'])

const CONTINUATION_TOKENS = new Set<string>([
  '=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '?',
  ':',
  ',',
  '.',
  '&',
  '|',
  '!',
  '<',
  '>',
  '=>',
  '&&',
  '||',
  '??',
  'const',
  'let',
  'var',
  'return',
])

const MAX_BATCH_ACTIONS = 8
const MAX_JSON_DEPTH = 16

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message: string): never {
  throw new Error(message)
}

// ---- Zod 边界校验（覆盖全部 15 组件 + Conditional / Repeat）----

const finiteNumber = z.number().finite()

const uiExprSchema = z.custom<UiExpr>((value) => isRecord(value) && typeof value.kind === 'string', {
  message: '无效的表达式结构',
})

const uiExprBoxSchema = z.strictObject({
  $expr: uiExprSchema,
})

function uiProp<T extends z.ZodType>(schema: T) {
  return z.union([schema, uiExprBoxSchema])
}

const uiActionSchema: z.ZodType<UiAction> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('set'),
      target: z.string().min(1),
      value: uiExprSchema,
      valueParam: z.string().min(1).optional(),
    }),
    z.strictObject({
      kind: z.literal('batch'),
      actions: z.array(uiActionSchema).min(1).max(MAX_BATCH_ACTIONS),
    }),
  ])
)

const tablePropsSchema = z
  .strictObject({
    columns: uiProp(z.array(z.string()).max(UI_LIMITS.maxTableColumns)),
    rows: uiProp(z.array(z.array(z.union([z.string(), finiteNumber]))).max(UI_LIMITS.maxTableRows)),
    caption: uiProp(z.string()).optional(),
  })
  .superRefine((value, ctx) => {
    const { columns, rows } = value
    if (!isUiExprBox(columns) && !isUiExprBox(rows)) {
      if (rows.some((row) => row.length !== columns.length)) {
        ctx.addIssue({ code: 'custom', message: '每行单元格数量必须与列数一致' })
      }
    }
  })

const sliderPropsSchema = z
  .strictObject({
    id: z.string().min(1).optional(),
    label: uiProp(z.string()),
    min: uiProp(finiteNumber),
    max: uiProp(finiteNumber),
    step: uiProp(finiteNumber.positive()).optional(),
    value: uiProp(finiteNumber),
    unit: uiProp(z.string()).optional(),
    onChange: uiActionSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!isUiExprBox(value.min) && !isUiExprBox(value.max)) {
      if (value.min > value.max) ctx.addIssue({ code: 'custom', message: 'min 不能大于 max' })
      if (!isUiExprBox(value.value) && (value.value < value.min || value.value > value.max)) {
        ctx.addIssue({ code: 'custom', message: 'value 必须在 min 与 max 之间' })
      }
    }
  })

const uiNodeSchema: z.ZodType<UiNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('Stack'),
      props: z
        .strictObject({
          direction: z.enum(['vertical', 'horizontal']).optional(),
          gap: z.enum(['sm', 'md', 'lg']).optional(),
          align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
          justify: z.enum(['start', 'between', 'end']).optional(),
        })
        .optional(),
      children: z.array(uiNodeSchema).max(UI_LIMITS.maxChildren).optional(),
    }),
    z.strictObject({
      type: z.literal('Grid'),
      props: z
        .strictObject({
          columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
          gap: z.enum(['sm', 'md', 'lg']).optional(),
        })
        .optional(),
      children: z.array(uiNodeSchema).max(UI_LIMITS.maxChildren).optional(),
    }),
    z.strictObject({
      type: z.literal('Card'),
      props: z
        .strictObject({
          title: uiProp(z.string()).optional(),
          subtitle: uiProp(z.string()).optional(),
        })
        .optional(),
      children: z.array(uiNodeSchema).max(UI_LIMITS.maxChildren).optional(),
    }),
    z.strictObject({
      type: z.literal('Text'),
      props: z.strictObject({
        text: uiProp(z.string()),
        variant: z.enum(['title', 'body', 'caption']).optional(),
        tone: uiProp(z.enum(['default', 'muted', 'ok', 'warn'])).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Stat'),
      props: z.strictObject({
        label: uiProp(z.string()),
        value: uiProp(z.union([z.string(), finiteNumber])),
        hint: uiProp(z.string()).optional(),
        tone: uiProp(z.enum(['default', 'ok', 'warn'])).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Badge'),
      props: z.strictObject({
        text: uiProp(z.string()),
        tone: uiProp(z.enum(['default', 'info', 'ok', 'warn'])).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Divider'),
      props: z
        .strictObject({
          label: uiProp(z.string()).optional(),
        })
        .optional(),
    }),
    z.strictObject({
      type: z.literal('Table'),
      props: tablePropsSchema,
    }),
    z.strictObject({
      type: z.literal('BarChart'),
      props: z.strictObject({
        data: uiProp(z.array(z.strictObject({ label: z.string(), value: finiteNumber })).max(UI_LIMITS.maxBars)),
        title: uiProp(z.string()).optional(),
        unit: uiProp(z.string()).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Progress'),
      props: z.strictObject({
        value: uiProp(finiteNumber),
        max: uiProp(finiteNumber.positive()).optional(),
        label: uiProp(z.string()).optional(),
        hint: uiProp(z.string()).optional(),
        tone: uiProp(z.enum(['default', 'ok', 'warn'])).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Slider'),
      props: sliderPropsSchema,
    }),
    z.strictObject({
      type: z.literal('Button'),
      props: z.strictObject({
        label: uiProp(z.string()),
        variant: z.enum(['primary', 'secondary', 'ghost']).optional(),
        disabled: uiProp(z.boolean()).optional(),
        onClick: uiActionSchema.optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Checkbox'),
      props: z.strictObject({
        id: z.string().min(1).optional(),
        label: uiProp(z.string()),
        checked: uiProp(z.boolean()),
        hint: uiProp(z.string()).optional(),
        onChange: uiActionSchema.optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Tabs'),
      props: z.strictObject({
        id: z.string().min(1).optional(),
        value: uiProp(z.string()),
        options: uiProp(
          z
            .array(z.strictObject({ label: z.string(), value: z.string() }))
            .min(1)
            .max(UI_LIMITS.maxTabOptions)
        ),
        onChange: uiActionSchema.optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Callout'),
      props: z.strictObject({
        text: uiProp(z.string()),
        tone: uiProp(z.enum(['info', 'ok', 'warn'])).optional(),
        title: uiProp(z.string()).optional(),
      }),
    }),
    z.strictObject({
      type: z.literal('Conditional'),
      test: uiExprSchema,
      consequent: uiNodeSchema.nullable(),
      alternate: uiNodeSchema.nullable(),
    }),
    z.strictObject({
      type: z.literal('Repeat'),
      items: uiExprSchema,
      itemParam: z.string().min(1),
      indexParam: z.string().min(1).optional(),
      template: uiNodeSchema,
    }),
  ])
)

// ---- 源码扫描工具（ASI 切分与流式 JSX 自动闭合共用）----

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_$]/.test(ch)
}

function isIdentPart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function isJsxTagStartChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_>]/.test(ch)
}

function skipQuotedString(source: string, start: number, quote: string): number {
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    if (ch === '\n' || ch === '\r') return -1
    i += 1
  }
  return -1
}

function skipComment(source: string, start: number): number {
  if (source[start] !== '/') return start
  const next = source[start + 1]
  if (next === '/') {
    const nl = source.indexOf('\n', start + 2)
    return nl === -1 ? source.length : nl
  }
  if (next === '*') {
    const end = source.indexOf('*/', start + 2)
    return end === -1 ? -1 : end + 2
  }
  return start
}

function skipTemplateLiteral(source: string, start: number): number {
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    if (ch === '$' && source[i + 1] === '{') {
      const end = skipBalancedBraces(source, i + 1)
      if (end === -1) return -1
      i = end
      continue
    }
    i += 1
  }
  return -1
}

function skipBalancedBraces(source: string, start: number): number {
  if (source[start] !== '{') return -1
  let depth = 1
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]!
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(source, i, ch)
      if (end === -1) return -1
      i = end
      continue
    }
    if (ch === '`') {
      const end = skipTemplateLiteral(source, i)
      if (end === -1) return -1
      i = end
      continue
    }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const end = skipComment(source, i)
      if (end === -1) return -1
      i = end
      continue
    }
    if (ch === '{') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      i += 1
      if (depth === 0) return i
      continue
    }
    i += 1
  }
  return -1
}

// 定位顶层根 JSX 起始位置（跳过前导 const 声明与注释）；未出现根 JSX 返回 -1。
function findJsxRootStart(source: string): number {
  let paren = 0
  let bracket = 0
  let brace = 0
  let atLineStart = true
  let lastToken = ''
  let i = 0

  while (i < source.length) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '\n') {
      atLineStart = true
      i += 1
      continue
    }
    if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const end = skipComment(source, i)
      if (end === -1) return -1
      i = end
      continue
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(source, i, ch)
      if (end === -1) return -1
      lastToken = 'lit'
      atLineStart = false
      i = end
      continue
    }
    if (ch === '`') {
      const end = skipTemplateLiteral(source, i)
      if (end === -1) return -1
      lastToken = 'lit'
      atLineStart = false
      i = end
      continue
    }

    if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === '<' && isJsxTagStartChar(source[i + 1])) {
        const canStartStmt =
          lastToken === '' || lastToken === ';' || (atLineStart && !CONTINUATION_TOKENS.has(lastToken))
        if (canStartStmt) return i
      }
      if (
        ch === '(' &&
        (lastToken === '' || lastToken === ';' || (atLineStart && !CONTINUATION_TOKENS.has(lastToken)))
      ) {
        let j = i + 1
        while (j < source.length && /\s/.test(source[j]!)) j += 1
        if (source[j] === '<' && isJsxTagStartChar(source[j + 1])) return i
      }
    }

    atLineStart = false
    if (ch === '(') {
      paren += 1
      lastToken = '('
      i += 1
      continue
    }
    if (ch === ')') {
      paren = Math.max(0, paren - 1)
      lastToken = ')'
      i += 1
      continue
    }
    if (ch === '[') {
      bracket += 1
      lastToken = '['
      i += 1
      continue
    }
    if (ch === ']') {
      bracket = Math.max(0, bracket - 1)
      lastToken = ']'
      i += 1
      continue
    }
    if (ch === '{') {
      brace += 1
      lastToken = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      brace = Math.max(0, brace - 1)
      lastToken = '}'
      i += 1
      continue
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < source.length && isIdentPart(source[j])) j += 1
      lastToken = source.slice(i, j)
      i = j
      continue
    }
    const two = source.slice(i, i + 2)
    if (two === '=>' || two === '&&' || two === '||' || two === '??') {
      lastToken = two
      i += 2
      continue
    }
    lastToken = ch
    i += 1
  }
  return -1
}

// 在无分号的前导 const 声明与根 JSX 之间插入 ';'，防止 JS ASI 把 `<Tag>` 误解为小于号。
function preprocessUiSource(source: string): { code: string; jsxStart: number } {
  const jsxStart = findJsxRootStart(source)
  if (jsxStart <= 0) return { code: source, jsxStart }
  let prev = jsxStart - 1
  while (prev >= 0 && /\s/.test(source[prev]!)) prev -= 1
  if (prev < 0 || source[prev] === ';') return { code: source, jsxStart }
  return { code: `${source.slice(0, jsxStart)};${source.slice(jsxStart)}`, jsxStart }
}

interface ScannedOpeningTag {
  end: number
  selfClosing: boolean
  hasTextProp: boolean
}

function scanJsxOpeningTag(source: string, tagEnd: number, textPropName: string | undefined): ScannedOpeningTag | null {
  let i = tagEnd
  let hasTextProp = false
  while (i < source.length) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '>') {
      return { end: i + 2, selfClosing: true, hasTextProp }
    }
    if (ch === '>') {
      return { end: i + 1, selfClosing: false, hasTextProp }
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(source, i, ch)
      if (end === -1) return null
      i = end
      continue
    }
    if (ch === '`') {
      const end = skipTemplateLiteral(source, i)
      if (end === -1) return null
      i = end
      continue
    }
    if (ch === '{') {
      const end = skipBalancedBraces(source, i)
      if (end === -1) return null
      i = end
      continue
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < source.length && isIdentPart(source[j])) j += 1
      const ident = source.slice(i, j)
      if (textPropName && ident === textPropName) {
        let k = j
        while (k < source.length && /\s/.test(source[k]!)) k += 1
        if (source[k] === '=') hasTextProp = true
      }
      i = j
      continue
    }
    i += 1
  }
  return null
}

// 流式 JSX 自动闭合：保留已完整的声明与已完成标签/子节点，按 LIFO 顺序补全未闭合标签。
export function autoCloseUiSource(source: string): string | null {
  const jsxStart = findJsxRootStart(source)
  if (jsxStart < 0) return null

  let i = jsxStart
  let wrappedParen = false
  if (source[i] === '(') {
    wrappedParen = true
    i += 1
    while (i < source.length && /\s/.test(source[i]!)) i += 1
  }

  const stack: string[] = []
  let lastSafeEnd = -1
  let lastSafeStack: string[] = []
  let hasEnteredRoot = false
  let parenClosed = false

  const saveCheckpoint = (pos: number): void => {
    lastSafeEnd = pos
    lastSafeStack = [...stack]
  }

  while (i < source.length) {
    if (hasEnteredRoot && stack.length === 0) {
      if (wrappedParen) {
        let k = i
        while (k < source.length && /\s/.test(source[k]!)) k += 1
        if (source[k] === ')') {
          parenClosed = true
          saveCheckpoint(k + 1)
        }
      }
      break
    }

    const ch = source[i]!
    if (ch === '<') {
      if (source[i + 1] === '>') {
        stack.push('')
        hasEnteredRoot = true
        i += 2
        saveCheckpoint(i)
        continue
      }
      if (source[i + 1] === '/' && source[i + 2] === '>') {
        if (stack.length === 0 || stack[stack.length - 1] !== '') break
        stack.pop()
        i += 3
        saveCheckpoint(i)
        continue
      }
      if (source[i + 1] === '/') {
        const match = /^<\/\s*([A-Za-z_][A-Za-z0-9_]*)\s*>/.exec(source.slice(i))
        if (!match) break
        const closeName = match[1]!
        if (stack.length === 0 || stack[stack.length - 1] !== closeName) break
        stack.pop()
        i += match[0].length
        saveCheckpoint(i)
        continue
      }

      const openMatch = /^<([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i))
      if (!openMatch) break
      const tagName = openMatch[1]!
      const afterName = i + 1 + tagName.length
      if (afterName >= source.length) break
      const boundary = source[afterName]!
      if (boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) break

      const textProp = TEXT_CHILDREN_PROP[tagName]
      const scanned = scanJsxOpeningTag(source, afterName, textProp)
      if (!scanned) break
      hasEnteredRoot = true
      i = scanned.end
      if (scanned.selfClosing) {
        saveCheckpoint(i)
      } else {
        stack.push(tagName)
        if (!textProp || scanned.hasTextProp) saveCheckpoint(i)
      }
      continue
    }

    if (ch === '{') {
      if (stack.length === 0) break
      const end = skipBalancedBraces(source, i)
      if (end === -1) break
      i = end
      saveCheckpoint(i)
      continue
    }

    if (stack.length === 0) {
      if (/\s/.test(ch)) {
        i += 1
        continue
      }
      break
    }

    let j = i
    while (j < source.length && source[j] !== '<' && source[j] !== '{') j += 1
    const chunk = source.slice(i, j)
    i = j
    if (chunk.trim().length > 0) saveCheckpoint(i)
  }

  if (lastSafeEnd === -1) return null
  let closing = ''
  for (let k = lastSafeStack.length - 1; k >= 0; k -= 1) {
    const tag = lastSafeStack[k]!
    closing += tag === '' ? '</>' : `</${tag}>`
  }
  if (wrappedParen && !parenClosed) closing += ')'
  return source.slice(0, lastSafeEnd) + closing
}

// ---- 表达式编译与常量折叠 ----

function assertValidIdentifier(name: string, kindLabel: string): void {
  if (UI_BANNED_KEYS.has(name)) fail(`禁止使用保留属性名：${name}`)
  if (RESERVED_NAMES.has(name)) fail(`${kindLabel}不能使用保留名称：${name}`)
}

function toFiniteUiJson(value: unknown, depth = 0): UiJsonValue {
  if (depth > MAX_JSON_DEPTH) fail('常量数据嵌套层级过深')
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('不支持非有限数字')
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => toFiniteUiJson(item, depth + 1))
  }
  if (isRecord(value)) {
    const out: { [key: string]: UiJsonValue } = {}
    for (const key of Object.keys(value)) {
      if (UI_BANNED_KEYS.has(key)) fail(`禁止使用保留属性名：${key}`)
      out[key] = toFiniteUiJson(value[key], depth + 1)
    }
    return out
  }
  fail('表达式结果必须为合法的 JSON 值')
}

function hasFreeVar(expr: UiExpr, bound: ReadonlySet<string>): boolean {
  switch (expr.kind) {
    case 'lit':
      return false
    case 'var':
      return !bound.has(expr.name)
    case 'unary':
      return hasFreeVar(expr.arg, bound)
    case 'binary':
      return hasFreeVar(expr.left, bound) || hasFreeVar(expr.right, bound)
    case 'cond':
      return hasFreeVar(expr.test, bound) || hasFreeVar(expr.consequent, bound) || hasFreeVar(expr.alternate, bound)
    case 'template':
      return expr.parts.some((part) => typeof part !== 'string' && hasFreeVar(part, bound))
    case 'array':
      return expr.items.some((item) => hasFreeVar(item, bound))
    case 'object':
      return expr.entries.some((entry) => hasFreeVar(entry.value, bound))
    case 'member':
      return hasFreeVar(expr.object, bound) || (typeof expr.property !== 'string' && hasFreeVar(expr.property, bound))
    case 'call':
      return expr.args.some((arg) => hasFreeVar(arg, bound))
    case 'method':
      return hasFreeVar(expr.object, bound) || expr.args.some((arg) => hasFreeVar(arg, bound))
    case 'arrayOp': {
      if (hasFreeVar(expr.object, bound)) return true
      const nextBound = new Set(bound)
      nextBound.add(expr.param)
      if (expr.indexParam) nextBound.add(expr.indexParam)
      return hasFreeVar(expr.body, nextBound)
    }
    default:
      return true
  }
}

function unwrapSingleReturnBody(body: AstNode): AstNode {
  if (body.type !== 'BlockStatement') return body
  const stmts = (body.body as AstNode[]).filter((stmt) => stmt.type !== 'EmptyStatement')
  if (stmts.length !== 1 || stmts[0]!.type !== 'ReturnStatement') {
    fail('箭头函数体只允许单个表达式或单条 return 语句')
  }
  const arg = stmts[0]!.argument as AstNode | null | undefined
  if (!arg) fail('箭头函数必须返回值')
  return arg
}

function extractArrowParams(fn: AstNode, minCount: number, maxCount: number): string[] {
  if (fn.async === true || fn.generator === true) fail('不支持 async 或 generator 函数')
  const rawParams = fn.params as AstNode[]
  if (rawParams.length < minCount || rawParams.length > maxCount) {
    fail(`箭头函数参数数量不合法：需要 ${minCount}..${maxCount} 个`)
  }
  const names: string[] = []
  for (const param of rawParams) {
    if (param.type !== 'Identifier' || typeof param.name !== 'string') {
      fail('箭头函数参数只允许普通标识符')
    }
    assertValidIdentifier(param.name, '参数名')
    if (names.includes(param.name)) fail(`重复的参数名：${param.name}`)
    names.push(param.name)
  }
  return names
}

function compileExpr(expr: AstNode, scope: ReadonlySet<string>, renames?: ReadonlyMap<string, string>): UiExpr {
  switch (expr.type) {
    case 'StringLiteral':
      return { kind: 'lit', value: String(expr.value) }
    case 'NumericLiteral': {
      const value = Number(expr.value)
      if (!Number.isFinite(value)) fail('不支持非有限数字')
      return { kind: 'lit', value }
    }
    case 'BooleanLiteral':
      return { kind: 'lit', value: Boolean(expr.value) }
    case 'NullLiteral':
      return { kind: 'lit', value: null }
    case 'Identifier': {
      const rawName = String(expr.name)
      if (UI_BANNED_KEYS.has(rawName)) fail(`禁止访问属性：${rawName}`)
      const renamed = renames?.get(rawName)
      if (renamed) return { kind: 'var', name: renamed }
      if (!scope.has(rawName)) fail(`未声明的变量：${rawName}`)
      return { kind: 'var', name: rawName }
    }
    case 'UnaryExpression': {
      const op = String(expr.operator)
      if (expr.prefix !== true || (op !== '-' && op !== '+' && op !== '!')) {
        fail(`不支持的一元运算符：${op}`)
      }
      return { kind: 'unary', op, arg: compileExpr(expr.argument as AstNode, scope, renames) }
    }
    case 'BinaryExpression': {
      const op = String(expr.operator)
      if (!BINARY_OPS.has(op)) fail(`不支持的二元运算符：${op}`)
      return {
        kind: 'binary',
        op: op as UiBinaryOp,
        left: compileExpr(expr.left as AstNode, scope, renames),
        right: compileExpr(expr.right as AstNode, scope, renames),
      }
    }
    case 'LogicalExpression': {
      const op = String(expr.operator)
      if (!LOGICAL_OPS.has(op)) fail(`不支持的逻辑运算符：${op}`)
      return {
        kind: 'binary',
        op: op as UiBinaryOp,
        left: compileExpr(expr.left as AstNode, scope, renames),
        right: compileExpr(expr.right as AstNode, scope, renames),
      }
    }
    case 'ConditionalExpression':
      return {
        kind: 'cond',
        test: compileExpr(expr.test as AstNode, scope, renames),
        consequent: compileExpr(expr.consequent as AstNode, scope, renames),
        alternate: compileExpr(expr.alternate as AstNode, scope, renames),
      }
    case 'TemplateLiteral': {
      const quasis = expr.quasis as Array<{ value?: { cooked?: string | null; raw?: string } }>
      const expressions = expr.expressions as AstNode[]
      if (expressions.length === 0) {
        const quasi = quasis[0]?.value
        return { kind: 'lit', value: String(quasi?.cooked ?? quasi?.raw ?? '') }
      }
      const parts: (string | UiExpr)[] = []
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i]?.value
        const text = String(quasi?.cooked ?? quasi?.raw ?? '')
        if (text.length > 0) parts.push(text)
        if (i < expressions.length) {
          parts.push(compileExpr(expressions[i]!, scope, renames))
        }
      }
      return { kind: 'template', parts }
    }
    case 'ArrayExpression': {
      const elements = expr.elements as Array<AstNode | null>
      const items = elements.map((element) => {
        if (!element || element.type === 'SpreadElement') fail('不支持的数组元素')
        return compileExpr(element, scope, renames)
      })
      return { kind: 'array', items }
    }
    case 'ObjectExpression': {
      const properties = expr.properties as AstNode[]
      const entries: { key: string; value: UiExpr }[] = []
      for (const property of properties) {
        if (property.type !== 'ObjectProperty' || property.computed === true) {
          fail(`不支持的对象属性：${property.type}`)
        }
        const key = property.key as AstNode
        let name: string
        if (key.type === 'Identifier' && typeof key.name === 'string') name = key.name
        else if (key.type === 'StringLiteral' && typeof key.value === 'string') name = key.value
        else return fail(`不支持的属性名：${key.type}`)
        if (UI_BANNED_KEYS.has(name)) fail(`禁止使用保留属性名：${name}`)
        entries.push({ key: name, value: compileExpr(property.value as AstNode, scope, renames) })
      }
      return { kind: 'object', entries }
    }
    case 'MemberExpression':
    case 'OptionalMemberExpression': {
      const objectNode = expr.object as AstNode
      const propertyNode = expr.property as AstNode
      const computed = expr.computed === true
      if (!computed && objectNode.type === 'Identifier' && objectNode.name === 'Math') {
        if (propertyNode.type === 'Identifier' && propertyNode.name === 'PI') {
          return { kind: 'lit', value: Math.PI }
        }
        fail(
          `不支持的 Math 属性：${propertyNode.type === 'Identifier' ? String(propertyNode.name) : propertyNode.type}`
        )
      }
      const object = compileExpr(objectNode, scope, renames)
      if (!computed) {
        if (propertyNode.type !== 'Identifier' || typeof propertyNode.name !== 'string') {
          fail('属性访问只允许普通标识符')
        }
        if (UI_BANNED_KEYS.has(propertyNode.name)) fail(`禁止访问属性：${propertyNode.name}`)
        return { kind: 'member', object, property: propertyNode.name }
      }
      if (propertyNode.type === 'StringLiteral' && UI_BANNED_KEYS.has(String(propertyNode.value))) {
        fail(`禁止访问属性：${String(propertyNode.value)}`)
      }
      return { kind: 'member', object, property: compileExpr(propertyNode, scope, renames) }
    }
    case 'CallExpression': {
      const callee = expr.callee as AstNode
      const rawArgs = expr.arguments as AstNode[]
      if (rawArgs.some((arg) => arg.type === 'SpreadElement')) fail('不支持展开参数')

      if (callee.type === 'Identifier' && typeof callee.name === 'string') {
        if (!GLOBAL_CALL_TARGETS.has(callee.name)) fail(`不允许调用函数：${callee.name}`)
        return {
          kind: 'call',
          callee: callee.name as UiCallTarget,
          args: rawArgs.map((arg) => compileExpr(arg, scope, renames)),
        }
      }

      if (callee.type === 'MemberExpression' && callee.computed !== true) {
        const objNode = callee.object as AstNode
        const propNode = callee.property as AstNode
        if (propNode.type !== 'Identifier' || typeof propNode.name !== 'string') {
          fail('不支持的方法调用')
        }
        const methodName = propNode.name

        if (objNode.type === 'Identifier' && objNode.name === 'Math') {
          const target = `Math.${methodName}`
          if (!MATH_CALL_TARGETS.has(target)) fail(`不支持的 Math 方法：${target}`)
          return {
            kind: 'call',
            callee: target as UiCallTarget,
            args: rawArgs.map((arg) => compileExpr(arg, scope, renames)),
          }
        }

        if (SAFE_METHODS.has(methodName)) {
          return {
            kind: 'method',
            object: compileExpr(objNode, scope, renames),
            method: methodName as UiSafeMethod,
            args: rawArgs.map((arg) => compileExpr(arg, scope, renames)),
          }
        }

        if (ARRAY_OPS.has(methodName)) {
          if (rawArgs.length !== 1 || rawArgs[0]!.type !== 'ArrowFunctionExpression') {
            fail(`${methodName} 只允许传入单个箭头函数`)
          }
          const fn = rawArgs[0]!
          const params = extractArrowParams(fn, 1, 2)
          const [param, indexParam] = params as [string, string | undefined]
          const childScope = new Set(scope)
          childScope.add(param)
          if (indexParam) childScope.add(indexParam)
          let childRenames = renames
          if (renames && (renames.has(param) || (indexParam && renames.has(indexParam)))) {
            const next = new Map(renames)
            next.delete(param)
            if (indexParam) next.delete(indexParam)
            childRenames = next
          }
          const bodyNode = unwrapSingleReturnBody(fn.body as AstNode)
          const body = compileExpr(bodyNode, childScope, childRenames)
          return {
            kind: 'arrayOp',
            object: compileExpr(objNode, scope, renames),
            op: methodName as UiArrayOp,
            param,
            ...(indexParam ? { indexParam } : {}),
            body,
          }
        }

        fail(`不允许调用方法：${methodName}`)
      }

      fail('不支持的函数调用')
    }
    default:
      fail(`不支持的表达式：${expr.type}`)
  }
}

function compilePropExpr(
  expr: AstNode,
  scope: ReadonlySet<string>,
  renames?: ReadonlyMap<string, string>
): UiJsonValue | { $expr: UiExpr } {
  const compiled = compileExpr(expr, scope, renames)
  if (!hasFreeVar(compiled, new Set())) {
    const folded = evaluateUiExpr(compiled, {}, createEvalBudget())
    return toFiniteUiJson(folded)
  }
  return { $expr: compiled }
}

// ---- 动作编译（onClick / onChange）----

function compileSetterCall(callNode: AstNode, ctx: CompileContext, valueParam?: string): UiAction {
  if (callNode.type !== 'CallExpression') fail('事件处理函数只允许调用状态更新函数')
  const callee = callNode.callee as AstNode
  if (callee.type !== 'Identifier' || typeof callee.name !== 'string') {
    fail('事件处理函数只允许调用已声明的状态更新函数')
  }
  const target = ctx.setters.get(callee.name)
  if (!target) fail(`事件只能调用已声明的状态更新函数：${callee.name}`)
  const rawArgs = callNode.arguments as AstNode[]
  if (rawArgs.length !== 1 || rawArgs[0]!.type === 'SpreadElement') {
    fail(`状态更新函数 ${callee.name} 必须传入 1 个参数`)
  }
  const arg = rawArgs[0]!
  let value: UiExpr
  if (arg.type === 'ArrowFunctionExpression') {
    const [prevParam] = extractArrowParams(arg, 1, 1) as [string]
    const nextScope = new Set(ctx.scope)
    nextScope.add(prevParam)
    const nextRenames = new Map(ctx.renames)
    nextRenames.set(prevParam, target)
    const bodyNode = unwrapSingleReturnBody(arg.body as AstNode)
    value = compileExpr(bodyNode, nextScope, nextRenames)
  } else {
    value = compileExpr(arg, ctx.scope, ctx.renames)
  }
  return { kind: 'set', target, value, ...(valueParam ? { valueParam } : {}) }
}

function compileActionAttr(
  attrName: 'onClick' | 'onChange',
  valueNode: AstNode | null | undefined,
  ctx: CompileContext
): UiAction {
  if (!valueNode || valueNode.type !== 'JSXExpressionContainer') {
    fail(`事件属性 ${attrName} 必须使用表达式`)
  }
  const expr = valueNode.expression as AstNode

  if (expr.type === 'Identifier' && typeof expr.name === 'string') {
    if (attrName !== 'onChange') fail(`${attrName} 必须使用箭头函数调用状态更新函数`)
    const target = ctx.setters.get(expr.name)
    if (!target) fail(`事件只能引用已声明的状态更新函数：${expr.name}`)
    return { kind: 'set', target, value: { kind: 'var', name: '__value' }, valueParam: '__value' }
  }

  if (expr.type !== 'ArrowFunctionExpression') {
    fail(`事件属性 ${attrName} 只允许状态更新函数或箭头函数`)
  }

  const params = extractArrowParams(expr, 0, attrName === 'onChange' ? 1 : 0)
  const valueParam = params[0]
  const actionScope = new Set(ctx.scope)
  const actionRenames = new Map(ctx.renames)
  if (valueParam) {
    actionScope.add(valueParam)
    actionRenames.delete(valueParam)
  }
  const actionCtx: CompileContext = { scope: actionScope, setters: ctx.setters, renames: actionRenames }
  const body = expr.body as AstNode

  if (body.type !== 'BlockStatement') {
    return compileSetterCall(body, actionCtx, valueParam)
  }

  const stmts = (body.body as AstNode[]).filter((stmt) => stmt.type !== 'EmptyStatement')
  if (stmts.length === 0) fail('事件处理函数不能为空')
  if (stmts.length > MAX_BATCH_ACTIONS) fail(`单次事件最多更新 ${MAX_BATCH_ACTIONS} 个状态`)
  const actions: UiAction[] = stmts.map((stmt) => {
    if (stmt.type !== 'ExpressionStatement') fail('事件函数体只允许状态更新调用语句')
    return compileSetterCall(stmt.expression as AstNode, actionCtx, valueParam)
  })
  return actions.length === 1 ? actions[0]! : { kind: 'batch', actions }
}

// ---- JSX 元素与子节点编译 ----

function normalizeInlineParts(rawParts: (string | UiExpr)[]): UiJsonValue | { $expr: UiExpr } | null {
  const parts: (string | UiExpr)[] = []
  for (const part of rawParts) {
    if (typeof part === 'string') {
      const collapsed = part.replace(/\s+/g, ' ')
      if (!collapsed) continue
      const prev = parts[parts.length - 1]
      if (typeof prev === 'string') parts[parts.length - 1] = prev + collapsed
      else parts.push(collapsed)
    } else {
      parts.push(part)
    }
  }
  if (parts.length > 0 && typeof parts[0] === 'string') {
    parts[0] = parts[0].trimStart()
    if (!parts[0]) parts.shift()
  }
  if (parts.length > 0 && typeof parts[parts.length - 1] === 'string') {
    parts[parts.length - 1] = (parts[parts.length - 1] as string).trimEnd()
    if (!parts[parts.length - 1]) parts.pop()
  }
  if (parts.length === 0) return null

  const expr: UiExpr =
    parts.length === 1 && typeof parts[0] === 'string' ? { kind: 'lit', value: parts[0] } : { kind: 'template', parts }

  if (!hasFreeVar(expr, new Set())) {
    const folded = evaluateUiExpr(expr, {}, createEvalBudget())
    return toFiniteUiJson(folded)
  }
  return { $expr: expr }
}

function isJsxAstNode(node: AstNode): boolean {
  return node.type === 'JSXElement' || node.type === 'JSXFragment'
}

function containsJsxBranch(node: AstNode): boolean {
  if (isJsxAstNode(node)) return true
  if (node.type === 'ConditionalExpression') {
    return containsJsxBranch(node.consequent as AstNode) || containsJsxBranch(node.alternate as AstNode)
  }
  if (node.type === 'LogicalExpression' && node.operator === '&&') {
    return containsJsxBranch(node.right as AstNode)
  }
  return false
}

function assertDepth(depth: number): void {
  if (depth > UI_LIMITS.maxDepth) fail(`组件嵌套过深：超过 ${UI_LIMITS.maxDepth} 层`)
}

function compileBranchNode(node: AstNode, ctx: CompileContext, depth: number): UiNode | null {
  assertDepth(depth)
  if (node.type === 'NullLiteral') return null
  if (node.type === 'BooleanLiteral' && node.value === false) return null
  if (node.type === 'Identifier' && node.name === 'undefined') return null
  if (node.type === 'JSXElement') return convertElement(node as JsxElementNode, ctx, depth)
  if (node.type === 'JSXFragment') {
    const children = compileContainerChildren((node as AstNode & { children: AstNode[] }).children, ctx, depth)
    if (children.length === 0) return null
    if (children.length === 1) return children[0]!
    return { type: 'Stack', children }
  }
  if (node.type === 'ConditionalExpression' && containsJsxBranch(node)) {
    return {
      type: 'Conditional',
      test: compileExpr(node.test as AstNode, ctx.scope, ctx.renames),
      consequent: compileBranchNode(node.consequent as AstNode, ctx, depth + 1),
      alternate: compileBranchNode(node.alternate as AstNode, ctx, depth + 1),
    }
  }
  if (node.type === 'LogicalExpression' && node.operator === '&&' && containsJsxBranch(node.right as AstNode)) {
    return {
      type: 'Conditional',
      test: compileExpr(node.left as AstNode, ctx.scope, ctx.renames),
      consequent: compileBranchNode(node.right as AstNode, ctx, depth + 1),
      alternate: null,
    }
  }
  if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
    const prop = compilePropExpr(node, ctx.scope, ctx.renames)
    return { type: 'Text', props: { text: prop as string | { $expr: UiExpr } } }
  }
  fail('条件渲染分支只允许组件、文本或 null')
}

function tryCompileRepeatExpr(expr: AstNode, ctx: CompileContext, depth: number): UiNode | null {
  if (expr.type !== 'CallExpression') return null
  const callee = expr.callee as AstNode
  if (
    callee.type !== 'MemberExpression' ||
    callee.computed === true ||
    (callee.property as AstNode).type !== 'Identifier' ||
    (callee.property as AstNode).name !== 'map'
  ) {
    return null
  }
  const rawArgs = expr.arguments as AstNode[]
  if (rawArgs.length !== 1 || rawArgs[0]!.type !== 'ArrowFunctionExpression') return null
  const fn = rawArgs[0]!
  const bodyNode = unwrapSingleReturnBody(fn.body as AstNode)
  if (!containsJsxBranch(bodyNode)) return null

  const params = extractArrowParams(fn, 1, 2)
  const [itemParam, indexParam] = params as [string, string | undefined]
  const items = compileExpr(callee.object as AstNode, ctx.scope, ctx.renames)
  const childScope = new Set(ctx.scope)
  childScope.add(itemParam)
  if (indexParam) childScope.add(indexParam)
  const childRenames = new Map(ctx.renames)
  childRenames.delete(itemParam)
  if (indexParam) childRenames.delete(indexParam)
  const childCtx: CompileContext = { scope: childScope, setters: ctx.setters, renames: childRenames }
  const template = compileBranchNode(bodyNode, childCtx, depth + 1)
  if (!template) fail('map 渲染回调必须返回组件')
  return {
    type: 'Repeat',
    items,
    itemParam,
    ...(indexParam ? { indexParam } : {}),
    template,
  }
}

function compileContainerChildren(rawChildren: AstNode[], ctx: CompileContext, depth: number): UiNode[] {
  const out: UiNode[] = []
  let inlineParts: (string | UiExpr)[] = []

  const flushInline = (): void => {
    if (inlineParts.length === 0) return
    const textProp = normalizeInlineParts(inlineParts)
    inlineParts = []
    if (textProp !== null) {
      out.push({ type: 'Text', props: { text: textProp as string | { $expr: UiExpr } } })
    }
  }

  for (const child of rawChildren) {
    switch (child.type) {
      case 'JSXText': {
        inlineParts.push(typeof child.value === 'string' ? child.value : '')
        break
      }
      case 'JSXElement': {
        flushInline()
        out.push(convertElement(child as JsxElementNode, ctx, depth + 1))
        break
      }
      case 'JSXFragment': {
        flushInline()
        assertDepth(depth + 1)
        const grandChildren = compileContainerChildren(
          (child as AstNode & { children: AstNode[] }).children,
          ctx,
          depth + 1
        )
        out.push(...grandChildren)
        break
      }
      case 'JSXExpressionContainer': {
        const expr = child.expression as AstNode
        if (expr.type === 'JSXEmptyExpression') break
        if (expr.type === 'NullLiteral' || expr.type === 'BooleanLiteral') break

        if (expr.type === 'ConditionalExpression' && containsJsxBranch(expr)) {
          flushInline()
          assertDepth(depth + 1)
          out.push({
            type: 'Conditional',
            test: compileExpr(expr.test as AstNode, ctx.scope, ctx.renames),
            consequent: compileBranchNode(expr.consequent as AstNode, ctx, depth + 1),
            alternate: compileBranchNode(expr.alternate as AstNode, ctx, depth + 1),
          })
          break
        }

        if (expr.type === 'LogicalExpression' && expr.operator === '&&' && containsJsxBranch(expr.right as AstNode)) {
          flushInline()
          assertDepth(depth + 1)
          out.push({
            type: 'Conditional',
            test: compileExpr(expr.left as AstNode, ctx.scope, ctx.renames),
            consequent: compileBranchNode(expr.right as AstNode, ctx, depth + 1),
            alternate: null,
          })
          break
        }

        const repeat = tryCompileRepeatExpr(expr, ctx, depth)
        if (repeat) {
          flushInline()
          out.push(repeat)
          break
        }

        inlineParts.push(compileExpr(expr, ctx.scope, ctx.renames))
        break
      }
      case 'JSXSpreadChild':
        fail('不支持在子节点中使用展开')
      default:
        fail(`不支持的子节点：${child.type}`)
    }
  }
  flushInline()
  return out
}

function compileLeafTextChildren(
  rawChildren: AstNode[],
  ctx: CompileContext
): { kind: 'empty' } | { kind: 'text'; value: UiJsonValue | { $expr: UiExpr } } | { kind: 'hasElement' } {
  const parts: (string | UiExpr)[] = []
  for (const child of rawChildren) {
    if (child.type === 'JSXText') {
      parts.push(typeof child.value === 'string' ? child.value : '')
      continue
    }
    if (child.type === 'JSXExpressionContainer') {
      const expr = child.expression as AstNode
      if (expr.type === 'JSXEmptyExpression') continue
      parts.push(compileExpr(expr, ctx.scope, ctx.renames))
      continue
    }
    if (child.type === 'JSXSpreadChild') fail('不支持在子节点中使用展开')
    return { kind: 'hasElement' }
  }
  const normalized = normalizeInlineParts(parts)
  if (normalized === null) return { kind: 'empty' }
  return { kind: 'text', value: normalized }
}

function convertAttributeValue(
  value: AstNode | null | undefined,
  ctx: CompileContext
): UiJsonValue | { $expr: UiExpr } {
  if (!value) return true
  if (value.type === 'StringLiteral') return String(value.value)
  if (value.type === 'JSXExpressionContainer') {
    return compilePropExpr(value.expression as AstNode, ctx.scope, ctx.renames)
  }
  return fail(`不支持的属性值：${value.type}`)
}

function convertElement(element: JsxElementNode, ctx: CompileContext, depth: number): UiNode {
  assertDepth(depth)
  const nameNode = element.openingElement.name
  if (nameNode.type !== 'JSXIdentifier' || typeof nameNode.name !== 'string') {
    return fail('组件名只允许普通标识符')
  }
  const name = nameNode.name
  if (!COMPONENT_SET.has(name)) return fail(`未知组件：${name}`)

  const props: Record<string, unknown> = {}
  for (const rawAttribute of element.openingElement.attributes) {
    const attribute = rawAttribute as JsxAttributeNode
    if (attribute.type !== 'JSXAttribute') return fail('不支持展开属性')
    const attrNameNode = attribute.name
    if (!attrNameNode || attrNameNode.type !== 'JSXIdentifier' || typeof attrNameNode.name !== 'string') {
      return fail('属性名只允许普通标识符')
    }
    const attrName = attrNameNode.name
    if (attrName === 'key') {
      // 允许 React 风格的 key（仍做表达式安全检查，但不进入组件 props）
      convertAttributeValue(attribute.value, ctx)
      continue
    }
    if (/^on[A-Z]/.test(attrName) || /^on$/i.test(attrName)) {
      if (attrName === 'onClick' && ONCLICK_COMPONENTS.has(name)) {
        props.onClick = compileActionAttr('onClick', attribute.value, ctx)
        continue
      }
      if (attrName === 'onChange' && ONCHANGE_COMPONENTS.has(name)) {
        props.onChange = compileActionAttr('onChange', attribute.value, ctx)
        continue
      }
      return fail(`不支持事件属性：${attrName}`)
    }
    props[attrName] = convertAttributeValue(attribute.value, ctx)
  }

  const textProp = TEXT_CHILDREN_PROP[name]
  let children: UiNode[] = []
  if (textProp && !Object.prototype.hasOwnProperty.call(props, textProp)) {
    const leaf = compileLeafTextChildren(element.children, ctx)
    if (leaf.kind === 'text') {
      props[textProp] = leaf.value
    } else if (leaf.kind === 'hasElement') {
      children = compileContainerChildren(element.children, ctx, depth)
    }
  } else {
    children = compileContainerChildren(element.children, ctx, depth)
  }

  const node: { type: string; props?: Record<string, unknown>; children?: UiNode[] } = { type: name }
  if (Object.keys(props).length > 0) node.props = props
  if (children.length > 0) node.children = children
  return node as unknown as UiNode
}

// ---- 前导声明（useState + 派生 const）----

function isUseStateCallee(callee: AstNode): boolean {
  if (callee.type === 'Identifier' && callee.name === 'useState') return true
  if (
    callee.type === 'MemberExpression' &&
    callee.computed !== true &&
    (callee.object as AstNode).type === 'Identifier' &&
    (callee.object as AstNode).name === 'React' &&
    (callee.property as AstNode).type === 'Identifier' &&
    (callee.property as AstNode).name === 'useState'
  ) {
    return true
  }
  return false
}

function compileLeadingDeclarations(statements: AstNode[]): {
  state: UiStateDecl[]
  derived: UiDerivedDecl[]
  ctx: CompileContext
} {
  const state: UiStateDecl[] = []
  const derived: UiDerivedDecl[] = []
  const scope = new Set<string>()
  const setters = new Map<string, string>()
  const initScope: Record<string, unknown> = {}

  const ensureUniqueName = (name: string, label: string): void => {
    assertValidIdentifier(name, label)
    if (scope.has(name) || setters.has(name)) fail(`重复声明的变量名：${name}`)
  }

  for (const stmt of statements) {
    if (stmt.type !== 'VariableDeclaration') {
      fail(`不支持的顶层语句：${stmt.type}`)
    }
    if (stmt.kind !== 'const') {
      fail('顶层只允许使用 const 声明状态或派生变量')
    }
    const declarations = stmt.declarations as AstNode[]
    for (const decl of declarations) {
      const id = decl.id as AstNode
      const init = decl.init as AstNode | null | undefined
      if (!init) fail('const 声明必须有初始值')

      if (id.type === 'ArrayPattern') {
        if (init.type !== 'CallExpression' || !isUseStateCallee(init.callee as AstNode)) {
          fail('数组解构声明仅支持 useState(初始值)')
        }
        const elements = id.elements as Array<AstNode | null>
        if (
          elements.length !== 2 ||
          elements[0]?.type !== 'Identifier' ||
          elements[1]?.type !== 'Identifier' ||
          typeof elements[0].name !== 'string' ||
          typeof elements[1].name !== 'string'
        ) {
          fail('useState 必须解构为 [value, setValue]')
        }
        const valName = elements[0].name
        const setterName = elements[1].name
        if (valName === setterName) fail(`状态名与更新函数名不能相同：${valName}`)
        ensureUniqueName(valName, '状态变量名')
        ensureUniqueName(setterName, '状态更新函数名')
        if (state.length >= UI_LIMITS.maxStateVars) {
          fail(`状态变量过多：超过 ${UI_LIMITS.maxStateVars} 个`)
        }
        const args = init.arguments as AstNode[]
        if (args.length !== 1 || args[0]!.type === 'SpreadElement') {
          fail('useState 必须传入 1 个初始值参数')
        }
        const initExpr = compileExpr(args[0]!, scope)
        const evaluated = evaluateUiExpr(initExpr, initScope, createEvalBudget())
        const initial = toFiniteUiJson(evaluated)
        state.push({ name: valName, initial })
        scope.add(valName)
        setters.set(setterName, valName)
        initScope[valName] = initial
        continue
      }

      if (id.type === 'Identifier' && typeof id.name === 'string') {
        ensureUniqueName(id.name, '派生变量名')
        if (derived.length >= UI_LIMITS.maxDerivedVars) {
          fail(`派生变量过多：超过 ${UI_LIMITS.maxDerivedVars} 个`)
        }
        const expr = compileExpr(init, scope)
        // 编译期干跑求值：提前拦截超步数预算等异常
        initScope[id.name] = evaluateUiExpr(expr, initScope, createEvalBudget())
        derived.push({ name: id.name, expr })
        scope.add(id.name)
        continue
      }

      fail(`不支持的变量声明模式：${id.type}`)
    }
  }

  return { state, derived, ctx: { scope, setters, renames: new Map() } }
}

// ---- 主编译入口 ----

function parseUiProgram(source: string): { ast: ReturnType<typeof parse>; jsxStart: number } {
  const { code, jsxStart } = preprocessUiSource(source)
  try {
    return { ast: parse(code, { sourceType: 'module', plugins: ['jsx'] }), jsxStart }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/Adjacent JSX elements/i.test(message) && jsxStart >= 0) {
      const prefix = jsxStart > 0 ? `${source.slice(0, jsxStart)};` : ''
      const wrapped = `${prefix}<>${source.slice(jsxStart)}</>`
      try {
        const fragAst = parse(wrapped, { sourceType: 'module', plugins: ['jsx'] })
        const body = (fragAst.program as unknown as { body: AstNode[] }).body.filter(
          (stmt) => stmt.type !== 'EmptyStatement'
        )
        const last = body[body.length - 1]
        if (last?.type === 'ExpressionStatement' && (last.expression as AstNode).type === 'JSXFragment') {
          fail('ui 块只允许一个根组件')
        }
      } catch (inner) {
        if (inner instanceof Error && inner.message === 'ui 块只允许一个根组件') throw inner
      }
    }
    fail(`语法错误：${message.replace(/\s+/g, ' ').trim().slice(0, 180)}`)
  }
}

export function compileUiSource(source: string): UiCompileResult {
  if (!source.trim()) return { status: 'error', error: 'ui 块为空' }
  if (source.length > UI_LIMITS.maxSourceChars) {
    return { status: 'error', error: `ui 块过大：超过 ${UI_LIMITS.maxSourceChars} 字符` }
  }
  try {
    const { ast } = parseUiProgram(source)
    const body = (ast.program as unknown as { body: AstNode[] }).body.filter((stmt) => stmt.type !== 'EmptyStatement')
    if (body.length === 0) fail('ui 块为空')

    const lastStatement = body[body.length - 1]!
    if (lastStatement.type !== 'ExpressionStatement') {
      fail('ui 块必须以单个根组件结尾')
    }
    const { state, derived, ctx } = compileLeadingDeclarations(body.slice(0, -1))

    const rootExpr = lastStatement.expression as AstNode
    let rootElement: JsxElementNode
    if (rootExpr.type === 'JSXElement') {
      rootElement = rootExpr as JsxElementNode
    } else if (rootExpr.type === 'JSXFragment') {
      const children = (rootExpr.children as AstNode[]).filter(
        (child) =>
          !(child.type === 'JSXText' && (typeof child.value === 'string' ? child.value : '').trim() === '') &&
          !(child.type === 'JSXExpressionContainer' && (child.expression as AstNode).type === 'JSXEmptyExpression')
      )
      if (children.length === 0) fail('ui 块为空')
      if (children.length !== 1 || children[0]!.type !== 'JSXElement') fail('ui 块只允许一个根组件')
      rootElement = children[0] as JsxElementNode
    } else {
      fail('ui 块只允许一个根组件')
    }

    const tree = convertElement(rootElement, ctx, 1)
    const parsed = uiNodeSchema.safeParse(tree)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}：` : ''
      return { status: 'error', error: `校验失败：${where}${issue?.message ?? '未知错误'}` }
    }

    if (state.length > 0 || derived.length > 0) {
      evaluateUiScope(state, undefined, derived)
    }

    return {
      status: 'ready',
      tree: parsed.data,
      ...(state.length > 0 ? { state } : {}),
      ...(derived.length > 0 ? { derived } : {}),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { status: 'error', error: message.slice(0, 200) }
  }
}

export function compilePartialUiSource(source: string): UiPartialCompileResult | null {
  if (!source.trim() || source.length > UI_LIMITS.maxSourceChars) return null
  const closed = autoCloseUiSource(source)
  if (!closed) return null
  const compiled = compileUiSource(closed)
  if (compiled.status !== 'ready') return null
  return {
    status: 'streaming',
    tree: compiled.tree,
    ...(compiled.state ? { state: compiled.state } : {}),
    ...(compiled.derived ? { derived: compiled.derived } : {}),
  }
}

export function compileUiBlock(blockIndex: number, source: string): UiBlockResult {
  const result = compileUiSource(source)
  if (result.status === 'error') {
    return { blockIndex, status: 'error', error: result.error }
  }
  return {
    blockIndex,
    status: 'ready',
    tree: result.tree,
    ...(result.state ? { state: result.state } : {}),
    ...(result.derived ? { derived: result.derived } : {}),
  }
}

export function compileMessageUiBlocks(content: string): UiBlockResult[] {
  return findUiFences(content).map((fence) =>
    fence.closed
      ? compileUiBlock(fence.index, fence.source)
      : { blockIndex: fence.index, status: 'error', error: 'ui 块未闭合' }
  )
}

export interface UiBlockTracker {
  push: (messageId: string, delta: string, done: boolean) => ChatUiEvent[]
  reset: () => void
}

function withMessageId(messageId: string, result: UiBlockResult): ChatUiEvent {
  if (result.status === 'error') {
    return { messageId, blockIndex: result.blockIndex, status: 'error', error: result.error }
  }
  return {
    messageId,
    blockIndex: result.blockIndex,
    status: result.status,
    tree: result.tree,
    ...(result.state ? { state: result.state } : {}),
    ...(result.derived ? { derived: result.derived } : {}),
  }
}

interface TrackerMessageState {
  text: string
  nextIndex: number
  inOpenFence: boolean
  mayOpenFence: boolean
  lastPartialKey: Map<number, string>
}

const PARTIAL_UI_OPEN_LINE = /^\s*`{3,}\s*u?$/i

function endsWithPartialFenceOpen(text: string): boolean {
  const lastNl = text.lastIndexOf('\n')
  const tail = lastNl === -1 ? text : text.slice(lastNl + 1)
  return PARTIAL_UI_OPEN_LINE.test(tail)
}

// 流式 UI 块跟踪：按 messageId 累积正文，未闭合 ui 围栏在标签/换行边界流式渐进编译并去重，
// 围栏闭合即编译发 ready，done 时未闭合块补错误并清理。
export function createUiBlockTracker(): UiBlockTracker {
  const states = new Map<string, TrackerMessageState>()
  return {
    push(messageId, delta, done) {
      const state: TrackerMessageState = states.get(messageId) ?? {
        text: '',
        nextIndex: 0,
        inOpenFence: false,
        mayOpenFence: false,
        lastPartialKey: new Map(),
      }
      state.text += delta
      if (!done && !state.inOpenFence && !state.mayOpenFence && !delta.includes('`')) {
        states.set(messageId, state)
        return []
      }

      const events: ChatUiEvent[] = []
      let hasOpenFence = false
      for (const fence of findUiFences(state.text)) {
        if (fence.index < state.nextIndex) continue
        if (fence.index > state.nextIndex) break
        if (fence.closed) {
          state.lastPartialKey.delete(fence.index)
          events.push(withMessageId(messageId, compileUiBlock(fence.index, fence.source)))
          state.nextIndex = fence.index + 1
        } else if (done) {
          state.lastPartialKey.delete(fence.index)
          events.push({ messageId, blockIndex: fence.index, status: 'error', error: 'ui 块未闭合' })
          state.nextIndex = fence.index + 1
        } else {
          hasOpenFence = true
          if (delta.includes('>') || delta.includes('\n')) {
            const partial = compilePartialUiSource(fence.source)
            if (partial) {
              const key = JSON.stringify(partial)
              if (state.lastPartialKey.get(fence.index) !== key) {
                state.lastPartialKey.set(fence.index, key)
                events.push(withMessageId(messageId, { blockIndex: fence.index, ...partial }))
              }
            }
          }
          break
        }
      }

      state.inOpenFence = hasOpenFence
      state.mayOpenFence = !hasOpenFence && endsWithPartialFenceOpen(state.text)
      if (done) states.delete(messageId)
      else states.set(messageId, state)
      return events
    },
    reset() {
      states.clear()
    },
  }
}
