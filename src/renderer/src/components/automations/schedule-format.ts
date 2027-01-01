import type { AutomationSchedule } from '../../../../shared/protocol.ts'

export const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'] as const

export interface AutomationTemplate {
  id: string
  name: string
  prompt: string
  schedule: AutomationSchedule
}

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: 'daily-workspace-check',
    name: '每日工作区巡检',
    prompt: '检查当前工作区最近的变更、未解决报错与待处理事项，输出简洁摘要和建议动作。',
    schedule: { kind: 'daily', hour: 9, minute: 0 },
  },
  {
    id: 'digest-briefing',
    name: '定时摘要简报',
    prompt: '汇总过去一段时间的进度、关键发现与阻塞点，生成一条可直接阅读的简报。',
    schedule: { kind: 'interval', everyMinutes: 120 },
  },
  {
    id: 'weekly-todo-cleanup',
    name: '定期整理待办',
    prompt: '梳理未完成的待办与延期事项，按优先级分组并指出本周最先需要处理的三项。',
    schedule: { kind: 'weekly', weekdays: [1, 5], hour: 17, minute: 30 },
  },
]

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0')
}

function formatClock(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`
}

function formatMonthDayClock(date: Date): string {
  return `${date.getMonth() + 1}/${date.getDate()} ${formatClock(date.getHours(), date.getMinutes())}`
}

export function formatScheduleLabel(schedule: AutomationSchedule): string {
  switch (schedule.kind) {
    case 'interval':
      if (schedule.everyMinutes >= 60 && schedule.everyMinutes % 60 === 0) {
        return `每 ${schedule.everyMinutes / 60} 小时`
      }
      return `每 ${schedule.everyMinutes} 分钟`
    case 'daily':
      return `每天 ${formatClock(schedule.hour, schedule.minute)}`
    case 'weekly': {
      const days = [...new Set(schedule.weekdays)]
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        .sort((a, b) => a - b)
        .map((d) => WEEKDAY_LABELS[d])
      const time = formatClock(schedule.hour, schedule.minute)
      return days.length > 0 ? `每周${days.join('、')} ${time}` : `每周 ${time}`
    }
    case 'monthly':
      return `每月 ${schedule.dayOfMonth} 日 ${formatClock(schedule.hour, schedule.minute)}`
    case 'cron':
      return `Cron ${schedule.expression.trim()}`
  }
}

export function formatShortTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffMs = nowMs - ts
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`
  return formatMonthDayClock(new Date(ts))
}

export function formatNextRunTime(iso: string | null): string {
  if (!iso) return '未计划'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '未计划'
  return formatMonthDayClock(new Date(ts))
}

export function defaultScheduleForKind(kind: AutomationSchedule['kind']): AutomationSchedule {
  switch (kind) {
    case 'interval':
      return { kind: 'interval', everyMinutes: 60 }
    case 'daily':
      return { kind: 'daily', hour: 9, minute: 0 }
    case 'weekly':
      return { kind: 'weekly', weekdays: [1, 3, 5], hour: 9, minute: 0 }
    case 'monthly':
      return { kind: 'monthly', dayOfMonth: 1, hour: 9, minute: 0 }
    case 'cron':
      return { kind: 'cron', expression: '0 9 * * 1-5' }
  }
}
