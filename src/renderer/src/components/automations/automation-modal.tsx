import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { AlertCircle, Check, MessageCircle, MessageSquare, MessageSquarePlus, Puzzle, X } from 'lucide-react'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { NumberField } from '@/components/arc/number-field'
import { TimePicker } from '@/components/arc/time-picker'
import { Button } from '@/components/motion/button/base'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu'
import { Input } from '@/components/motion/input'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { cn } from '@/lib/utils'
import { useAutomationsStore } from '@/stores/automations-store'
import { useSkillsStore } from '@/stores/skills-store'
import {
  AUTOMATION_INTERVAL_MAX_MINUTES,
  AUTOMATION_INTERVAL_MIN_MINUTES,
  AUTOMATION_MAX_SESSIONS,
  AUTOMATION_NAME_MAX_LENGTH,
  AUTOMATION_PROMPT_MAX_LENGTH,
  type AutomationPushTarget,
  type AutomationRuleView,
  type AutomationSchedule,
} from '../../../../shared/protocol.ts'
import { defaultScheduleForKind, formatShortTime, WEEKDAY_LABELS, type AutomationTemplate } from './schedule-format.ts'

export interface AutomationModalProps {
  open: boolean
  initialRule: AutomationRuleView | null
  initialTemplate?: AutomationTemplate | null
  pushTargets: AutomationPushTarget[]
  onClose: () => void
  onSaved: () => void
}

type ScheduleKind = AutomationSchedule['kind']

const SCHEDULE_KIND_OPTIONS: ReadonlyArray<{ value: ScheduleKind; label: string }> = [
  { value: 'interval', label: '间隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'cron', label: 'Cron' },
]

function targetKey(target: AutomationPushTarget): string {
  return `${target.channel}:${target.chatId}`
}

function formatTimeInput(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function parseTimeInput(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
  return { hour, minute }
}

function initialClock(schedule: AutomationSchedule): string {
  if (schedule.kind === 'daily' || schedule.kind === 'weekly' || schedule.kind === 'monthly') {
    return formatTimeInput(schedule.hour, schedule.minute)
  }
  return '09:00'
}

const TEXTAREA_CLASS =
  'w-full resize-none rounded-xl border border-border bg-shell-page px-3.5 py-2.5 text-sm leading-5 text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-foreground/30 focus:ring-1 focus:ring-foreground/20 disabled:cursor-not-allowed disabled:opacity-60'

const INLINE_INPUT_CLASS =
  'h-9 rounded-lg border border-border bg-shell-page px-3 text-sm text-foreground outline-none transition-colors focus:border-foreground/30 focus:ring-1 focus:ring-foreground/20 disabled:cursor-not-allowed disabled:opacity-60 tabular-nums'

const SCHEDULE_HEIGHT_SPRING = { type: 'spring', visualDuration: 0.24, bounce: 0 } as const
const SCHEDULE_CONTENT_SHIFT_PX = 8

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
  mq.addEventListener('change', onStoreChange)
  return () => mq.removeEventListener('change', onStoreChange)
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function useLiveReducedMotion(): boolean {
  const motionReduce = useReducedMotion() ?? false
  const mediaReduce = useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
  return motionReduce || mediaReduce
}

function AnimatedSchedulePanel({
  panelKey,
  direction,
  label,
  children,
}: {
  panelKey: ScheduleKind
  direction: number
  label: string
  children: ReactNode
}) {
  const reduce = useLiveReducedMotion()
  const innerRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | 'auto'>('auto')
  const prevHeightRef = useRef<number | null>(null)
  const [shouldAnimateHeight, setShouldAnimateHeight] = useState(false)

  useLayoutEffect(() => {
    const el = innerRef.current
    if (!el) return
    const apply = (next: number) => {
      if (prevHeightRef.current !== null && Math.abs(next - prevHeightRef.current) > 0.5) {
        setShouldAnimateHeight(true)
      }
      prevHeightRef.current = next
      setHeight(next)
    }
    apply(el.getBoundingClientRect().height)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height
      apply(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const enterDelay = reduce ? 0 : 0.065

  return (
    <motion.div
      data-test="automation-schedule-panel"
      className="box-content overflow-hidden rounded-xl border border-shell-line bg-shell-ground/60"
      initial={false}
      animate={{ height }}
      transition={reduce || !shouldAnimateHeight ? { duration: 0 } : SCHEDULE_HEIGHT_SPRING}
    >
      <div ref={innerRef} className="relative p-3">
        <AnimatePresence initial={false} mode="popLayout" custom={direction}>
          <motion.div
            key={panelKey}
            role="tabpanel"
            aria-label={`${label}定时设置`}
            custom={direction}
            variants={
              reduce
                ? {
                    enter: { opacity: 0 },
                    center: { opacity: 1, transition: { duration: 0.1, ease: 'easeOut' } },
                    exit: { opacity: 0, transition: { duration: 0.06, ease: 'linear' } },
                  }
                : {
                    enter: (dir: number) => ({ opacity: 0, x: dir * SCHEDULE_CONTENT_SHIFT_PX }),
                    center: {
                      opacity: 1,
                      x: 0,
                      transition: {
                        opacity: { duration: 0.16, delay: enterDelay, ease: EASE_ENTER },
                        x: { duration: 0.2, delay: enterDelay, ease: EASE_ENTER },
                      },
                    },
                    exit: (dir: number) => ({
                      opacity: 0,
                      x: -dir * SCHEDULE_CONTENT_SHIFT_PX,
                      transition: {
                        opacity: { duration: 0.06, ease: EASE_EXIT },
                        x: { duration: 0.08, ease: EASE_EXIT },
                      },
                    }),
                  }
            }
            initial="enter"
            animate="center"
            exit="exit"
            className="w-full"
          >
            {children}
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.div>
  )
}

function AutomationForm({
  initialRule,
  initialTemplate,
  pushTargets,
  onClose,
  onSaved,
}: Omit<AutomationModalProps, 'open'>) {
  const saveRule = useAutomationsStore((s) => s.saveRule)
  const sessions = useAutomationsStore((s) => s.sessions)
  const sessionsLoaded = useAutomationsStore((s) => s.sessionsLoaded)
  const loadSessions = useAutomationsStore((s) => s.loadSessions)
  const saving = useAutomationsStore((s) => s.saving)

  const skills = useSkillsStore((s) => s.skills)
  const skillsLoaded = useSkillsStore((s) => s.loaded)
  const loadSkills = useSkillsStore((s) => s.load)

  const baseSchedule = useMemo<AutomationSchedule>(
    () => initialRule?.schedule ?? initialTemplate?.schedule ?? defaultScheduleForKind('daily'),
    [initialRule, initialTemplate]
  )

  const [name, setName] = useState(initialRule?.name ?? initialTemplate?.name ?? '')
  const [prompt, setPrompt] = useState(initialRule?.prompt ?? initialTemplate?.prompt ?? '')
  const [skillIds, setSkillIds] = useState<string[]>(initialRule?.skillIds ?? [])
  const [scheduleKind, setScheduleKind] = useState<ScheduleKind>(baseSchedule.kind)
  const [scheduleDir, setScheduleDir] = useState(1)
  const [everyMinutes, setEveryMinutes] = useState(baseSchedule.kind === 'interval' ? baseSchedule.everyMinutes : 60)
  const [timeValue, setTimeValue] = useState(() => initialClock(baseSchedule))
  const [weekdays, setWeekdays] = useState<number[]>(
    baseSchedule.kind === 'weekly' ? [...baseSchedule.weekdays].sort((a, b) => a - b) : [1, 3, 5]
  )
  const [dayOfMonth, setDayOfMonth] = useState(baseSchedule.kind === 'monthly' ? baseSchedule.dayOfMonth : 1)
  const [cronExpression, setCronExpression] = useState(
    baseSchedule.kind === 'cron' ? baseSchedule.expression : '0 9 * * 1-5'
  )
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>(initialRule?.sessionIds ?? [])
  const [pendingNewSessions, setPendingNewSessions] = useState<Array<{ key: string }>>([])
  const newSessionSeqRef = useRef(0)
  const [selectedTargetKeys, setSelectedTargetKeys] = useState<string[]>(() =>
    (initialRule?.pushTargets ?? []).map(targetKey)
  )
  const [formError, setFormError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const promptId = useId()
  const cronId = useId()

  useEffect(() => {
    mountedRef.current = true
    if (!skillsLoaded) void loadSkills({ silent: true })
    void loadSessions()
    return () => {
      mountedRef.current = false
    }
  }, [skillsLoaded, loadSkills, loadSessions])

  const enabledSkills = useMemo(() => skills.filter((skill) => skill.enabled), [skills])

  const sessionMap = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions])

  const totalSelectedSessions = selectedSessionIds.length + pendingNewSessions.length

  const mergedTargets = useMemo(() => {
    const map = new Map<string, AutomationPushTarget>()
    for (const target of pushTargets) {
      map.set(targetKey(target), target)
    }
    for (const target of initialRule?.pushTargets ?? []) {
      const key = targetKey(target)
      if (!map.has(key)) map.set(key, target)
    }
    return Array.from(map.values())
  }, [pushTargets, initialRule])

  const toggleSkill = (id: string) => {
    setSkillIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  const toggleWeekday = (day: number) => {
    setWeekdays((prev) => {
      if (prev.includes(day)) return prev.filter((item) => item !== day)
      return [...prev, day].sort((a, b) => a - b)
    })
    setFormError(null)
  }

  const toggleTarget = (key: string) => {
    setSelectedTargetKeys((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }

  const toggleExistingSession = (sessionId: string) => {
    setSelectedSessionIds((prev) => {
      if (prev.includes(sessionId)) return prev.filter((item) => item !== sessionId)
      if (prev.length + pendingNewSessions.length >= AUTOMATION_MAX_SESSIONS) return prev
      return [...prev, sessionId]
    })
    setFormError(null)
  }

  const removeExistingSession = (sessionId: string) => {
    setSelectedSessionIds((prev) => prev.filter((item) => item !== sessionId))
    setFormError(null)
  }

  const handleAddNewSession = () => {
    if (selectedSessionIds.length + pendingNewSessions.length >= AUTOMATION_MAX_SESSIONS) return
    newSessionSeqRef.current += 1
    setPendingNewSessions((prev) => [...prev, { key: `new-${newSessionSeqRef.current}` }])
    setFormError(null)
  }

  const removePendingNewSession = (key: string) => {
    setPendingNewSessions((prev) => prev.filter((item) => item.key !== key))
    setFormError(null)
  }

  const buildSchedule = (): { schedule?: AutomationSchedule; error?: string } => {
    if (scheduleKind === 'interval') {
      if (
        !Number.isInteger(everyMinutes) ||
        everyMinutes < AUTOMATION_INTERVAL_MIN_MINUTES ||
        everyMinutes > AUTOMATION_INTERVAL_MAX_MINUTES
      ) {
        return {
          error: `间隔分钟数需为 ${AUTOMATION_INTERVAL_MIN_MINUTES} 到 ${AUTOMATION_INTERVAL_MAX_MINUTES} 之间的整数`,
        }
      }
      return { schedule: { kind: 'interval', everyMinutes } }
    }

    if (scheduleKind === 'cron') {
      const expression = cronExpression.trim()
      if (!expression) return { error: '请填写 Cron 表达式' }
      return { schedule: { kind: 'cron', expression } }
    }

    const clock = parseTimeInput(timeValue)
    if (!clock) return { error: '请选择有效的执行时间' }

    if (scheduleKind === 'daily') {
      return { schedule: { kind: 'daily', hour: clock.hour, minute: clock.minute } }
    }

    if (scheduleKind === 'weekly') {
      const sorted = [...new Set(weekdays)].sort((a, b) => a - b)
      if (sorted.length === 0) return { error: '请至少选择一个执行星期' }
      return { schedule: { kind: 'weekly', weekdays: sorted, hour: clock.hour, minute: clock.minute } }
    }

    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      return { error: '每月执行日期需为 1 到 31 之间的整数' }
    }
    return { schedule: { kind: 'monthly', dayOfMonth, hour: clock.hour, minute: clock.minute } }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setFormError(null)

    const trimmedName = name.trim()
    if (!trimmedName) {
      setFormError('请填写名称')
      return
    }
    if (trimmedName.length > AUTOMATION_NAME_MAX_LENGTH) {
      setFormError(`名称不能超过 ${AUTOMATION_NAME_MAX_LENGTH} 字`)
      return
    }

    const trimmedPrompt = prompt.trim()
    if (!trimmedPrompt) {
      setFormError('请填写指令')
      return
    }
    if (trimmedPrompt.length > AUTOMATION_PROMPT_MAX_LENGTH) {
      setFormError(`指令不能超过 ${AUTOMATION_PROMPT_MAX_LENGTH} 字`)
      return
    }

    const scheduleResult = buildSchedule()
    if (scheduleResult.error || !scheduleResult.schedule) {
      setFormError(scheduleResult.error ?? '定时规则无效')
      return
    }

    if (selectedSessionIds.length + pendingNewSessions.length === 0) {
      setFormError('请至少添加一个运行会话')
      return
    }
    if (sessionsLoaded && selectedSessionIds.some((id) => !sessionMap.has(id))) {
      setFormError('包含已删除会话，请移除后重新选择')
      return
    }

    const chosenTargets = mergedTargets.filter((target) => selectedTargetKeys.includes(targetKey(target)))

    const ok = await saveRule({
      ...(initialRule ? { id: initialRule.id, enabled: initialRule.enabled } : { enabled: true }),
      name: trimmedName,
      prompt: trimmedPrompt,
      skillIds,
      sessionIds: selectedSessionIds,
      newSessionTitles: pendingNewSessions.map(() => ''),
      schedule: scheduleResult.schedule,
      pushTargets: chosenTargets,
    })

    if (!mountedRef.current) return
    if (ok) {
      onSaved()
      return
    }
    setFormError(useAutomationsStore.getState().error ?? '保存自动化失败')
  }

  const isEditing = Boolean(initialRule)

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      data-test="automation-form"
      className="flex min-w-0 flex-col gap-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="truncate text-base leading-6 font-semibold text-foreground">
          {isEditing ? '编辑自动化' : '新建自动化'}
        </h2>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
          aria-label="关闭"
          disabled={saving}
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        <Input
          label="名称"
          value={name}
          maxLength={AUTOMATION_NAME_MAX_LENGTH}
          onChange={(next) => {
            setName(next)
            setFormError(null)
          }}
          placeholder="每日工作区巡检"
          disabled={saving}
          data-test="automation-name-input"
          classNames={{
            field: 'h-9 rounded-xl bg-shell-page',
            input: 'text-sm',
          }}
        />

        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 px-1">
            <label htmlFor={promptId} className="text-sm font-medium text-foreground">
              指令
            </label>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {prompt.length} / {AUTOMATION_PROMPT_MAX_LENGTH}
            </span>
          </div>
          <textarea
            id={promptId}
            rows={4}
            maxLength={AUTOMATION_PROMPT_MAX_LENGTH}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value)
              setFormError(null)
            }}
            placeholder="描述每次触发时希望 Synova 执行的任务"
            disabled={saving}
            data-test="automation-prompt-input"
            className={TEXTAREA_CLASS}
          />
          {enabledSkills.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {enabledSkills.map((skill) => {
                const selected = skillIds.includes(skill.id)
                return (
                  <button
                    key={skill.id}
                    type="button"
                    disabled={saving}
                    aria-pressed={selected}
                    onClick={() => toggleSkill(skill.id)}
                    className={cn(
                      'inline-flex h-7 max-w-full items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                      selected
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-shell-line bg-shell-ground/70 text-foreground hover:bg-shell-ground'
                    )}
                  >
                    <Puzzle className="size-3 shrink-0" />
                    <span className="truncate">{skill.name}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          <span className="px-1 text-sm font-medium text-foreground">定时规则</span>
          <Tabs
            variant="segment"
            value={scheduleKind}
            onValueChange={(next) => {
              const prevIdx = SCHEDULE_KIND_OPTIONS.findIndex((o) => o.value === scheduleKind)
              const nextIdx = SCHEDULE_KIND_OPTIONS.findIndex((o) => o.value === next)
              setScheduleDir(nextIdx >= prevIdx ? 1 : -1)
              setScheduleKind(next)
              setFormError(null)
            }}
            className="flex min-w-0 flex-col gap-2.5"
          >
            <TabsList className="bg-shell-ground">
              {SCHEDULE_KIND_OPTIONS.map((opt) => (
                <TabsTrigger key={opt.value} value={opt.value} className="h-7 px-3 text-xs">
                  {opt.label}
                </TabsTrigger>
              ))}
            </TabsList>

            <AnimatedSchedulePanel
              panelKey={scheduleKind}
              direction={scheduleDir}
              label={SCHEDULE_KIND_OPTIONS.find((o) => o.value === scheduleKind)?.label ?? ''}
            >
              {scheduleKind === 'interval' ? (
                <NumberField
                  label="间隔分钟"
                  hideLabel
                  value={everyMinutes}
                  min={AUTOMATION_INTERVAL_MIN_MINUTES}
                  max={AUTOMATION_INTERVAL_MAX_MINUTES}
                  step={1}
                  largeStep={15}
                  prefix="每 "
                  suffix=" 分钟"
                  scrub
                  size="sm"
                  disabled={saving}
                  style={{ '--number-field-width': '204px' } as CSSProperties}
                  limitHint={(_edge, limit) =>
                    limit === AUTOMATION_INTERVAL_MIN_MINUTES ? `最小 ${limit} 分钟` : `最大 ${limit} 分钟`
                  }
                  data-test="automation-schedule-interval-input"
                  onValueChange={(next) => {
                    setEveryMinutes(next)
                    setFormError(null)
                  }}
                />
              ) : scheduleKind === 'daily' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">执行时间</span>
                  <TimePicker
                    label="执行时间"
                    hideLabel
                    value={timeValue}
                    format="24h"
                    minuteStep={5}
                    disabled={saving}
                    className="w-36"
                    data-test="automation-schedule-time-picker"
                    onChange={(next) => {
                      setTimeValue(next)
                      setFormError(null)
                    }}
                  />
                </div>
              ) : scheduleKind === 'weekly' ? (
                <div className="flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {WEEKDAY_LABELS.map((label, idx) => {
                      const active = weekdays.includes(idx)
                      return (
                        <button
                          key={label}
                          type="button"
                          disabled={saving}
                          aria-pressed={active}
                          onClick={() => toggleWeekday(idx)}
                          className={cn(
                            'inline-flex h-8 min-w-8 items-center justify-center rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                            active
                              ? 'bg-primary text-primary-foreground'
                              : 'border border-shell-line bg-shell-page text-foreground hover:bg-card'
                          )}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">执行时间</span>
                    <TimePicker
                      label="执行时间"
                      hideLabel
                      value={timeValue}
                      format="24h"
                      minuteStep={5}
                      disabled={saving}
                      className="w-36"
                      data-test="automation-schedule-time-picker"
                      onChange={(next) => {
                        setTimeValue(next)
                        setFormError(null)
                      }}
                    />
                  </div>
                </div>
              ) : scheduleKind === 'monthly' ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  <NumberField
                    label="每月日期"
                    hideLabel
                    value={dayOfMonth}
                    min={1}
                    max={31}
                    step={1}
                    largeStep={5}
                    prefix="每月 "
                    suffix=" 日"
                    scrub
                    size="sm"
                    disabled={saving}
                    style={{ '--number-field-width': '180px' } as CSSProperties}
                    limitHint={(_edge, limit) => (limit === 1 ? '最小 1 日' : '最大 31 日')}
                    data-test="automation-schedule-day-input"
                    onValueChange={(next) => {
                      setDayOfMonth(next)
                      setFormError(null)
                    }}
                  />
                  <TimePicker
                    label="执行时间"
                    hideLabel
                    value={timeValue}
                    format="24h"
                    minuteStep={5}
                    disabled={saving}
                    className="w-36"
                    data-test="automation-schedule-time-picker"
                    onChange={(next) => {
                      setTimeValue(next)
                      setFormError(null)
                    }}
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <input
                    id={cronId}
                    type="text"
                    aria-label="Cron 表达式"
                    data-test="automation-schedule-cron-input"
                    value={cronExpression}
                    disabled={saving}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="0 9 * * 1-5"
                    onChange={(e) => {
                      setCronExpression(e.target.value)
                      setFormError(null)
                    }}
                    className={cn(INLINE_INPUT_CLASS, 'w-full font-mono')}
                  />
                  <span className="font-mono text-[11px] text-muted-foreground">分 时 日 月 周</span>
                </div>
              )}
            </AnimatedSchedulePanel>
          </Tabs>
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          <span className="px-1 text-sm font-medium text-foreground">运行会话</span>
          {selectedSessionIds.length > 0 || pendingNewSessions.length > 0 ? (
            <div data-test="automation-selected-sessions" className="flex flex-wrap items-center gap-1.5">
              {selectedSessionIds.map((sessionId) => {
                const summary = sessionMap.get(sessionId)
                const missing = sessionsLoaded && !summary
                const label = summary?.title ?? (missing ? '已删除会话' : sessionId)
                return (
                  <span
                    key={sessionId}
                    data-test={`automation-session-chip-${sessionId}`}
                    className={cn(
                      'inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border pr-1.5 pl-2.5 text-xs font-medium',
                      missing
                        ? 'border-destructive/30 bg-destructive/10 text-destructive'
                        : 'border-shell-line bg-shell-ground/70 text-foreground'
                    )}
                  >
                    {missing ? (
                      <AlertCircle className="size-3.5 shrink-0" />
                    ) : (
                      <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="max-w-44 truncate">{label}</span>
                    <button
                      type="button"
                      disabled={saving}
                      aria-label={`移除会话 ${label}`}
                      onClick={() => removeExistingSession(sessionId)}
                      className={cn(
                        'inline-flex size-5 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                        missing
                          ? 'text-destructive/80 hover:bg-destructive/15 hover:text-destructive'
                          : 'text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground'
                      )}
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                )
              })}

              {pendingNewSessions.map((item, idx) => {
                const label = pendingNewSessions.length === 1 ? '新建会话' : `新建会话 ${idx + 1}`
                return (
                  <span
                    key={item.key}
                    data-test={`automation-new-session-chip-${idx}`}
                    className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-dashed border-border-strong bg-shell-page pr-1.5 pl-2.5 text-xs font-medium text-foreground"
                  >
                    <MessageSquarePlus className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{label}</span>
                    <button
                      type="button"
                      disabled={saving}
                      aria-label={`移除${label}`}
                      onClick={() => removePendingNewSession(item.key)}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors outline-none hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                )
              })}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger disabled={saving}>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  data-test="automation-add-existing-session"
                >
                  <MessageSquare className="size-3.5" />
                  添加已创建会话
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="z-[95] max-h-60 w-72">
                {sessions.length === 0 ? (
                  <DropdownMenuItem disabled>暂无已创建会话</DropdownMenuItem>
                ) : (
                  sessions.map((session) => {
                    const selected = selectedSessionIds.includes(session.id)
                    const atLimit = !selected && totalSelectedSessions >= AUTOMATION_MAX_SESSIONS
                    return (
                      <DropdownMenuItem
                        key={session.id}
                        closeOnSelect={false}
                        disabled={atLimit}
                        data-test={`automation-session-option-${session.id}`}
                        onSelect={() => toggleExistingSession(session.id)}
                        className="justify-between gap-2"
                      >
                        <span className="min-w-0 truncate">{session.title}</span>
                        {selected ? (
                          <Check className="size-3.5 shrink-0 text-foreground" />
                        ) : (
                          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                            {formatShortTime(session.modified)}
                          </span>
                        )}
                      </DropdownMenuItem>
                    )
                  })
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving || totalSelectedSessions >= AUTOMATION_MAX_SESSIONS}
              data-test="automation-add-new-session"
              onClick={handleAddNewSession}
            >
              <MessageSquarePlus className="size-3.5" />
              新建会话
            </Button>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="px-1 text-sm font-medium text-foreground">推送到微信 / QQ</span>
          {mergedTargets.length === 0 ? (
            <p className="rounded-xl border border-shell-line bg-shell-ground/60 px-3 py-2.5 text-xs text-muted-foreground">
              请先在设置 → IM 入口绑定账号
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {mergedTargets.map((target) => {
                const key = targetKey(target)
                const selected = selectedTargetKeys.includes(key)
                const ChannelIcon = target.channel === 'wechat' ? MessageCircle : MessageSquare
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={saving}
                    aria-pressed={selected}
                    data-test={`automation-push-target-${key}`}
                    onClick={() => toggleTarget(key)}
                    className={cn(
                      'inline-flex h-8 max-w-full items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                      selected
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-shell-line bg-shell-ground/70 text-foreground hover:bg-shell-ground'
                    )}
                  >
                    <ChannelIcon className="size-3.5 shrink-0" />
                    <span className="truncate">{target.label}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {formError ? (
          <div
            role="alert"
            data-test="automation-modal-error"
            className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-destructive" />
            <span className="min-w-0 flex-1 wrap-anywhere">{formError}</span>
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          data-test="automation-modal-cancel"
          onClick={onClose}
        >
          取消
        </Button>
        <Button type="submit" size="sm" variant="primary" busy={saving} data-test="automation-modal-save">
          {isEditing ? '保存' : '创建'}
        </Button>
      </div>
    </form>
  )
}

export function AutomationModal({
  open,
  initialRule,
  initialTemplate = null,
  pushTargets,
  onClose,
  onSaved,
}: AutomationModalProps) {
  const saving = useAutomationsStore((s) => s.saving)
  const formKey = initialRule ? `edit-${initialRule.id}` : initialTemplate ? `tpl-${initialTemplate.id}` : 'create'

  const modal = (
    <MorphingModal
      viewId={open ? 'automation-editor' : null}
      placement="center"
      recede={false}
      ariaLabel={initialRule ? '编辑自动化' : '新建自动化'}
      onClose={() => {
        if (!saving) onClose()
      }}
      className="w-full max-w-[min(36rem,calc(100vw-2rem))]"
    >
      {open ? (
        <AutomationForm
          key={formKey}
          initialRule={initialRule}
          initialTemplate={initialTemplate}
          pushTargets={pushTargets}
          onClose={onClose}
          onSaved={onSaved}
        />
      ) : null}
    </MorphingModal>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
