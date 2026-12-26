import { describe, expect, test } from 'vitest'
import { segmentStreamUnits, splitGraphemes, wordGroupRanges, type StreamChar } from './stream-text'
import { computeBlockOffsets, prepareStreamingMarkdown } from '../components/chat/stream-rehype'

function charsOf(text: string): StreamChar[] {
  return splitGraphemes(text).map((part) => ({ value: part.value, off: part.index }))
}

describe('segmentStreamUnits', () => {
  test('letter: one grapheme per unit', () => {
    const chars = charsOf('ab')
    expect(segmentStreamUnits(chars, 'letter')).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
    ])
  })

  test('word: latin words keep trailing spaces, CJK splits by character with closing punctuation attached', () => {
    const chars = charsOf('hi there。好！')
    const units = segmentStreamUnits(chars, 'word').map((range) =>
      chars
        .slice(range.start, range.end)
        .map((c) => c.value)
        .join('')
    )
    expect(units).toEqual(['hi ', 'there。', '好！'])
  })

  test('word: CJK closing punctuation stays with the preceding character', () => {
    const chars = charsOf('你好，世界。')
    const units = segmentStreamUnits(chars, 'word').map((range) =>
      chars
        .slice(range.start, range.end)
        .map((c) => c.value)
        .join('')
    )
    expect(units).toEqual(['你', '好，', '世', '界。'])
  })

  test('phrase: groups up to and including punctuation and trailing spaces', () => {
    const chars = charsOf('One, two. 三；四！五')
    const units = segmentStreamUnits(chars, 'phrase').map((range) =>
      chars
        .slice(range.start, range.end)
        .map((c) => c.value)
        .join('')
    )
    expect(units).toEqual(['One, ', 'two. ', '三；', '四！', '五'])
  })

  test('wordGroupRanges only wraps latin word runs', () => {
    const chars = charsOf('ab 你好 cd')
    const groups = wordGroupRanges(chars).map((range) =>
      chars
        .slice(range.start, range.end)
        .map((c) => c.value)
        .join('')
    )
    expect(groups).toEqual(['ab', 'cd'])
  })
})

describe('prepareStreamingMarkdown', () => {
  test('hides a half-written bold marker at the end', () => {
    expect(prepareStreamingMarkdown('Hello **')).toBe('Hello ')
    expect(prepareStreamingMarkdown('Hello *')).toBe('Hello ')
  })

  test('keeps a closed inline code span intact', () => {
    expect(prepareStreamingMarkdown('Run `code`')).toBe('Run `code`')
  })

  test('hides a fence opener line with no newline yet', () => {
    expect(prepareStreamingMarkdown('text\n```js')).toBe('text')
  })

  test('leaves code fence content alone once the opener has a newline', () => {
    expect(prepareStreamingMarkdown('```js\nconst a = 1')).toBe('```js\nconst a = 1')
  })

  test('hides an incomplete table header row', () => {
    expect(prepareStreamingMarkdown('| A | B |')).toBe('')
    expect(prepareStreamingMarkdown('intro\n| A | B |')).toBe('intro\n')
  })

  test('shows a table once the header row is complete', () => {
    expect(prepareStreamingMarkdown('| A | B |\n')).toBe('| A | B |\n| --- | --- |\n')
    expect(prepareStreamingMarkdown('| A | B |\n| -')).toBe('| A | B |\n| --- | --- |\n')
    expect(prepareStreamingMarkdown('| A | B |\n| --- | --- |\n')).toBe('| A | B |\n| --- | --- |\n')
  })
})

describe('computeBlockOffsets', () => {
  test('aligns block offsets with the source markdown', () => {
    const md =
      'Hello **bold**\n\n- item one\n- item two\n\n```js\nconst a = 1\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n'
    const offsets = computeBlockOffsets(md)
    expect(offsets.length).toBeGreaterThanOrEqual(4)
    expect(md.slice(offsets[0])).toMatch(/^Hello/)
    expect(md.slice(offsets[1]!)).toMatch(/^- item one/)
    expect(md.slice(offsets[2]!)).toMatch(/^```js/)
    expect(md.slice(offsets[3]!)).toMatch(/^\| A \| B \|/)
  })
})
