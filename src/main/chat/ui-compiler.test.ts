import assert from 'node:assert/strict'
import { test } from 'vitest'
import { UI_LIMITS, type UiNode } from '../../shared/ui-blocks.ts'
import { evaluateUiScope, executeUiAction, resolveUiProp } from '../../shared/ui-expr.ts'
import {
  autoCloseUiSource,
  compileMessageUiBlocks,
  compilePartialUiSource,
  compileUiBlock,
  compileUiSource,
  createUiBlockTracker,
} from './ui-compiler.ts'

function errorOf(source: string): string {
  const result = compileUiSource(source)
  assert.equal(result.status, 'error', `expected error for ${source}`)
  return result.status === 'error' ? result.error : ''
}

function findNode(node: UiNode, predicate: (n: UiNode) => boolean): UiNode | null {
  if (predicate(node)) return node
  if (node.type === 'Stack' || node.type === 'Grid' || node.type === 'Card') {
    for (const child of node.children ?? []) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
  } else if (node.type === 'Conditional') {
    if (node.consequent) {
      const hit = findNode(node.consequent, predicate)
      if (hit) return hit
    }
    if (node.alternate) {
      const hit = findNode(node.alternate, predicate)
      if (hit) return hit
    }
  } else if (node.type === 'Repeat') {
    return findNode(node.template, predicate)
  }
  return null
}

test('compiles all 15 components with static literal props and natural JSX children', () => {
  const source = `
<Stack direction="vertical" gap="lg" align="stretch" justify="between">
  <Card title="成绩" subtitle="第 12 周">
    <Text variant="title">标题</Text>
    <Text variant="caption" tone="muted" text="说明" />
    <Badge tone="ok">稳定</Badge>
    <Divider label="指标" />
    <Grid columns={2} gap="sm">
      <Stat label="总距离" value={24.5} hint="+12%" tone="ok" />
      <Progress label="进度" value={75} max={100} hint="75%" tone="default" />
    </Grid>
    <Table columns={["日期", "距离"]} rows={[["周一", 5], ["周三", 8]]} caption="训练" />
    <BarChart title="每日" unit="km" data={[{ label: "一", value: 5 }, { label: "三", value: 8 }]} />
    <Slider id="target" label="目标" min={10} max={60} step={5} value={30} unit="km" />
    <Checkbox id="warm" label="热身" checked={true} hint="10 分钟" />
    <Tabs id="view" value="a" options={[{ label: "方案 A", value: "a" }, { label: "方案 B", value: "b" }]} />
    <Button variant="primary">确认</Button>
    <Callout tone="warn" title="注意">保持节奏</Callout>
  </Card>
</Stack>`
  const result = compileUiSource(source)
  assert.equal(result.status, 'ready')
  if (result.status !== 'ready') return
  assert.equal(result.state, undefined)
  assert.equal(result.derived, undefined)
  assert.equal(result.tree.type, 'Stack')
  if (result.tree.type !== 'Stack') return
  assert.deepEqual(result.tree.props, { direction: 'vertical', gap: 'lg', align: 'stretch', justify: 'between' })
  const card = result.tree.children![0]!
  assert.equal(card.type, 'Card')
  if (card.type !== 'Card') return
  assert.deepEqual(card.props, { title: '成绩', subtitle: '第 12 周' })
  assert.deepEqual(
    card.children?.map((child) => child.type),
    ['Text', 'Text', 'Badge', 'Divider', 'Grid', 'Table', 'BarChart', 'Slider', 'Checkbox', 'Tabs', 'Button', 'Callout']
  )
  const titleText = card.children![0]!
  if (titleText.type === 'Text') assert.equal(titleText.props.text, '标题')
  const badge = card.children![2]!
  if (badge.type === 'Badge') assert.deepEqual(badge.props, { tone: 'ok', text: '稳定' })
  const button = card.children![10]!
  if (button.type === 'Button') assert.deepEqual(button.props, { variant: 'primary', label: '确认' })
  const callout = card.children![11]!
  if (callout.type === 'Callout') assert.deepEqual(callout.props, { tone: 'warn', title: '注意', text: '保持节奏' })
})

test('turns non-empty JSXText into Text nodes and flattens fragments', () => {
  const source = `
<Stack>
  <Card>
    第一行
    第二行
  </Card>
  <>
    <Text text="a" />
    <Text text="b" />
  </>
</Stack>`
  const result = compileUiSource(source)
  assert.equal(result.status, 'ready')
  if (result.status !== 'ready') return
  if (result.tree.type !== 'Stack') return assert.fail('root should be Stack')
  const card = result.tree.children![0]!
  assert.equal(card.type, 'Card')
  if (card.type !== 'Card') return assert.fail('child should be Card')
  assert.deepEqual(card.children, [{ type: 'Text', props: { text: '第一行 第二行' } }])
  assert.deepEqual(
    result.tree.children!.slice(1).map((child) => (child.type === 'Text' ? child.props.text : child.type)),
    ['a', 'b']
  )
})

test('folds pure constant expressions into static JSON values', () => {
  const result = compileUiSource(
    '<Stack><Table columns={["a", "b"]} rows={[[-5, `x`]]} /><BarChart data={[{ label: "一", value: -2 }]} /><Stat label="圆周率" value={Math.round(Math.PI * 100) / 100} /></Stack>'
  )
  assert.equal(result.status, 'ready')
  if (result.status !== 'ready') return
  if (result.tree.type !== 'Stack') return assert.fail('root should be Stack')
  const table = result.tree.children![0]!
  if (table.type === 'Table') assert.deepEqual(table.props.rows, [[-5, 'x']])
  const chart = result.tree.children![1]!
  if (chart.type === 'BarChart') assert.deepEqual(chart.props.data, [{ label: '一', value: -2 }])
  const stat = result.tree.children![2]!
  if (stat.type === 'Stat') assert.equal(stat.props.value, 3.14)
})

test('compiles useState, derived const, actions (direct/arrow/updater/batch) with and without semicolons', () => {
  const withoutSemi = `
const [count, setCount] = useState(10)
const [step, setStep] = React.useState(5)
const doubled = count * 2
const tag = doubled >= 30 ? '高' : '中'
<Stack gap="md">
  <Card title={\`计数：\${count}\`}>
    已筹得 {doubled} 元
    <Badge tone="info">档位：{tag}</Badge>
    <Slider id="c" label="数值" min={0} max={50} step={step} value={count} onChange={setCount} />
    <Slider id="s" label="步长" min={1} max={10} value={step} onChange={(v) => setStep(v)} />
    <Button onClick={() => setCount((prev) => prev + step)}>递增</Button>
    <Button onClick={() => { setCount(0); setStep(1) }}>清空</Button>
  </Card>
</Stack>`

  const withSemi = withoutSemi
    .replace('useState(10)', 'useState(10);')
    .replace("tag = doubled >= 30 ? '高' : '中'", "tag = doubled >= 30 ? '高' : '中';")

  for (const source of [withoutSemi, withSemi]) {
    const result = compileUiSource(source)
    assert.equal(result.status, 'ready', result.status === 'error' ? result.error : '')
    if (result.status !== 'ready') return
    assert.deepEqual(result.state, [
      { name: 'count', initial: 10 },
      { name: 'step', initial: 5 },
    ])
    assert.equal(result.derived?.length, 2)

    const initialScope = evaluateUiScope(result.state, undefined, result.derived)
    assert.equal(initialScope.doubled, 20)
    assert.equal(initialScope.tag, '中')

    const sliderC = findNode(result.tree, (n) => n.type === 'Slider' && n.props.id === 'c')
    assert.ok(sliderC && sliderC.type === 'Slider' && sliderC.props.onChange)
    const afterDrag = executeUiAction(sliderC.props.onChange, initialScope, 20)
    assert.deepEqual(afterDrag, { count: 20 })
    const draggedScope = evaluateUiScope(result.state, afterDrag, result.derived)
    assert.equal(draggedScope.doubled, 40)
    assert.equal(draggedScope.tag, '高')

    const incBtn = findNode(result.tree, (n) => n.type === 'Button' && n.props.label === '递增')
    assert.ok(incBtn && incBtn.type === 'Button' && incBtn.props.onClick)
    const afterInc = executeUiAction(incBtn.props.onClick, draggedScope)
    assert.deepEqual(afterInc, { count: 25 })

    const resetBtn = findNode(result.tree, (n) => n.type === 'Button' && n.props.label === '清空')
    assert.ok(resetBtn && resetBtn.type === 'Button' && resetBtn.props.onClick)
    assert.equal(resetBtn.props.onClick.kind, 'batch')
    const afterReset = executeUiAction(resetBtn.props.onClick, draggedScope)
    assert.deepEqual(afterReset, { count: 0, step: 1 })

    const badge = findNode(result.tree, (n) => n.type === 'Badge')
    assert.ok(badge && badge.type === 'Badge')
    assert.equal(resolveUiProp(badge.props.text, draggedScope), '档位：高')
  }
})

test('compiles Conditional (? : and &&), Repeat (.map with key), and safe array/string methods', () => {
  const source = `
const [showAll, setShowAll] = useState(false)
const items = [
  { name: '周一', km: 5 },
  { name: '周三', km: 8 },
  { name: '周六', km: 12 },
]
const visible = showAll ? items : items.filter((it) => it.km >= 8)
const names = visible.map((it) => it.name.trim()).join(' / ')
<Stack gap="sm">
  <Text>{names}</Text>
  {showAll && <Badge tone="ok">全部显示</Badge>}
  {showAll ? <Callout tone="ok">完整列表</Callout> : <Callout tone="info">已筛选高里程</Callout>}
  {visible.map((item, idx) => (
    <Stat key={idx} label={\`#\${idx + 1} \${item.name}\`} value={\`\${item.km.toFixed(1)} km\`} />
  ))}
</Stack>`
  const result = compileUiSource(source)
  assert.equal(result.status, 'ready', result.status === 'error' ? result.error : '')
  if (result.status !== 'ready') return
  if (result.tree.type !== 'Stack') return assert.fail('root should be Stack')
  const types = result.tree.children?.map((c) => c.type)
  assert.deepEqual(types, ['Text', 'Conditional', 'Conditional', 'Repeat'])
  const andNode = result.tree.children![1]!
  if (andNode.type === 'Conditional') assert.equal(andNode.alternate, null)
  const repeat = result.tree.children![3]!
  assert.equal(repeat.type, 'Repeat')
  if (repeat.type === 'Repeat') {
    assert.equal(repeat.itemParam, 'item')
    assert.equal(repeat.indexParam, 'idx')
    assert.equal(repeat.template.type, 'Stat')
  }
  const scope = evaluateUiScope(result.state, undefined, result.derived)
  assert.equal(scope.names, '周三 / 周六')
})

test('rejects security red-team vectors, disallowed statements, globals, banned keys and invalid events', () => {
  const cases: [string, string][] = [
    ['<Stack><Unknown /></Stack>', '未知组件：Unknown'],
    ['<Stat label="x" value={window.location} />', '未声明的变量：window'],
    ['<Stat label="x" value={document.cookie} />', '未声明的变量：document'],
    ['<Stat label="x" value={globalThis} />', '未声明的变量：globalThis'],
    ['<Stat label="x" value={process.env} />', '未声明的变量：process'],
    ['<Stat label="x" value={fetch("https://x.test")} />', '不允许调用函数：fetch'],
    ['<Stat label="x" value={eval("1+1")} />', '不允许调用函数：eval'],
    ['<Stat label="x" value={Function("return 1")} />', '不允许调用函数：Function'],
    ['<Stat label="x" value={require("fs")} />', '不允许调用函数：require'],
    ['const [a, setA] = useState({ x: 1 })\n<Stat label="x" value={a.__proto__} />', '禁止访问属性：__proto__'],
    ['const [a, setA] = useState({ x: 1 })\n<Stat label="x" value={a.constructor} />', '禁止访问属性：constructor'],
    ['const [a, setA] = useState({ x: 1 })\n<Stat label="x" value={a["prototype"]} />', '禁止访问属性：prototype'],
    ['const [__proto__, setX] = useState(1)\n<Text text="a" />', '禁止使用保留属性名'],
    ['const [Math, setM] = useState(1)\n<Text text="a" />', '不能使用保留名称'],
    ['const x = { constructor: 1 }\n<Text text="a" />', '禁止使用保留属性名'],
    ['<Stat label="x" value={foo()} />', '不允许调用函数：foo'],
    ['<Stat label="x" value={foo.bar} />', '未声明的变量：foo'],
    ['<Stat label="x" value={foo} />', '未声明的变量：foo'],
    ['<Stat label="x" value={() => 1} />', '不支持的表达式：ArrowFunctionExpression'],
    ['<Stat label="x" value={function () { return 1 }} />', '不支持的表达式：FunctionExpression'],
    ['let x = 1\n<Text text="a" />', '只允许使用 const'],
    ['var x = 1\n<Text text="a" />', '只允许使用 const'],
    ['function f() { return 1 }\n<Text text="a" />', '不支持的顶层语句'],
    ['import x from "y"\n<Text text="a" />', '不支持的顶层语句'],
    ['export const x = 1\n<Text text="a" />', '不支持的顶层语句'],
    ['for (let i = 0; i < 1; i++) {}\n<Text text="a" />', '不支持的顶层语句'],
    ['<Stack onClick={() => 1} />', '不支持事件属性：onClick'],
    ['<Button onMouseOver={() => 1}>点我</Button>', '不支持事件属性：onMouseOver'],
    ['<Button onFocus={() => 1}>点我</Button>', '不支持事件属性：onFocus'],
    ['<Button onLoad={() => 1}>点我</Button>', '不支持事件属性：onLoad'],
    ['<Button onChange={() => 1}>点我</Button>', '不支持事件属性：onChange'],
    [
      'const [n, setN] = useState(0)\n<Button onClick={() => fetch("x")}>点我</Button>',
      '事件只能调用已声明的状态更新函数',
    ],
    ['<Stack {...props} />', '不支持展开属性'],
    ['<Stack><Text text="x" /></Stack', '语法错误'],
    ['   ', 'ui 块为空'],
    ['<Text text="a" /><Text text="b" />', '只允许一个根组件'],
    ['纯文本', '只允许一个根组件'],
    ['<Text text="x"><Text text="y" /></Text>', '校验失败'],
    ['<Text text="x" className="foo" />', '校验失败'],
    ['<Text />', '校验失败'],
  ]
  for (const [source, expected] of cases) {
    const error = errorOf(source)
    assert.ok(error.includes(expected), `${source} → ${error}`)
  }
})

test('enforces table shape, depth, state/derived counts and component limits', () => {
  const deepNested = `${'<Stack>'.repeat(UI_LIMITS.maxDepth)}<Text text="deep" />${'</Stack>'.repeat(UI_LIMITS.maxDepth)}`
  const tooManyStates = `${Array.from({ length: UI_LIMITS.maxStateVars + 1 }, (_, i) => `const [s${i}, setS${i}] = useState(${i})`).join('\n')}\n<Text text="x" />`
  const tooManyDerived = `${Array.from({ length: UI_LIMITS.maxDerivedVars + 1 }, (_, i) => `const d${i} = ${i}`).join('\n')}\n<Text text="x" />`
  const tooManyTabs = `<Tabs value="t0" options={[${Array.from({ length: UI_LIMITS.maxTabOptions + 1 }, (_, i) => `{ label: "T${i}", value: "t${i}" }`).join(',')}]} />`

  const cases: [string, string][] = [
    ['<Table columns={["a", "b"]} rows={[["x"]]} />', '校验失败'],
    [`<Stack>${'<Text text="x" />'.repeat(UI_LIMITS.maxChildren + 1)}</Stack>`, '校验失败'],
    [
      `<Table columns={["a"]} rows={[${Array.from({ length: UI_LIMITS.maxTableRows + 1 }, () => '[1]').join(',')}]} />`,
      '校验失败',
    ],
    [
      `<BarChart data={[${Array.from({ length: UI_LIMITS.maxBars + 1 }, () => '{ label: "a", value: 1 }').join(',')}]} />`,
      '校验失败',
    ],
    [
      `<Table columns={[${Array.from({ length: UI_LIMITS.maxTableColumns + 1 }, () => '"c"').join(',')}]} rows={[]} />`,
      '校验失败',
    ],
    ['<Slider id="s" label="目标" min={10} max={5} value={7} />', '校验失败'],
    ['<Slider id="s" label="目标" min={0} max={10} step={0} value={5} />', '校验失败'],
    ['<Slider id="s" label="目标" min={0} max={10} value={20} />', '校验失败'],
    [tooManyTabs, '校验失败'],
    [deepNested, '组件嵌套过深'],
    [tooManyStates, '状态变量过多'],
    [tooManyDerived, '派生变量过多'],
    [`<Text text="${'a'.repeat(UI_LIMITS.maxSourceChars)}" />`, 'ui 块过大'],
  ]
  for (const [source, expected] of cases) {
    const error = errorOf(source)
    assert.ok(error.includes(expected), `${source} → ${error}`)
  }
})

test('autoCloseUiSource and compilePartialUiSource progressively close valid JSX prefixes', () => {
  assert.equal(autoCloseUiSource('const [n, setN] = useState(10)'), null)
  assert.equal(autoCloseUiSource('const [n, setN] = useState(10)\n<Stack gap="m'), null)
  assert.equal(compilePartialUiSource('<Unknown />'), null)

  const partial = [
    'const [n, setN] = useState(10)',
    '<Stack gap="md">',
    '  <Card title="进度">',
    '    <Button onClick={() => setN(n + 1)}>+1</Button>',
    '    <Stat label="值" val',
  ].join('\n')
  const closed = autoCloseUiSource(partial)
  assert.ok(closed && closed.endsWith('</Card></Stack>'), `unexpected autoClose: ${closed}`)

  const compiled = compilePartialUiSource(partial)
  assert.ok(compiled)
  assert.equal(compiled.status, 'streaming')
  assert.deepEqual(compiled.state, [{ name: 'n', initial: 10 }])
  assert.equal(compiled.tree.type, 'Stack')
  const btn = findNode(compiled.tree, (n) => n.type === 'Button')
  assert.ok(btn && btn.type === 'Button' && btn.props.label === '+1')
})

test('compileUiBlock carries blockIndex, state and derived', () => {
  const ready = compileUiBlock(2, 'const [n, setN] = useState(1)\nconst m = n + 1\n<Stat label="x" value={m} />')
  assert.equal(ready.blockIndex, 2)
  assert.equal(ready.status, 'ready')
  if (ready.status === 'ready') {
    assert.deepEqual(ready.state, [{ name: 'n', initial: 1 }])
    assert.equal(ready.derived?.length, 1)
  }
  const failed = compileUiBlock(3, '<Unknown />')
  assert.equal(failed.blockIndex, 3)
  assert.equal(failed.status, 'error')
})

test('compileMessageUiBlocks compiles each fence and reports unclosed ones', () => {
  assert.deepEqual(compileMessageUiBlocks('没有围栏'), [])
  const content = ['```ui', '<Text text="a" />', '```', '正文', '```ui', '<Text text="b" />'].join('\n')
  const results = compileMessageUiBlocks(content)
  assert.equal(results.length, 2)
  assert.equal(results[0]!.status, 'ready')
  assert.equal(results[0]!.blockIndex, 0)
  assert.equal(results[1]!.status, 'error')
  assert.equal(results[1]!.blockIndex, 1)
  if (results[1]!.status === 'error') assert.equal(results[1]!.error, 'ui 块未闭合')
})

test('tracker streams deduplicated partial trees mid-fence and emits final ready on close', () => {
  const tracker = createUiBlockTracker()
  const deltas = [
    '前文\n',
    '``',
    '`ui\n',
    'const [n, setN] = useState(1)\n',
    '<Stack>\n',
    '  <Text text="a" />\n',
    '  \n', // 相同树应去重不重发
    '  <Stat label="值" val', // 半截标签不泄露错误，树不变不去重发射
    'ue={n} />\n',
    '  <Text variant="caption" text="半截未闭合',
    '" />\n',
    '</Stack>\n',
    '`',
    '``',
    '\n后文',
  ]
  const events = []
  for (const delta of deltas) events.push(...tracker.push('m1', delta, false))

  const streamingEvents = events.filter((e) => e.status === 'streaming')
  const readyEvents = events.filter((e) => e.status === 'ready')
  const errorEvents = events.filter((e) => e.status === 'error')

  assert.equal(errorEvents.length, 0)
  assert.ok(streamingEvents.length >= 2, `expected progressive streaming updates, got ${streamingEvents.length}`)
  // 验证相邻 streaming 事件树不同（去重生效）
  for (let i = 1; i < streamingEvents.length; i += 1) {
    assert.notEqual(JSON.stringify(streamingEvents[i - 1]), JSON.stringify(streamingEvents[i]))
  }
  assert.equal(readyEvents.length, 1)
  assert.equal(readyEvents[0]!.blockIndex, 0)

  // 后续新块按顺序递增 blockIndex
  const second = tracker.push('m1', '\n```ui\n<Text text="b" />\n```', false)
  assert.equal(second.length, 1)
  assert.equal(second[0]!.blockIndex, 1)
  assert.equal(second[0]!.status, 'ready')
  assert.deepEqual(tracker.push('m1', '', true), [])
})

test('tracker streams valid prefix before reporting an unclosed fence error on done', () => {
  const tracker = createUiBlockTracker()
  const mid = tracker.push('m1', '```ui\n<Text text="half" />', false)
  assert.equal(mid.length, 1)
  assert.equal(mid[0]!.status, 'streaming')
  const events = tracker.push('m1', '', true)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.status, 'error')
  if (events[0]!.status === 'error') assert.equal(events[0]!.error, 'ui 块未闭合')
  assert.deepEqual(tracker.push('m1', '', true), [])
})

test('tracker reset forgets in-flight state and block indexes', () => {
  const tracker = createUiBlockTracker()
  const first = tracker.push('m1', '```ui\n<Text text="a" />\n```', false)
  assert.equal(first.length, 1)
  tracker.reset()
  const second = tracker.push('m1', '```ui\n<Text text="b" />\n```', false)
  assert.equal(second.length, 1)
  assert.equal(second[0]!.blockIndex, 0)
  assert.equal(second[0]!.status, 'ready')
})
