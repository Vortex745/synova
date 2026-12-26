import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  extractVisibleText,
  findUiFences,
  prepareStreamingUiDisplay,
  rewriteUiFences,
  uiBlockKey,
} from '../../shared/ui-blocks.ts'

test('findUiFences parses closed fences with leading whitespace, extra backticks, case and trailing spaces', () => {
  const content = ['前文', '  ```` UI  ', '<Stack><Text text="hi" /></Stack>', '````', '后文'].join('\n')
  const fences = findUiFences(content)
  assert.equal(fences.length, 1)
  const fence = fences[0]!
  assert.equal(fence.index, 0)
  assert.equal(fence.closed, true)
  assert.equal(fence.source, '<Stack><Text text="hi" /></Stack>')
  assert.ok(content.slice(fence.start, fence.end).startsWith('  ```` UI'))
  assert.ok(content.slice(fence.start, fence.end).endsWith('````'))
  assert.equal(content[fence.end], '\n')
})

test('findUiFences marks an unclosed fence to the end of content', () => {
  const content = '开头\n```ui\n<Stack>\n  <Text text="半截" />'
  const fences = findUiFences(content)
  assert.equal(fences.length, 1)
  assert.equal(fences[0]!.closed, false)
  assert.equal(fences[0]!.end, content.length)
  assert.equal(fences[0]!.source, '<Stack>\n  <Text text="半截" />')
})

test('findUiFences numbers multiple blocks and ignores non-ui fences', () => {
  const content = [
    '```js',
    '```ui',
    'const fake = 1',
    '```',
    '```ui',
    '<Text text="one" />',
    '```',
    '```',
    '<Text text="two" />',
    '```',
    '```ui',
    '<Text text="three" />',
    '```',
  ].join('\n')
  const fences = findUiFences(content)
  assert.equal(fences.length, 2)
  assert.deepEqual(
    fences.map((f) => [f.index, f.source, f.closed]),
    [
      [0, '<Text text="one" />', true],
      [1, '<Text text="three" />', true],
    ]
  )
})

test('findUiFences requires the closing fence to be at least as long as the opening fence', () => {
  const content = ['````ui', 'a', '```', 'b', '````'].join('\n')
  const fences = findUiFences(content)
  assert.equal(fences.length, 1)
  assert.equal(fences[0]!.closed, true)
  assert.equal(fences[0]!.source, 'a\n```\nb')
})

test('rewriteUiFences maps fences to ui-N while keeping line count and formatting', () => {
  const content = [
    '前文',
    '  ```UI  ',
    '<Text text="a" />',
    '```',
    '```js',
    'x',
    '```',
    '```ui',
    '<Text text="b" />',
    '```',
  ].join('\n')
  const rewritten = rewriteUiFences(content)
  const lines = rewritten.split('\n')
  assert.equal(lines.length, content.split('\n').length)
  assert.equal(lines[1], '  ```ui-0  ')
  assert.equal(lines[4], '```js')
  assert.equal(lines[7], '```ui-1')
  assert.equal(rewriteUiFences('no fences here'), 'no fences here')
})

test('prepareStreamingUiDisplay hides an unclosed ui fence behind a placeholder slot and rewrites closed ones', () => {
  const content = ['前文', '```ui', '<Text text="done" />', '```', '```ui', '<Text text="half" />'].join('\n')
  const display = prepareStreamingUiDisplay(content)
  assert.equal(display, ['前文', '```ui-0', '<Text text="done" />', '```', '```ui-1', '```'].join('\n'))
  assert.ok(!display.includes('half'))
  const closedOnly = ['前文', '```ui', '<Text text="ok" />', '```'].join('\n')
  assert.equal(prepareStreamingUiDisplay(closedOnly), rewriteUiFences(closedOnly))
})

test('extractVisibleText removes closed and unclosed fences, keeps markdown and collapses blank lines', () => {
  const content = [
    '# 标题',
    '',
    '',
    '```ui',
    '<Text text="隐藏" />',
    '```',
    '',
    '',
    '',
    '正文 **保留**',
    '```ui',
    '<Text text="未闭合" />',
  ].join('\n')
  assert.equal(extractVisibleText(content), '# 标题\n\n正文 **保留**')
  assert.equal(extractVisibleText('只有正文\n\n\n结束'), '只有正文\n\n结束')
})

test('uiBlockKey joins messageId and block index', () => {
  assert.equal(uiBlockKey('m1', 2), 'm1:2')
})
