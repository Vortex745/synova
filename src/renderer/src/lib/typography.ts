const NBSP = '\u00a0'

// 数字 + 单位（含 5k tokens 这类带量级的写法）与破折号后的名称不拆行。
const UNIT = '(?:ms|s|px|em|rem|%|k|M|KB|MB|GB|tokens?|chars?|min|h|kg|km|段|个|条|次|分钟|小时|天|秒|字|字符)'
const NUMBER_UNIT = new RegExp(`(\\d(?:[.,]\\d+)?[kKmM]?)\\s+(?=${UNIT}(?![A-Za-z]))`, 'g')
const EM_DASH_NAME = /—(?:\s+)?(?=[\p{L}\p{N}])/gu

export function keepPairs(text: string): string {
  return text.replace(EM_DASH_NAME, (match) => `${match.trimEnd()}${NBSP}`).replace(NUMBER_UNIT, `$1${NBSP}`)
}

// 预热本地打包变量字体（尤其是按需挂载的等宽字体），避免首次出现代码块或日志时晚到重排。
export function warmBundledFonts(): void {
  if (typeof document === 'undefined' || !document.fonts) return
  void document.fonts.load('400 14px "Inter Variable"')
  void document.fonts.load('500 16px "Plus Jakarta Sans Variable"')
  void document.fonts.load('400 12px "JetBrains Mono Variable"')
}
