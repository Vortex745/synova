// 文本截断的唯一算法：按字素簇切，不在 emoji 序列或代理对中间下刀。
// measure 由调用方传入（浏览器里用元素自身字体量），纯函数便于单测。

export type TextMeasure = (text: string) => number

const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

export function graphemes(text: string): string[] {
  if (!text) return []
  if (!segmenter) return Array.from(text)
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

const ELLIPSIS = '…'

// 保留首尾、从中间省略：尾部占约 62% 预算，优先保住版本号、扩展名、末几位数字和域名。
export function cutMiddle(text: string, width: number, measure: TextMeasure): string {
  if (!text || measure(text) <= width) return text
  const parts = graphemes(text)
  const budget = width - measure(ELLIPSIS)
  if (budget <= 0 || parts.length <= 1) return ELLIPSIS

  const suffixBudget = budget * 0.62
  let suffixCount = 0
  let lo = 1
  let hi = parts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = parts.slice(parts.length - mid).join('')
    if (measure(candidate) <= suffixBudget) {
      suffixCount = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  const suffix = parts.slice(parts.length - suffixCount).join('')
  const prefixBudget = budget - measure(suffix)
  let prefixCount = 0
  lo = 1
  hi = parts.length - suffixCount - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = parts.slice(0, mid).join('')
    if (measure(candidate) <= prefixBudget) {
      prefixCount = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (prefixCount === 0 && suffixCount === 0) return ELLIPSIS
  return `${parts.slice(0, prefixCount).join('')}${ELLIPSIS}${suffix}`
}

// 代码类文本（卡号、账号、密钥、hash、工具名）按整组丢中间：优先保留分隔符切出的组，
// 无分隔符时按每 4 个字素簇分组，绝不切半组。
export function cutGroups(text: string, width: number, measure: TextMeasure): string {
  if (!text || measure(text) <= width) return text
  const hasSeparator = /[-_/.:\s]/.test(text)
  let groups: string[]
  if (hasSeparator) {
    groups = text.match(/[^-_/.:\s]+[-_/.:\s]*/g) ?? [text]
  } else {
    const parts = graphemes(text)
    groups = []
    for (let i = 0; i < parts.length; i += 4) groups.push(parts.slice(i, i + 4).join(''))
  }
  if (groups.length <= 1) return cutMiddle(text, width, measure)

  for (let total = groups.length - 1; total >= 2; total--) {
    const prefixCount = Math.ceil(total / 2)
    const suffixCount = total - prefixCount
    const prefix = groups.slice(0, prefixCount).join('')
    const suffix = groups.slice(groups.length - suffixCount).join('')
    const candidate = `${prefix}${ELLIPSIS}${suffix}`
    if (measure(candidate) <= width) return candidate
  }
  const last = groups[groups.length - 1] ?? ''
  if (measure(`${ELLIPSIS}${last}`) <= width) return `${ELLIPSIS}${last}`
  return cutMiddle(text, width, measure)
}
