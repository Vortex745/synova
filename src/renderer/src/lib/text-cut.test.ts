import { describe, expect, it } from 'vitest'
import { cutGroups, cutMiddle, graphemes } from './text-cut'

const width = (text: string) => graphemes(text).length * 10

describe('text-cut', () => {
  it('keeps grapheme clusters intact', () => {
    expect(graphemes('a👨‍👩‍👧‍👦e\u0301')).toEqual(['a', '👨‍👩‍👧‍👦', 'e\u0301'])
  })

  it('does not cut text that fits', () => {
    expect(cutMiddle('Report-v2-final.pdf', 400, width)).toBe('Report-v2-final.pdf')
    expect(cutGroups('INV-2026-10-0425', 400, width)).toBe('INV-2026-10-0425')
  })

  it('middle cut keeps the tail (extension/version)', () => {
    const cut = cutMiddle('Report-v2-final.pdf', 160, width)
    expect(cut).toContain('…')
    expect(cut.endsWith('final.pdf')).toBe(true)
    expect(cut.startsWith('Report')).toBe(true)
    expect(width(cut)).toBeLessThanOrEqual(160)
  })

  it('middle cut never splits an emoji sequence', () => {
    const text = '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦'
    const cut = cutMiddle(text, 50, width)
    for (const part of graphemes(cut)) {
      expect(part === '…' || part === '👨‍👩‍👧‍👦').toBe(true)
    }
  })

  it('groups cut drops whole groups from the middle', () => {
    const cut = cutGroups('INV-2026-10-0425', 140, width)
    expect(cut).toBe('INV-2026-…0425')
  })

  it('groups cut handles unseparated codes in chunks of four', () => {
    const cut = cutGroups('A1B2C3D4E5F6G7H8', 120, width)
    expect(cut).toBe('A1B2…G7H8')
  })
})
