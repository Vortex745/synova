import { describe, expect, test } from 'vitest'
import { prepareStreamingUiDisplay } from './ui-blocks.ts'
import {
  UI_BANNED_KEYS,
  createEvalBudget,
  evaluateUiExpr,
  evaluateUiScope,
  executeUiAction,
  isUiExprBox,
  resolveUiProp,
  type UiAction,
  type UiDerivedDecl,
  type UiExpr,
  type UiStateDecl,
} from './ui-expr.ts'

const lit = (value: string | number | boolean | null): UiExpr => ({ kind: 'lit', value })
const v = (name: string): UiExpr => ({ kind: 'var', name })

describe('evaluateUiExpr — primitives, arithmetic, logic and control flow', () => {
  test('evaluates literals, vars, unary, arithmetic and division/modulo edge cases', () => {
    const scope = { a: 10, b: 3, flag: true, str: 'hi' }
    expect(evaluateUiExpr(lit(42), scope)).toBe(42)
    expect(evaluateUiExpr(v('a'), scope)).toBe(10)
    expect(evaluateUiExpr(v('missing'), scope)).toBeUndefined()

    expect(evaluateUiExpr({ kind: 'unary', op: '-', arg: v('a') }, scope)).toBe(-10)
    expect(evaluateUiExpr({ kind: 'unary', op: '+', arg: lit('7.5') }, scope)).toBe(7.5)
    expect(evaluateUiExpr({ kind: 'unary', op: '!', arg: v('flag') }, scope)).toBe(false)

    expect(evaluateUiExpr({ kind: 'binary', op: '+', left: v('a'), right: v('b') }, scope)).toBe(13)
    expect(evaluateUiExpr({ kind: 'binary', op: '+', left: v('str'), right: v('a') }, scope)).toBe('hi10')
    expect(evaluateUiExpr({ kind: 'binary', op: '-', left: v('a'), right: v('b') }, scope)).toBe(7)
    expect(evaluateUiExpr({ kind: 'binary', op: '*', left: v('a'), right: v('b') }, scope)).toBe(30)
    expect(evaluateUiExpr({ kind: 'binary', op: '/', left: v('a'), right: lit(2) }, scope)).toBe(5)
    expect(evaluateUiExpr({ kind: 'binary', op: '%', left: v('a'), right: v('b') }, scope)).toBe(1)

    // Division / modulo by 0 or NaN must not crash
    expect(evaluateUiExpr({ kind: 'binary', op: '/', left: lit(10), right: lit(0) }, scope)).toBe(Infinity)
    expect(Number.isNaN(evaluateUiExpr({ kind: 'binary', op: '/', left: lit(0), right: lit(0) }, scope))).toBe(true)
    expect(Number.isNaN(evaluateUiExpr({ kind: 'binary', op: '%', left: lit(10), right: lit(0) }, scope))).toBe(true)
    expect(Number.isNaN(evaluateUiExpr({ kind: 'binary', op: '/', left: lit(10), right: lit('bad') }, scope))).toBe(
      true
    )
  })

  test('evaluates comparisons, short-circuit logic and ternary expressions', () => {
    const scope = { x: 5, zero: 0, nil: null, label: 'beta' }
    expect(evaluateUiExpr({ kind: 'binary', op: '===', left: v('x'), right: lit(5) }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '!==', left: v('x'), right: lit('5') }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '==', left: v('x'), right: lit('5') }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '!=', left: v('x'), right: lit('5') }, scope)).toBe(false)
    expect(evaluateUiExpr({ kind: 'binary', op: '<', left: v('x'), right: lit(10) }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '<=', left: v('x'), right: lit(5) }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '>', left: v('label'), right: lit('alpha') }, scope)).toBe(true)
    expect(evaluateUiExpr({ kind: 'binary', op: '>=', left: v('label'), right: lit('beta') }, scope)).toBe(true)

    expect(evaluateUiExpr({ kind: 'binary', op: '??', left: v('nil'), right: lit('fallback') }, scope)).toBe('fallback')
    expect(evaluateUiExpr({ kind: 'binary', op: '??', left: v('zero'), right: lit(99) }, scope)).toBe(0)
    expect(evaluateUiExpr({ kind: 'binary', op: '||', left: v('zero'), right: lit(99) }, scope)).toBe(99)
    expect(evaluateUiExpr({ kind: 'binary', op: '&&', left: v('zero'), right: lit(99) }, scope)).toBe(0)

    // Short-circuit avoids evaluating dead branch (verified via step budget)
    const budget = createEvalBudget(3)
    const condExpr: UiExpr = {
      kind: 'cond',
      test: lit(true),
      consequent: lit('yes'),
      alternate: {
        kind: 'binary',
        op: '+',
        left: lit(1),
        right: { kind: 'binary', op: '+', left: lit(2), right: lit(3) },
      },
    }
    expect(evaluateUiExpr(condExpr, scope, budget)).toBe('yes')
    expect(budget.steps).toBe(3)

    const shortAndBudget = createEvalBudget(2)
    expect(
      evaluateUiExpr(
        {
          kind: 'binary',
          op: '&&',
          left: lit(false),
          right: { kind: 'binary', op: '+', left: lit(1), right: lit(2) },
        },
        scope,
        shortAndBudget
      )
    ).toBe(false)
    expect(shortAndBudget.steps).toBe(2)
  })

  test('evaluates templates, arrays, objects and member access safely', () => {
    const scope = { name: 'Synova', score: 98.5, items: [{ title: '一' }, { title: '二' }], empty: null }
    expect(evaluateUiExpr({ kind: 'template', parts: ['Hello ', v('name'), ': ', v('score'), '%'] }, scope)).toBe(
      'Hello Synova: 98.5%'
    )
    expect(
      evaluateUiExpr({ kind: 'array', items: [v('name'), lit(1), { kind: 'unary', op: '-', arg: lit(2) }] }, scope)
    ).toEqual(['Synova', 1, -2])
    expect(
      evaluateUiExpr(
        {
          kind: 'object',
          entries: [
            { key: 'label', value: v('name') },
            { key: 'value', value: v('score') },
          ],
        },
        scope
      )
    ).toEqual({ label: 'Synova', value: 98.5 })
    expect(
      evaluateUiExpr(
        { kind: 'member', object: { kind: 'member', object: v('items'), property: lit(1) }, property: 'title' },
        scope
      )
    ).toBe('二')
    expect(evaluateUiExpr({ kind: 'member', object: v('items'), property: 'length' }, scope)).toBe(2)
    expect(evaluateUiExpr({ kind: 'member', object: v('name'), property: 'length' }, scope)).toBe(6)
    expect(evaluateUiExpr({ kind: 'member', object: v('name'), property: lit(0) }, scope)).toBe('S')
    // Null / undefined member access returns undefined instead of throwing
    expect(evaluateUiExpr({ kind: 'member', object: v('empty'), property: 'foo' }, scope)).toBeUndefined()
    expect(evaluateUiExpr({ kind: 'member', object: v('missing'), property: 'foo' }, scope)).toBeUndefined()
  })
})

describe('evaluateUiExpr — safe calls, methods and arrayOp', () => {
  test('evaluates Math and primitive conversion calls', () => {
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.round', args: [lit(3.6)] }, {})).toBe(4)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.floor', args: [lit(3.9)] }, {})).toBe(3)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.ceil', args: [lit(3.1)] }, {})).toBe(4)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.abs', args: [lit(-7)] }, {})).toBe(7)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.min', args: [lit(5), lit(2), lit(9)] }, {})).toBe(2)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.max', args: [lit(5), lit(2), lit(9)] }, {})).toBe(9)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.pow', args: [lit(2), lit(8)] }, {})).toBe(256)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.sqrt', args: [lit(81)] }, {})).toBe(9)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.trunc', args: [lit(-3.9)] }, {})).toBe(-3)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.cos', args: [lit(0)] }, {})).toBe(1)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Math.sin', args: [lit(0)] }, {})).toBe(0)
    expect(evaluateUiExpr({ kind: 'call', callee: 'Number', args: [lit('12.5')] }, {})).toBe(12.5)
    expect(evaluateUiExpr({ kind: 'call', callee: 'String', args: [lit(42)] }, {})).toBe('42')
    expect(evaluateUiExpr({ kind: 'call', callee: 'Boolean', args: [lit(0)] }, {})).toBe(false)
  })

  test('evaluates toFixed with clamping and non-finite guard, plus string/array methods', () => {
    expect(evaluateUiExpr({ kind: 'method', object: lit(3.456789), method: 'toFixed', args: [lit(2)] }, {})).toBe(
      '3.46'
    )
    // Clamps digits to [0, 6]
    expect(evaluateUiExpr({ kind: 'method', object: lit(1.2), method: 'toFixed', args: [lit(99)] }, {})).toBe(
      '1.200000'
    )
    expect(evaluateUiExpr({ kind: 'method', object: lit(1.7), method: 'toFixed', args: [lit(-5)] }, {})).toBe('2')
    // Non-finite returns ''
    expect(
      evaluateUiExpr(
        {
          kind: 'method',
          object: { kind: 'binary', op: '/', left: lit(1), right: lit(0) },
          method: 'toFixed',
          args: [lit(2)],
        },
        {}
      )
    ).toBe('')
    expect(
      evaluateUiExpr(
        {
          kind: 'method',
          object: { kind: 'call', callee: 'Math.sqrt', args: [lit(-1)] },
          method: 'toFixed',
          args: [lit(2)],
        },
        {}
      )
    ).toBe('')

    expect(evaluateUiExpr({ kind: 'method', object: lit('  Synova  '), method: 'trim', args: [] }, {})).toBe('Synova')
    expect(evaluateUiExpr({ kind: 'method', object: lit('AbC'), method: 'toLowerCase', args: [] }, {})).toBe('abc')
    expect(evaluateUiExpr({ kind: 'method', object: lit('AbC'), method: 'toUpperCase', args: [] }, {})).toBe('ABC')
    expect(
      evaluateUiExpr({ kind: 'method', object: lit('hello world'), method: 'includes', args: [lit('world')] }, {})
    ).toBe(true)
    expect(
      evaluateUiExpr(
        {
          kind: 'method',
          object: { kind: 'array', items: [lit(1), lit(2), lit(3)] },
          method: 'includes',
          args: [lit(2)],
        },
        {}
      )
    ).toBe(true)
    expect(evaluateUiExpr({ kind: 'method', object: lit('abcdef'), method: 'slice', args: [lit(1), lit(4)] }, {})).toBe(
      'bcd'
    )
    expect(
      evaluateUiExpr(
        {
          kind: 'method',
          object: { kind: 'array', items: [lit('a'), lit('b'), lit('c'), lit('d')] },
          method: 'slice',
          args: [lit(1), lit(3)],
        },
        {}
      )
    ).toEqual(['b', 'c'])
    expect(
      evaluateUiExpr(
        {
          kind: 'method',
          object: { kind: 'array', items: [lit('a'), lit(2), lit('c')] },
          method: 'join',
          args: [lit(' / ')],
        },
        {}
      )
    ).toBe('a / 2 / c')
  })

  test('evaluates arrayOp (map, filter, find, some, every) and caps iteration at 50', () => {
    const scope = { nums: [1, 2, 3, 4], big: Array.from({ length: 80 }, (_, i) => i) }
    expect(
      evaluateUiExpr(
        {
          kind: 'arrayOp',
          object: v('nums'),
          op: 'map',
          param: 'n',
          indexParam: 'i',
          body: {
            kind: 'binary',
            op: '+',
            left: { kind: 'binary', op: '*', left: v('n'), right: lit(10) },
            right: v('i'),
          },
        },
        scope
      )
    ).toEqual([10, 21, 32, 43])
    expect(
      evaluateUiExpr(
        {
          kind: 'arrayOp',
          object: v('nums'),
          op: 'filter',
          param: 'n',
          body: {
            kind: 'binary',
            op: '===',
            left: { kind: 'binary', op: '%', left: v('n'), right: lit(2) },
            right: lit(0),
          },
        },
        scope
      )
    ).toEqual([2, 4])
    expect(
      evaluateUiExpr(
        {
          kind: 'arrayOp',
          object: v('nums'),
          op: 'find',
          param: 'n',
          body: { kind: 'binary', op: '>', left: v('n'), right: lit(2) },
        },
        scope
      )
    ).toBe(3)
    expect(
      evaluateUiExpr(
        {
          kind: 'arrayOp',
          object: v('nums'),
          op: 'some',
          param: 'n',
          body: { kind: 'binary', op: '===', left: v('n'), right: lit(4) },
        },
        scope
      )
    ).toBe(true)
    expect(
      evaluateUiExpr(
        {
          kind: 'arrayOp',
          object: v('nums'),
          op: 'every',
          param: 'n',
          body: { kind: 'binary', op: '>', left: v('n'), right: lit(0) },
        },
        scope
      )
    ).toBe(true)

    // Capped at 50 elements
    const mapped = evaluateUiExpr({ kind: 'arrayOp', object: v('big'), op: 'map', param: 'x', body: v('x') }, scope)
    expect(mapped).toEqual(Array.from({ length: 50 }, (_, i) => i))

    // Non-array returns safe defaults
    expect(evaluateUiExpr({ kind: 'arrayOp', object: lit(null), op: 'map', param: 'x', body: v('x') }, scope)).toEqual(
      []
    )
    expect(
      evaluateUiExpr({ kind: 'arrayOp', object: lit(null), op: 'find', param: 'x', body: v('x') }, scope)
    ).toBeUndefined()
    expect(evaluateUiExpr({ kind: 'arrayOp', object: lit(null), op: 'some', param: 'x', body: v('x') }, scope)).toBe(
      false
    )
  })
})

describe('security & budget enforcement', () => {
  test('blocks banned keys (__proto__, constructor, prototype) and inherited prototype lookups', () => {
    expect(UI_BANNED_KEYS.has('__proto__')).toBe(true)
    expect(UI_BANNED_KEYS.has('prototype')).toBe(true)
    expect(UI_BANNED_KEYS.has('constructor')).toBe(true)

    const scope = { obj: { safe: 1 }, arr: [1, 2] }
    for (const banned of ['__proto__', 'constructor', 'prototype']) {
      expect(evaluateUiExpr({ kind: 'var', name: banned }, scope)).toBeUndefined()
      expect(evaluateUiExpr({ kind: 'member', object: v('obj'), property: banned }, scope)).toBeUndefined()
      expect(evaluateUiExpr({ kind: 'member', object: v('obj'), property: lit(banned) }, scope)).toBeUndefined()
      expect(evaluateUiExpr({ kind: 'member', object: v('arr'), property: banned }, scope)).toBeUndefined()
    }
    // Inherited Object.prototype properties are blocked via hasOwnProperty
    expect(evaluateUiExpr({ kind: 'member', object: v('obj'), property: 'toString' }, scope)).toBeUndefined()
    expect(evaluateUiExpr({ kind: 'member', object: v('obj'), property: 'valueOf' }, scope)).toBeUndefined()
    expect(evaluateUiExpr({ kind: 'var', name: 'toString' }, scope)).toBeUndefined()

    // Object literal drops banned keys without polluting Object.prototype
    const built = evaluateUiExpr(
      {
        kind: 'object',
        entries: [
          { key: '__proto__', value: { kind: 'object', entries: [{ key: 'polluted', value: lit(true) }] } },
          { key: 'constructor', value: lit('bad') },
          { key: 'ok', value: lit(1) },
        ],
      },
      scope
    )
    expect(built).toEqual({ ok: 1 })
    expect(Object.prototype.hasOwnProperty.call({}, 'polluted')).toBe(false)
    expect('polluted' in {}).toBe(false)
  })

  test('enforces step budget and resolveUiProp catches budget overflow safely', () => {
    const scope = { items: Array.from({ length: 50 }, (_, i) => i) }
    const expensive: UiExpr = {
      kind: 'arrayOp',
      object: v('items'),
      op: 'map',
      param: 'x',
      body: { kind: 'binary', op: '+', left: v('x'), right: lit(1) },
    }
    expect(() => evaluateUiExpr(expensive, scope, createEvalBudget(20))).toThrow(/UI 表达式超出执行步数上限/)

    expect(isUiExprBox({ $expr: lit(1) })).toBe(true)
    expect(isUiExprBox({ $expr: 'not-an-expr' })).toBe(false)
    expect(isUiExprBox(null)).toBe(false)
    expect(isUiExprBox('plain')).toBe(false)

    expect(resolveUiProp('static', scope)).toBe('static')
    expect(resolveUiProp(undefined, scope)).toBeUndefined()
    expect(resolveUiProp({ $expr: { kind: 'binary', op: '+', left: lit(2), right: lit(3) } }, scope)).toBe(5)
    expect(resolveUiProp({ $expr: expensive }, scope, createEvalBudget(20))).toBeUndefined()
  })
})

describe('evaluateUiScope & executeUiAction', () => {
  test('evaluateUiScope preserves user overrides over initial state and computes ordered derived values', () => {
    const state: UiStateDecl[] = [
      { name: 'price', initial: 100 },
      { name: 'qty', initial: 2 },
      { name: 'discount', initial: 0.1 },
    ]
    const derived: UiDerivedDecl[] = [
      { name: 'subtotal', expr: { kind: 'binary', op: '*', left: v('price'), right: v('qty') } },
      {
        name: 'total',
        expr: {
          kind: 'binary',
          op: '*',
          left: v('subtotal'),
          right: { kind: 'binary', op: '-', left: lit(1), right: v('discount') },
        },
      },
      // Over-budget derived safely resolves to undefined without breaking later derived
      {
        name: 'overflow',
        expr: {
          kind: 'arrayOp',
          object: { kind: 'array', items: Array.from({ length: 50 }, (_, i) => lit(i)) },
          op: 'map',
          param: 'x',
          body: {
            kind: 'arrayOp',
            object: { kind: 'array', items: Array.from({ length: 20 }, (_, i) => lit(i)) },
            op: 'map',
            param: 'y',
            body: { kind: 'binary', op: '+', left: v('x'), right: v('y') },
          },
        },
      },
      { name: 'afterOverflow', expr: { kind: 'binary', op: '+', left: v('total'), right: lit(1) } },
    ]

    const scope = evaluateUiScope(state, { qty: 5, undeclared: 999 }, derived)
    expect(scope.price).toBe(100)
    expect(scope.qty).toBe(5)
    expect(scope.discount).toBe(0.1)
    expect(scope.undeclared).toBeUndefined()
    expect(scope.subtotal).toBe(500)
    expect(scope.total).toBe(450)
    expect(scope.overflow).toBeUndefined()
    expect(scope.afterOverflow).toBe(451)
  })

  test('executeUiAction runs single, batch (with fresh scope) and eventValue actions with sanitization', () => {
    const scope = { a: 2, b: 0, label: 'init' }

    const single: UiAction = {
      kind: 'set',
      target: 'a',
      valueParam: 'v',
      value: { kind: 'binary', op: '+', left: v('v'), right: lit(10) },
    }
    expect(executeUiAction(single, scope, 5)).toEqual({ a: 15 })
    // Does not mutate caller scope
    expect(scope.a).toBe(2)

    const batch: UiAction = {
      kind: 'batch',
      actions: [
        { kind: 'set', target: 'a', value: { kind: 'binary', op: '+', left: v('a'), right: lit(1) } },
        { kind: 'set', target: 'b', value: { kind: 'binary', op: '*', left: v('a'), right: lit(2) } },
        { kind: 'set', target: '__proto__', value: lit('blocked') },
        { kind: 'set', target: 'badNum', value: { kind: 'binary', op: '/', left: lit(1), right: lit(0) } },
      ],
    }
    expect(executeUiAction(batch, scope)).toEqual({ a: 3, b: 6 })

    // Sanitizes nested non-finite numbers and functions/symbols from scope values
    const dirtyScope = { fn: () => 1, sym: Symbol('s'), inf: Infinity }
    const dirtyAction: UiAction = {
      kind: 'set',
      target: 'payload',
      value: {
        kind: 'object',
        entries: [
          { key: 'ok', value: lit('yes') },
          { key: 'fn', value: v('fn') },
          { key: 'sym', value: v('sym') },
          { key: 'inf', value: v('inf') },
          { key: 'list', value: { kind: 'array', items: [lit(1), v('inf'), v('fn'), lit(2)] } },
        ],
      },
    }
    expect(executeUiAction(dirtyAction, dirtyScope)).toEqual({
      payload: { ok: 'yes', list: [1, 2] },
    })
  })
})

describe('prepareStreamingUiDisplay', () => {
  test('rewrites closed fences and turns unclosed fence into empty placeholder slot without leaking JSX', () => {
    expect(prepareStreamingUiDisplay('plain text')).toBe('plain text')

    const closedOnly = ['前文', '```ui', '<Text text="ok" />', '```', '后文'].join('\n')
    expect(prepareStreamingUiDisplay(closedOnly)).toBe(
      ['前文', '```ui-0', '<Text text="ok" />', '```', '后文'].join('\n')
    )

    const streaming = [
      '前文',
      '```ui',
      '<Text text="done" />',
      '```',
      '中间说明',
      '```ui',
      'const [x, setX] = useState(10)',
      '<Stack><Slider value={x}',
    ].join('\n')
    const display = prepareStreamingUiDisplay(streaming)
    expect(display).toBe(['前文', '```ui-0', '<Text text="done" />', '```', '中间说明', '```ui-1', '```'].join('\n'))
    expect(display.includes('useState')).toBe(false)
    expect(display.includes('<Slider')).toBe(false)
  })
})
