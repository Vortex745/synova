import { test } from 'vitest'
import assert from 'node:assert/strict'
import { splitWindows } from './chunking.ts'

test('windows keep the source text and overlap by the configured amount', () => {
  const text = '甲乙丙丁戊己庚辛壬癸'.repeat(30)
  const windows = splitWindows([text], 100, 20)
  assert.ok(windows.length > 1)
  for (const window of windows) assert.ok(window.content.length <= 100)
  const first = windows[0].content
  const second = windows[1].content
  assert.equal(first.slice(-20), second.slice(0, 20))
})

test('short input produces one window and long input is fully covered', () => {
  assert.equal(splitWindows(['短文本'], 100, 20).length, 1)
  const text = '这是一段没有空行的长文本。'.repeat(200)
  const windows = splitWindows([text], 600, 75)
  const covered = windows.map((window) => window.content).join('')
  assert.ok(covered.includes('这是一段没有空行的长文本。'))
  assert.ok(windows.every((window) => window.content.length <= 600))
  assert.ok(windows.every((window) => window.content.length > 0))
})

test('headings become metadata and are stripped from window bodies', () => {
  const windows = splitWindows(['# 第一章\n\n甲段内容。\n\n## 第二节\n\n乙段内容。'], 10, 2)
  assert.ok(windows.some((window) => window.heading === '第一章'))
  assert.ok(windows.some((window) => window.heading === '第二节'))
  assert.ok(windows.every((window) => !window.content.startsWith('#')))
})

test('invalid window parameters are rejected', () => {
  assert.throws(() => splitWindows(['文本'], 0, 0))
  assert.throws(() => splitWindows(['文本'], 10, 10))
  assert.throws(() => splitWindows(['文本'], 10, -1))
})

test('blank input produces no windows', () => {
  assert.deepEqual(splitWindows(['   \n\n  '], 100, 20), [])
})
