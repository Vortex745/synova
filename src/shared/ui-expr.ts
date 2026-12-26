// 受控 UI 块的纯表达式与动作求值器（主进程与渲染层共用，零 Node / Zod / React 依赖）。

export type UiJsonValue = string | number | boolean | null | UiJsonValue[] | { [key: string]: UiJsonValue }

export type UiBinaryOp =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '==='
  | '!=='
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | '&&'
  | '||'
  | '??'

export type UiCallTarget =
  | 'Math.round'
  | 'Math.floor'
  | 'Math.ceil'
  | 'Math.abs'
  | 'Math.min'
  | 'Math.max'
  | 'Math.pow'
  | 'Math.sqrt'
  | 'Math.sin'
  | 'Math.cos'
  | 'Math.trunc'
  | 'Number'
  | 'String'
  | 'Boolean'

export type UiSafeMethod = 'toFixed' | 'trim' | 'toLowerCase' | 'toUpperCase' | 'includes' | 'slice' | 'join'

export type UiArrayOp = 'map' | 'filter' | 'find' | 'some' | 'every'

export type UiExpr =
  | { kind: 'lit'; value: UiJsonValue }
  | { kind: 'var'; name: string }
  | { kind: 'unary'; op: '-' | '+' | '!'; arg: UiExpr }
  | { kind: 'binary'; op: UiBinaryOp; left: UiExpr; right: UiExpr }
  | { kind: 'cond'; test: UiExpr; consequent: UiExpr; alternate: UiExpr }
  | { kind: 'template'; parts: (string | UiExpr)[] }
  | { kind: 'array'; items: UiExpr[] }
  | { kind: 'object'; entries: { key: string; value: UiExpr }[] }
  | { kind: 'member'; object: UiExpr; property: string | UiExpr }
  | { kind: 'call'; callee: UiCallTarget; args: UiExpr[] }
  | { kind: 'method'; object: UiExpr; method: UiSafeMethod; args: UiExpr[] }
  | { kind: 'arrayOp'; object: UiExpr; op: UiArrayOp; param: string; indexParam?: string; body: UiExpr }

export interface UiExprBox {
  $expr: UiExpr
}

export type UiProp<T> = T | UiExprBox

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isUiExprBox(value: unknown): value is UiExprBox {
  if (!isRecord(value)) return false
  if (!Object.prototype.hasOwnProperty.call(value, '$expr')) return false
  const inner = value.$expr
  return isRecord(inner) && typeof inner.kind === 'string'
}

export type UiAction =
  | { kind: 'set'; target: string; value: UiExpr; valueParam?: string }
  | { kind: 'batch'; actions: UiAction[] }

export interface UiStateDecl {
  name: string
  initial: UiJsonValue
}

export interface UiDerivedDecl {
  name: string
  expr: UiExpr
}

export const UI_BANNED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

export interface UiEvalBudget {
  steps: number
  maxSteps: number
}

const DEFAULT_MAX_STEPS = 500
const MAX_ARRAY_OP_LEN = 50
const MAX_SANITIZE_DEPTH = 16
const MAX_ACTION_DEPTH = 16

export function createEvalBudget(maxSteps = DEFAULT_MAX_STEPS): UiEvalBudget {
  return { steps: 0, maxSteps }
}

function tick(budget: UiEvalBudget): void {
  budget.steps += 1
  if (budget.steps > budget.maxSteps) {
    throw new Error('UI 表达式超出执行步数上限')
  }
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value === null) return 0
  if (typeof value === 'string') return Number(value)
  return Number.NaN
}

function toTemplateString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map((item) => toTemplateString(item)).join(',')
  return ''
}

function toCallString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return value.map((item) => toTemplateString(item)).join(',')
  return ''
}

function toSliceIndex(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const num = toNumber(value)
  return Number.isNaN(num) ? 0 : Math.trunc(num)
}

function evalMember(obj: unknown, prop: unknown): unknown {
  if (obj === null || obj === undefined) return undefined
  let key: string
  if (typeof prop === 'string') {
    key = prop
  } else if (typeof prop === 'number') {
    if (!Number.isFinite(prop)) return undefined
    key = String(prop)
  } else {
    return undefined
  }
  if (UI_BANNED_KEYS.has(key)) return undefined
  if (typeof obj === 'string') {
    if (key === 'length') return obj.length
    const idx = Number(key)
    if (Number.isInteger(idx) && idx >= 0 && idx < obj.length && String(idx) === key) {
      return obj[idx]
    }
    return undefined
  }
  if (Array.isArray(obj)) {
    if (key === 'length') return obj.length
    const idx = Number(key)
    if (Number.isInteger(idx) && idx >= 0 && idx < obj.length && String(idx) === key) {
      return obj[idx]
    }
    return undefined
  }
  if (isRecord(obj) && Object.prototype.hasOwnProperty.call(obj, key)) {
    return obj[key]
  }
  return undefined
}

function evalCall(callee: UiCallTarget, args: unknown[]): unknown {
  switch (callee) {
    case 'Math.round':
      return Math.round(toNumber(args[0]))
    case 'Math.floor':
      return Math.floor(toNumber(args[0]))
    case 'Math.ceil':
      return Math.ceil(toNumber(args[0]))
    case 'Math.abs':
      return Math.abs(toNumber(args[0]))
    case 'Math.min':
      return args.length === 0 ? Infinity : Math.min(...args.map(toNumber))
    case 'Math.max':
      return args.length === 0 ? -Infinity : Math.max(...args.map(toNumber))
    case 'Math.pow':
      return Math.pow(toNumber(args[0]), toNumber(args[1]))
    case 'Math.sqrt':
      return Math.sqrt(toNumber(args[0]))
    case 'Math.sin':
      return Math.sin(toNumber(args[0]))
    case 'Math.cos':
      return Math.cos(toNumber(args[0]))
    case 'Math.trunc':
      return Math.trunc(toNumber(args[0]))
    case 'Number':
      return args.length === 0 ? 0 : toNumber(args[0])
    case 'String':
      return args.length === 0 ? '' : toCallString(args[0])
    case 'Boolean':
      return Boolean(args[0])
    default:
      return undefined
  }
}

function evalMethod(obj: unknown, method: UiSafeMethod, args: unknown[]): unknown {
  switch (method) {
    case 'toFixed': {
      if (typeof obj !== 'number' || !Number.isFinite(obj)) return ''
      const raw = args.length > 0 ? toNumber(args[0]) : 0
      const digits = Number.isFinite(raw) ? Math.min(6, Math.max(0, Math.trunc(raw))) : 0
      return obj.toFixed(digits)
    }
    case 'trim':
      return typeof obj === 'string' ? obj.trim() : undefined
    case 'toLowerCase':
      return typeof obj === 'string' ? obj.toLowerCase() : undefined
    case 'toUpperCase':
      return typeof obj === 'string' ? obj.toUpperCase() : undefined
    case 'includes':
      if (typeof obj === 'string') return obj.includes(toCallString(args[0]))
      if (Array.isArray(obj)) return obj.includes(args[0])
      return false
    case 'slice': {
      if (typeof obj !== 'string' && !Array.isArray(obj)) return undefined
      const start = toSliceIndex(args[0])
      const end = toSliceIndex(args[1])
      return obj.slice(start, end)
    }
    case 'join': {
      if (!Array.isArray(obj)) return undefined
      const sep = args.length > 0 && args[0] !== undefined ? toCallString(args[0]) : ','
      return obj.map((item) => toTemplateString(item)).join(sep)
    }
    default:
      return undefined
  }
}

export function evaluateUiExpr(
  expr: UiExpr,
  scope: Record<string, unknown>,
  budget: UiEvalBudget = createEvalBudget()
): unknown {
  tick(budget)
  switch (expr.kind) {
    case 'lit':
      return expr.value
    case 'var':
      if (UI_BANNED_KEYS.has(expr.name)) return undefined
      return Object.prototype.hasOwnProperty.call(scope, expr.name) ? scope[expr.name] : undefined
    case 'unary': {
      const arg = evaluateUiExpr(expr.arg, scope, budget)
      switch (expr.op) {
        case '-':
          return -toNumber(arg)
        case '+':
          return toNumber(arg)
        case '!':
          return !arg
        default:
          return undefined
      }
    }
    case 'binary': {
      if (expr.op === '&&') {
        const left = evaluateUiExpr(expr.left, scope, budget)
        return left ? evaluateUiExpr(expr.right, scope, budget) : left
      }
      if (expr.op === '||') {
        const left = evaluateUiExpr(expr.left, scope, budget)
        return left ? left : evaluateUiExpr(expr.right, scope, budget)
      }
      if (expr.op === '??') {
        const left = evaluateUiExpr(expr.left, scope, budget)
        return left !== null && left !== undefined ? left : evaluateUiExpr(expr.right, scope, budget)
      }
      const left = evaluateUiExpr(expr.left, scope, budget)
      const right = evaluateUiExpr(expr.right, scope, budget)
      switch (expr.op) {
        case '+':
          if (typeof left === 'string' || typeof right === 'string') {
            return `${toTemplateString(left)}${toTemplateString(right)}`
          }
          return toNumber(left) + toNumber(right)
        case '-':
          return toNumber(left) - toNumber(right)
        case '*':
          return toNumber(left) * toNumber(right)
        case '/':
          return toNumber(left) / toNumber(right)
        case '%':
          return toNumber(left) % toNumber(right)
        case '===':
          return left === right
        case '!==':
          return left !== right
        case '==':
          return left == right
        case '!=':
          return left != right
        case '<':
          return typeof left === 'string' && typeof right === 'string' ? left < right : toNumber(left) < toNumber(right)
        case '<=':
          return typeof left === 'string' && typeof right === 'string'
            ? left <= right
            : toNumber(left) <= toNumber(right)
        case '>':
          return typeof left === 'string' && typeof right === 'string' ? left > right : toNumber(left) > toNumber(right)
        case '>=':
          return typeof left === 'string' && typeof right === 'string'
            ? left >= right
            : toNumber(left) >= toNumber(right)
        default:
          return undefined
      }
    }
    case 'cond': {
      const test = evaluateUiExpr(expr.test, scope, budget)
      return test ? evaluateUiExpr(expr.consequent, scope, budget) : evaluateUiExpr(expr.alternate, scope, budget)
    }
    case 'template': {
      let out = ''
      for (const part of expr.parts) {
        out += typeof part === 'string' ? part : toTemplateString(evaluateUiExpr(part, scope, budget))
      }
      return out
    }
    case 'array':
      return expr.items.map((item) => evaluateUiExpr(item, scope, budget))
    case 'object': {
      const out: Record<string, unknown> = {}
      for (const entry of expr.entries) {
        const value = evaluateUiExpr(entry.value, scope, budget)
        if (UI_BANNED_KEYS.has(entry.key)) continue
        out[entry.key] = value
      }
      return out
    }
    case 'member': {
      const obj = evaluateUiExpr(expr.object, scope, budget)
      const prop = typeof expr.property === 'string' ? expr.property : evaluateUiExpr(expr.property, scope, budget)
      return evalMember(obj, prop)
    }
    case 'call': {
      const args = expr.args.map((arg) => evaluateUiExpr(arg, scope, budget))
      return evalCall(expr.callee, args)
    }
    case 'method': {
      const obj = evaluateUiExpr(expr.object, scope, budget)
      const args = expr.args.map((arg) => evaluateUiExpr(arg, scope, budget))
      return evalMethod(obj, expr.method, args)
    }
    case 'arrayOp': {
      const obj = evaluateUiExpr(expr.object, scope, budget)
      if (!Array.isArray(obj)) {
        if (expr.op === 'map' || expr.op === 'filter') return []
        if (expr.op === 'find') return undefined
        return false
      }
      const len = Math.min(obj.length, MAX_ARRAY_OP_LEN)
      const bindParam = !UI_BANNED_KEYS.has(expr.param)
      const bindIndex = Boolean(expr.indexParam && !UI_BANNED_KEYS.has(expr.indexParam))
      const childScope: Record<string, unknown> = { ...scope }
      switch (expr.op) {
        case 'map': {
          const out: unknown[] = []
          for (let i = 0; i < len; i += 1) {
            if (bindParam) childScope[expr.param] = obj[i]
            if (bindIndex && expr.indexParam) childScope[expr.indexParam] = i
            out.push(evaluateUiExpr(expr.body, childScope, budget))
          }
          return out
        }
        case 'filter': {
          const out: unknown[] = []
          for (let i = 0; i < len; i += 1) {
            if (bindParam) childScope[expr.param] = obj[i]
            if (bindIndex && expr.indexParam) childScope[expr.indexParam] = i
            if (evaluateUiExpr(expr.body, childScope, budget)) out.push(obj[i])
          }
          return out
        }
        case 'find': {
          for (let i = 0; i < len; i += 1) {
            if (bindParam) childScope[expr.param] = obj[i]
            if (bindIndex && expr.indexParam) childScope[expr.indexParam] = i
            if (evaluateUiExpr(expr.body, childScope, budget)) return obj[i]
          }
          return undefined
        }
        case 'some': {
          for (let i = 0; i < len; i += 1) {
            if (bindParam) childScope[expr.param] = obj[i]
            if (bindIndex && expr.indexParam) childScope[expr.indexParam] = i
            if (evaluateUiExpr(expr.body, childScope, budget)) return true
          }
          return false
        }
        case 'every': {
          for (let i = 0; i < len; i += 1) {
            if (bindParam) childScope[expr.param] = obj[i]
            if (bindIndex && expr.indexParam) childScope[expr.indexParam] = i
            if (!evaluateUiExpr(expr.body, childScope, budget)) return false
          }
          return true
        }
        default:
          return undefined
      }
    }
    default:
      return undefined
  }
}

export function resolveUiProp<T>(
  prop: UiProp<T> | undefined,
  scope: Record<string, unknown>,
  budget?: UiEvalBudget
): unknown {
  if (!isUiExprBox(prop)) return prop
  try {
    return evaluateUiExpr(prop.$expr, scope, budget)
  } catch {
    return undefined
  }
}

export function evaluateUiScope(
  stateDecls: UiStateDecl[] | undefined,
  overrides: Record<string, UiJsonValue> | undefined,
  derivedDecls: UiDerivedDecl[] | undefined
): Record<string, unknown> {
  const scope: Record<string, unknown> = {}
  if (stateDecls) {
    for (const decl of stateDecls) {
      if (UI_BANNED_KEYS.has(decl.name)) continue
      if (
        overrides &&
        Object.prototype.hasOwnProperty.call(overrides, decl.name) &&
        overrides[decl.name] !== undefined
      ) {
        scope[decl.name] = overrides[decl.name]
      } else {
        scope[decl.name] = decl.initial
      }
    }
  }
  if (derivedDecls) {
    for (const decl of derivedDecls) {
      if (UI_BANNED_KEYS.has(decl.name)) continue
      try {
        scope[decl.name] = evaluateUiExpr(decl.expr, scope, createEvalBudget())
      } catch {
        scope[decl.name] = undefined
      }
    }
  }
  return scope
}

type SanitizeResult = { ok: true; value: UiJsonValue } | { ok: false }

function sanitizeUiJsonValue(value: unknown, depth = 0): SanitizeResult {
  if (depth > MAX_SANITIZE_DEPTH) return { ok: false }
  if (value === null) return { ok: true, value: null }
  if (typeof value === 'string' || typeof value === 'boolean') return { ok: true, value }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false }
  }
  if (Array.isArray(value)) {
    const out: UiJsonValue[] = []
    for (const item of value) {
      const sanitized = sanitizeUiJsonValue(item, depth + 1)
      if (sanitized.ok) out.push(sanitized.value)
    }
    return { ok: true, value: out }
  }
  if (isRecord(value)) {
    const out: { [key: string]: UiJsonValue } = {}
    for (const key of Object.keys(value)) {
      if (UI_BANNED_KEYS.has(key)) continue
      const sanitized = sanitizeUiJsonValue(value[key], depth + 1)
      if (sanitized.ok) out[key] = sanitized.value
    }
    return { ok: true, value: out }
  }
  return { ok: false }
}

export function executeUiAction(
  action: UiAction,
  scope: Record<string, unknown>,
  eventValue?: UiJsonValue
): Record<string, UiJsonValue> {
  const workingScope: Record<string, unknown> = { ...scope }
  const updates: Record<string, UiJsonValue> = {}
  const budget = createEvalBudget()

  const run = (act: UiAction, depth: number): void => {
    if (depth > MAX_ACTION_DEPTH) return
    if (act.kind === 'batch') {
      for (const child of act.actions) run(child, depth + 1)
      return
    }
    if (UI_BANNED_KEYS.has(act.target)) return
    const evalScope =
      act.valueParam && !UI_BANNED_KEYS.has(act.valueParam)
        ? { ...workingScope, [act.valueParam]: eventValue }
        : workingScope
    let raw: unknown
    try {
      raw = evaluateUiExpr(act.value, evalScope, budget)
    } catch {
      return
    }
    const sanitized = sanitizeUiJsonValue(raw)
    if (!sanitized.ok) return
    updates[act.target] = sanitized.value
    workingScope[act.target] = sanitized.value
  }

  run(action, 0)
  return updates
}
