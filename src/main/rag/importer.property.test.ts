import assert from 'node:assert/strict'
import { property, string, assert as fcAssert } from 'fast-check'
import { test } from 'vitest'
import { sanitizeOcrText } from './importer.ts'

// 已修 bug 的回归属性：DeepSeek-OCR 的 grounding 布局标记混入正文（2026-11-03）。
// 入口清洗只允许删除 <|ref|>…<|/ref|><|det|>…<|/det|> 块，不得改动其它字符。

const marker = (a: string, b: string): string => `<|ref|>${a}<|/ref|><|det|>${b}<|/det|>`

// 生成不含标记前缀 ' <|' 的文本片段，避免与 oracle 冲突
const plain = string({ maxLength: 60 }).map((s) => s.replace(/[<>|]/g, ''))

test('sanitizeOcrText: 无标记文本只做首尾裁剪', () => {
  fcAssert(
    property(plain, (text) => {
      assert.equal(sanitizeOcrText(text), text.trim())
    }),
    { numRuns: 300 }
  )
})

test('sanitizeOcrText: 标记块被整段删除，正文原样保留且输出无残留标记', () => {
  fcAssert(
    property(plain, plain, plain, (a, b, c) => {
      const input = `${a}${marker('元数据', '1 2 3')}${b}${marker('另一段', '4 5 6')}${c}`
      const output = sanitizeOcrText(input)
      assert.equal(output, `${a}${b}${c}`.trim())
      assert.equal(/<\|ref\|>|<\|det\|>/.test(output), false, '输出不得残留布局标记')
    }),
    { numRuns: 300 }
  )
})

test('sanitizeOcrText: 幂等（清洗结果再清洗不变）', () => {
  fcAssert(
    property(string({ maxLength: 200 }), (input) => {
      const once = sanitizeOcrText(input)
      assert.equal(sanitizeOcrText(once), once)
    }),
    { numRuns: 300 }
  )
})
