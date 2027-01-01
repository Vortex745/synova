import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  CheckCheck,
  Clock,
  Inbox,
  MessageCircle,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/motion/button/base'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { cn } from '@/lib/utils'
import { useAutomationsStore } from '@/stores/automations-store'
import type {
  AutomationImDeliveryResult,
  AutomationPushTarget,
  AutomationRuleView,
  AutomationRunStatus,
} from '../../../../shared/protocol.ts'
import { AutomationModal } from './automation-modal.tsx'
import {
  AUTOMATION_TEMPLATES,
  formatNextRunTime,
  formatScheduleLabel,
  formatShortTime,
  type AutomationTemplate,
} from './schedule-format.ts'

export interface AutomationsViewProps {
  onOpenSession: (sessionId: string) => void
}

type MainTab = 'inbox' | 'rules'
type InboxFilter = 'active' | 'archived'

function statusDotClass(status: AutomationRunStatus): string {
  if (status === 'running') return 'bg-amber-500 animate-pulse'
  if (status === 'done') return 'bg-success'
  return 'bg-destructive'
}

function summarizePushTargets(targets: AutomationPushTarget[]): Array<{
  channel: 'wechat' | 'qq'
  label: string
  title: string
}> {
  const grouped: Record<'wechat' | 'qq', string[]> = { wechat: [], qq: [] }
  for (const target of targets) {
    grouped[target.channel].push(target.label)
  }
  const items: Array<{ channel: 'wechat' | 'qq'; label: string; title: string }> = []
  for (const channel of ['wechat', 'qq'] as const) {
    const labels = grouped[channel]
    if (labels.length === 0) continue
    const base = channel === 'wechat' ? '微信' : 'QQ'
    items.push({
      channel,
      label: labels.length > 1 ? `${base} ${labels.length}` : base,
      title: labels.join('、'),
    })
  }
  return items
}

function DeliveryBadge({ delivery }: { delivery: AutomationImDeliveryResult }) {
  const channelLabel = delivery.channel === 'wechat' ? '微信' : 'QQ'
  const sent = delivery.status === 'sent'
  const Icon = delivery.channel === 'wechat' ? MessageCircle : MessageSquare
  const tooltip = sent ? `${delivery.label} · 已推送` : delivery.error || `${delivery.label} · 推送失败`
  return (
    <span
      title={tooltip}
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
        sent
          ? 'border-shell-line bg-shell-page text-muted-foreground'
          : 'border-destructive/30 bg-destructive/10 text-destructive'
      )}
    >
      <Icon className="size-3 shrink-0" />
      <span className="truncate">
        {channelLabel} {sent ? '已推送' : '推送失败'}
      </span>
    </span>
  )
}

export function AutomationsView({ onOpenSession }: AutomationsViewProps) {
  const rules = useAutomationsStore((s) => s.rules)
  const runs = useAutomationsStore((s) => s.runs)
  const unreadCount = useAutomationsStore((s) => s.unreadCount)
  const pushTargets = useAutomationsStore((s) => s.pushTargets)
  const sessions = useAutomationsStore((s) => s.sessions)
  const sessionsLoaded = useAutomationsStore((s) => s.sessionsLoaded)
  const runningRuleIds = useAutomationsStore((s) => s.runningRuleIds)
  const error = useAutomationsStore((s) => s.error)
  const init = useAutomationsStore((s) => s.init)
  const clearError = useAutomationsStore((s) => s.clearError)
  const toggleRule = useAutomationsStore((s) => s.toggleRule)
  const deleteRule = useAutomationsStore((s) => s.deleteRule)
  const runNow = useAutomationsStore((s) => s.runNow)
  const markRunRead = useAutomationsStore((s) => s.markRunRead)
  const markAllRead = useAutomationsStore((s) => s.markAllRead)
  const archiveRun = useAutomationsStore((s) => s.archiveRun)
  const openSession = useAutomationsStore((s) => s.openSession)

  const [tab, setTab] = useState<MainTab>('inbox')
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('active')
  const [modalOpen, setModalOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<AutomationRuleView | null>(null)
  const [selectedTemplate, setSelectedTemplate] = useState<AutomationTemplate | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => init(), [init])

  const visibleRuns = useMemo(
    () => runs.filter((run) => (inboxFilter === 'archived' ? Boolean(run.archivedAt) : !run.archivedAt)),
    [runs, inboxFilter]
  )

  const sessionTitleById = useMemo(() => new Map(sessions.map((session) => [session.id, session.title])), [sessions])

  const openCreateModal = (template: AutomationTemplate | null = null) => {
    clearError()
    setEditingRule(null)
    setSelectedTemplate(template)
    setModalOpen(true)
  }

  const openEditModal = (rule: AutomationRuleView) => {
    clearError()
    setSelectedTemplate(null)
    setEditingRule(rule)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditingRule(null)
    setSelectedTemplate(null)
  }

  const handleSaved = () => {
    const wasEditing = Boolean(editingRule)
    closeModal()
    setTab('rules')
    toast(wasEditing ? '已保存自动化' : '已创建自动化')
  }

  const handleOpenSession = async (runId: string) => {
    const sessionId = await openSession(runId)
    if (sessionId) onOpenSession(sessionId)
  }

  const handleRunNow = async (rule: AutomationRuleView) => {
    const ok = await runNow(rule.id)
    if (ok) toast(`已触发「${rule.name}」`)
  }

  const handleDeleteClick = async (rule: AutomationRuleView) => {
    if (confirmDeleteId !== rule.id) {
      setConfirmDeleteId(rule.id)
      return
    }
    const ok = await deleteRule(rule.id)
    if (ok) {
      setConfirmDeleteId(null)
      toast('已删除自动化')
    }
  }

  return (
    <div
      data-test="automations-view"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-shell-page"
    >
      <Tabs
        variant="segment"
        value={tab}
        onValueChange={(next) => {
          setTab(next)
          setConfirmDeleteId(null)
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="shrink-0 border-b border-shell-line px-4 py-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
            <TabsList className="bg-shell-ground" wrapperClassName="w-auto">
              <TabsTrigger
                value="inbox"
                data-test="automations-tab-inbox"
                className="h-7 gap-1.5 px-3 text-xs text-foreground/70 hover:text-foreground"
              >
                <span>收件箱</span>
                {unreadCount > 0 ? <span className="tabular-nums">{unreadCount}</span> : null}
              </TabsTrigger>
              <TabsTrigger
                value="rules"
                data-test="automations-tab-rules"
                className="h-7 gap-1.5 px-3 text-xs text-foreground/70 hover:text-foreground"
              >
                <span>规则</span>
                {rules.length > 0 ? <span className="tabular-nums">{rules.length}</span> : null}
              </TabsTrigger>
            </TabsList>

            <Button
              type="button"
              variant="primary"
              size="sm"
              data-test="automations-create"
              onClick={() => openCreateModal()}
            >
              <Plus className="size-3.5" />
              新建自动化
            </Button>
          </div>
        </div>

        {error && !modalOpen ? (
          <div
            role="alert"
            className="mx-4 mt-3 flex shrink-0 items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive sm:mx-6"
          >
            <span className="min-w-0 flex-1 wrap-anywhere">{error}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={clearError}
              className="shrink-0 rounded-md p-0.5 text-destructive/80 transition-colors outline-none hover:bg-destructive/15 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-4 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-3">
            <TabsContent value="inbox" className="mt-0 flex min-w-0 flex-col gap-3">
              <div data-test="automations-inbox" className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-0.5 rounded-full bg-shell-ground p-0.5">
                    {(
                      [
                        { value: 'active', label: '待处理' },
                        { value: 'archived', label: '已归档' },
                      ] as const
                    ).map((item) => {
                      const active = inboxFilter === item.value
                      return (
                        <button
                          key={item.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setInboxFilter(item.value)}
                          className={cn(
                            'inline-flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            active
                              ? 'bg-shell-page text-foreground shadow-xs ring-1 ring-shell-line ring-inset'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {item.label}
                        </button>
                      )
                    })}
                  </div>

                  {unreadCount > 0 && inboxFilter === 'active' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2.5 text-xs"
                      onClick={() => void markAllRead()}
                    >
                      <CheckCheck className="size-3.5" />
                      全部已读
                    </Button>
                  ) : null}
                </div>

                {visibleRuns.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-shell-line bg-shell-ground/40 px-6 py-16 text-center">
                    <Inbox className="size-6 text-muted-foreground/60" />
                    <span className="text-sm text-muted-foreground">
                      {inboxFilter === 'archived' ? '暂无已归档记录' : '暂无运行记录'}
                    </span>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-col gap-2.5">
                    {visibleRuns.map((run) => {
                      const unread = run.status !== 'running' && !run.readAt && !run.archivedAt
                      const bodyText =
                        run.status === 'failed'
                          ? run.error || run.summary || '执行失败'
                          : run.summary || (run.status === 'running' ? '执行中…' : '')
                      return (
                        <article
                          key={run.id}
                          data-test="automation-run-card"
                          className={cn(
                            'flex min-w-0 flex-col gap-2.5 rounded-2xl border p-4 transition-colors',
                            unread ? 'border-border-strong bg-shell-ground' : 'border-shell-line bg-shell-ground/60'
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span
                                aria-hidden="true"
                                className={cn('size-2 shrink-0 rounded-full', statusDotClass(run.status))}
                              />
                              <span className="truncate text-sm font-medium text-foreground">{run.automationName}</span>
                              {unread ? (
                                <span aria-label="未读" className="size-1.5 shrink-0 rounded-full bg-primary" />
                              ) : null}
                              {run.trigger === 'manual' ? (
                                <span className="shrink-0 rounded-full border border-shell-line bg-shell-page px-2 py-0.5 text-[11px] text-muted-foreground">
                                  手动
                                </span>
                              ) : null}
                              {run.sessionId && sessionTitleById.has(run.sessionId) ? (
                                <span
                                  title={sessionTitleById.get(run.sessionId)}
                                  className="inline-flex max-w-40 shrink-0 items-center gap-1 rounded-full border border-shell-line bg-shell-page px-2 py-0.5 text-[11px] text-muted-foreground"
                                >
                                  <MessageSquare className="size-3 shrink-0" />
                                  <span className="truncate">{sessionTitleById.get(run.sessionId)}</span>
                                </span>
                              ) : null}
                            </div>
                            <time
                              dateTime={run.startedAt}
                              className="shrink-0 text-xs text-muted-foreground tabular-nums"
                            >
                              {formatShortTime(run.startedAt)}
                            </time>
                          </div>

                          {bodyText ? (
                            <p
                              className={cn(
                                'line-clamp-3 text-xs leading-5 wrap-anywhere',
                                run.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'
                              )}
                            >
                              {bodyText}
                            </p>
                          ) : null}

                          {run.imDelivery.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {run.imDelivery.map((delivery) => (
                                <DeliveryBadge
                                  key={`${delivery.channel}:${delivery.chatId}:${delivery.sentAt}`}
                                  delivery={delivery}
                                />
                              ))}
                            </div>
                          ) : null}

                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {run.sessionId && (!sessionsLoaded || sessionTitleById.has(run.sessionId)) ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 px-2.5 text-xs"
                                data-test="automation-run-open-session"
                                onClick={() => void handleOpenSession(run.id)}
                              >
                                打开对话
                              </Button>
                            ) : null}
                            {unread ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-8 px-2.5 text-xs sm:h-7"
                                data-test="automation-run-mark-read"
                                onClick={() => void markRunRead(run.id)}
                              >
                                标为已读
                              </Button>
                            ) : null}
                            {run.status !== 'running' ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-8 px-2.5 text-xs sm:h-7"
                                data-test="automation-run-archive"
                                onClick={() => void archiveRun(run.id, !run.archivedAt)}
                              >
                                {run.archivedAt ? (
                                  <>
                                    <ArchiveRestore className="size-3.5" />
                                    恢复
                                  </>
                                ) : (
                                  <>
                                    <Archive className="size-3.5" />
                                    归档
                                  </>
                                )}
                              </Button>
                            ) : null}
                          </div>
                        </article>
                      )
                    })}
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="rules" className="mt-0 flex min-w-0 flex-col gap-3">
              <div data-test="automations-rules" className="flex min-w-0 flex-col gap-2.5">
                {rules.length === 0 ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    {AUTOMATION_TEMPLATES.map((template) => (
                      <button
                        key={template.id}
                        type="button"
                        data-test="automation-template-card"
                        onClick={() => openCreateModal(template)}
                        className="flex min-w-0 cursor-pointer flex-col gap-2 rounded-2xl border border-shell-line bg-shell-ground/60 p-4 text-left transition-colors outline-none hover:border-border-strong hover:bg-shell-ground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                      >
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium text-foreground">{template.name}</span>
                        </div>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {formatScheduleLabel(template.schedule)}
                        </span>
                        <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">{template.prompt}</p>
                      </button>
                    ))}
                  </div>
                ) : (
                  rules.map((rule) => {
                    const isRunning = Boolean(runningRuleIds[rule.id])
                    const confirmingDelete = confirmDeleteId === rule.id
                    const pushChips = summarizePushTargets(rule.pushTargets)
                    return (
                      <article
                        key={rule.id}
                        data-test="automation-rule-card"
                        className="flex min-w-0 flex-col gap-3 rounded-2xl border border-shell-line bg-shell-ground/60 p-4"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{rule.name}</h3>
                          <SettingSwitch
                            checked={rule.enabled}
                            aria-label={`启用 ${rule.name}`}
                            data-test="automation-rule-toggle"
                            onCheckedChange={(checked) => void toggleRule(rule.id, checked)}
                          />
                        </div>

                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1 tabular-nums">
                            <Clock className="size-3.5 shrink-0" />
                            {formatScheduleLabel(rule.schedule)}
                          </span>

                          {rule.enabled ? (
                            <span className="tabular-nums">下次 {formatNextRunTime(rule.nextRunAt)}</span>
                          ) : null}

                          {rule.sessionIds.length === 0 ? (
                            <span
                              data-test="automation-rule-session-empty"
                              className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive"
                            >
                              <AlertCircle className="size-3 shrink-0" />
                              未绑定会话
                            </span>
                          ) : (
                            <>
                              {rule.sessionIds.slice(0, 2).map((sessionId) => {
                                const title = sessionTitleById.get(sessionId)
                                const missing = sessionsLoaded && !title
                                const display = title ?? (missing ? '已删除会话' : sessionId)
                                return (
                                  <span
                                    key={sessionId}
                                    title={display}
                                    data-test={
                                      missing ? 'automation-rule-session-deleted' : 'automation-rule-session-chip'
                                    }
                                    className={cn(
                                      'inline-flex max-w-44 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
                                      missing
                                        ? 'border-destructive/30 bg-destructive/10 text-destructive'
                                        : 'border-shell-line bg-shell-page'
                                    )}
                                  >
                                    {missing ? (
                                      <AlertCircle className="size-3 shrink-0" />
                                    ) : (
                                      <MessageSquare className="size-3 shrink-0" />
                                    )}
                                    <span className="truncate">{display}</span>
                                  </span>
                                )
                              })}
                              {rule.sessionIds.length > 2 ? (
                                <span
                                  title={rule.sessionIds
                                    .map((id) => sessionTitleById.get(id) ?? (sessionsLoaded ? '已删除会话' : id))
                                    .join('、')}
                                  className="inline-flex items-center rounded-full border border-shell-line bg-shell-page px-2 py-0.5 text-[11px] tabular-nums"
                                >
                                  +{rule.sessionIds.length - 2}
                                </span>
                              ) : null}
                            </>
                          )}

                          {pushChips.map((chip) => {
                            const Icon = chip.channel === 'wechat' ? MessageCircle : MessageSquare
                            return (
                              <span
                                key={chip.channel}
                                title={chip.title}
                                className="inline-flex items-center gap-1 rounded-full border border-shell-line bg-shell-page px-2 py-0.5 text-[11px]"
                              >
                                <Icon className="size-3 shrink-0" />
                                <span className="tabular-nums">{chip.label}</span>
                              </span>
                            )
                          })}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            busy={isRunning}
                            data-test="automation-rule-run-now"
                            onClick={() => void handleRunNow(rule)}
                          >
                            <Play className="size-3" />
                            立即运行
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2.5 text-xs"
                            data-test="automation-rule-edit"
                            onClick={() => openEditModal(rule)}
                          >
                            <Pencil className="size-3" />
                            编辑
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={cn(
                              'h-7 px-2.5 text-xs',
                              confirmingDelete && 'bg-destructive/10 text-destructive hover:bg-destructive/15'
                            )}
                            data-test="automation-rule-delete"
                            onClick={() => void handleDeleteClick(rule)}
                          >
                            <Trash2 className="size-3" />
                            {confirmingDelete ? '确认删除' : '删除'}
                          </Button>
                          {confirmingDelete ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-xs"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </Button>
                          ) : null}
                        </div>
                      </article>
                    )
                  })
                )}
              </div>
            </TabsContent>
          </div>
        </div>
      </Tabs>

      <AutomationModal
        open={modalOpen}
        initialRule={editingRule}
        initialTemplate={selectedTemplate}
        pushTargets={pushTargets}
        onClose={closeModal}
        onSaved={handleSaved}
      />
    </div>
  )
}
