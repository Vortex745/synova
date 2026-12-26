// 日期按格式缩短而不是裁字符：同年只留月日与时分，跨年补年份；完整值留给提示与可访问名。
export function formatDateTime(value: string | number | Date): { short: string; full: string } {
  const date = new Date(value)
  const full = date.toLocaleString('zh-CN')
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const short = new Intl.DateTimeFormat('zh-CN', {
    ...(sameYear ? {} : { year: 'numeric' as const }),
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
  return { short, full }
}
