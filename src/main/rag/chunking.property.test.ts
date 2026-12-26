import assert from 'node:assert/strict'
import { property, array, oneof, constant, constantFrom, integer, string, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { splitWindows } from './chunking.ts'

// 属性：切窗是 RAW-RAG 的唯一入口，任何页文本都不能在尾部丢失内容。
// 这些断言独立重算 stream 与 heading（不复用实现内部状态），实现改动必须同时满足它们。

interface Oracle {
  stream: string
  marks: Array<{ start: number; heading: string }>
}

function buildOracle(pageTexts: string[]): Oracle {
  const blocks: string[] = []
  const marks: Array<{ start: number; heading: string }> = []
  let offset = 0
  let heading = ''
  for (const page of pageTexts) {
    for (const raw of page.split(/\n\s*\n/)) {
      const block = raw.trim()
      if (!block) continue
      const lines = block.split('\n')
      if (/^#{1,6}\s/.test(lines[0]!)) {
        heading = lines[0]!.replace(/^#+\s*/, '').trim()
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
  return { stream: blocks.join('\n\n'), marks }
}

const pageArb = array(
  array(
    oneof(
      constant(''),
      string({ minLength: 1, maxLength: 80 }),
      string({ minLength: 1, maxLength: 40 }).map((s) => `# ${s}`),
      string({ minLength: 1, maxLength: 40 }).map((s) => `## ${s}\n${'正文'.repeat(10)}`)
    ),
    { minLength: 0, maxLength: 4 }
  ),
  { minLength: 0, maxLength: 4 }
).map((pages) => pages.map((blocks) => blocks.join('\n\n')))

test('splitWindows: 每个窗口不超过窗口大小，且尾部内容必被最后一个窗口覆盖', () => {
  fcAssert(
    property(pageArb, integer({ min: 20, max: 200 }), integer({ min: 0, max: 19 }), (pages, sizeRaw, overlapRaw) => {
      const overlap = overlapRaw % sizeRaw
      const windows = splitWindows(pages, sizeRaw, overlap)
      const { stream } = buildOracle(pages)
      if (stream.length === 0) {
        assert.deepEqual(windows, [])
        return
      }
      for (const window of windows) {
        assert.ok(window.content.length > 0, '窗口内容不能为空')
        assert.ok(window.content.length <= sizeRaw, `窗口 ${window.content.length} 超过上限 ${sizeRaw}`)
        assert.ok(stream.includes(window.content), '窗口内容必须来自原文')
      }
      const last = windows.at(-1)!
      const located = stream.lastIndexOf(last.content)
      assert.ok(located >= 0)
      assert.equal(located + last.content.length, stream.length, '尾部必须被最后一个窗口覆盖到 EOF')
    }),
    { numRuns: 200 }
  )
})

test('splitWindows: 窗口标题只能来自文档里真实出现过的标题', () => {
  fcAssert(
    property(pageArb, integer({ min: 20, max: 120 }), (pages, sizeRaw) => {
      const overlap = Math.floor(sizeRaw / 4)
      const windows = splitWindows(pages, sizeRaw, overlap)
      const { stream, marks } = buildOracle(pages)
      const headings = new Set(marks.map((mark) => mark.heading))
      let cursor = 0
      for (const window of windows) {
        const located = stream.indexOf(window.content, cursor)
        assert.ok(located >= 0, '窗口必须能在原文中按序定位')
        cursor = located + 1
        assert.ok(headings.has(window.heading), `标题 ${window.heading} 不是文档中的标题`)
      }
    }),
    { numRuns: 200 }
  )
})

test('splitWindows: 非法窗口参数必须显式报错，而不是产出错误切分', () => {
  fcAssert(
    property(constantFrom(0, -1, -100), integer({ min: 0, max: 10 }), (size, overlap) => {
      assert.throws(() => splitWindows(['内容'], size, overlap))
    }),
    { numRuns: 20 }
  )
  fcAssert(
    property(integer({ min: 1, max: 100 }), (size) => {
      assert.throws(() => splitWindows(['内容'], size, size))
      assert.throws(() => splitWindows(['内容'], size, size + 1))
    }),
    { numRuns: 30 }
  )
})
