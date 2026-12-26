import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { Button } from '@/components/motion/button/base'
import { TruncatedText } from '@/components/motion/truncated-text'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useRagStore } from '@/stores/rag-store'

type ObsTab = 'tasks' | 'logs' | 'system'

const TASK_STATUS: Record<string, { label: string; dot: string }> = {
  queued: { label: '排队中', dot: 'bg-muted-foreground/50' },
  running: { label: '运行中', dot: 'bg-warning' },
  done: { label: '完成', dot: 'bg-success' },
  failed: { label: '失败', dot: 'bg-destructive' },
  aborted: { label: '已中止', dot: 'bg-muted-foreground/50' },
  interrupted: { label: '已中断', dot: 'bg-warning' },
}

const LOG_LEVELS = [
  { id: 'all', label: '全部级别' },
  { id: 'warn', label: 'Warn+' },
  { id: 'error', label: '仅 Error' },
] as const

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(iso: string | null): string {
  if (!iso) return '-'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}:${ss}`
}

function TasksSubView() {
  const tasks = useRagStore((s) => s.tasks)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  if (tasks.length === 0) {
    return (
      <div
        className="flex min-h-56 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60 text-sm text-muted-foreground"
        data-test="tasks-empty"
      >
        暂无后台任务记录
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-border" data-test="tasks-list">
      {tasks.map((task) => {
        const meta = TASK_STATUS[task.status] ?? { label: task.status, dot: 'bg-muted-foreground/50' }
        const open = expandedId === task.id
        return (
          <div key={task.id} className="border-b border-border px-4 py-3 last:border-b-0" data-test="task-row">
            <div className="flex min-w-0 items-center gap-3">
              <TruncatedText className="min-w-0 flex-1 text-sm font-medium text-foreground" tooltipText={task.title}>
                {task.title}
              </TruncatedText>
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span className={cn('size-1.5 rounded-full', meta.dot)} />
                {meta.label}
              </span>
              <time dateTime={task.created} className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {formatTime(task.created)}
              </time>
              {task.report ? (
                <button
                  type="button"
                  onClick={() => setExpandedId(open ? null : task.id)}
                  className="shrink-0 text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  {open ? '收起' : '报告'}
                </button>
              ) : null}
            </div>
            {task.report ? (
              <AgentDisclosure open={open}>
                <pre className="mt-2 max-h-60 overflow-auto rounded-xl bg-shell-ground p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-foreground">
                  {task.report}
                </pre>
              </AgentDisclosure>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function LogsSubView() {
  const logs = useRagStore((s) => s.logs)
  const logsLoading = useRagStore((s) => s.logsLoading)
  const logScope = useRagStore((s) => s.logScope)
  const logLevel = useRagStore((s) => s.logLevel)
  const loadLogs = useRagStore((s) => s.loadLogs)

  const scopes = logs?.scopes ?? []
  const entries = logs?.entries ?? []

  return (
    <div className="flex flex-col gap-3" data-test="logs-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1 rounded-xl bg-shell-ground p-1" role="group" aria-label="日志级别">
            {LOG_LEVELS.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={logLevel === item.id}
                onClick={() => loadLogs(logScope, item.id)}
                className={cn(
                  'h-6 rounded-lg px-2 text-xs font-medium transition-colors',
                  logLevel === item.id
                    ? 'bg-shell-page text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div
            className="flex flex-wrap items-center gap-1 rounded-xl bg-shell-ground p-1"
            role="group"
            aria-label="日志域"
          >
            <button
              type="button"
              aria-pressed={logScope === 'all'}
              onClick={() => loadLogs('all', logLevel)}
              className={cn(
                'h-6 rounded-lg px-2 text-xs font-medium transition-colors',
                logScope === 'all'
                  ? 'bg-shell-page text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              全部域
            </button>
            {scopes.map((scope) => (
              <button
                key={scope}
                type="button"
                aria-pressed={logScope === scope}
                onClick={() => loadLogs(scope, logLevel)}
                className={cn(
                  'h-6 rounded-lg px-2 font-mono text-xs transition-colors',
                  logScope === scope
                    ? 'bg-shell-page text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {scope}
              </button>
            ))}
          </div>
        </div>

        <Button
          size="sm"
          variant="secondary"
          className="h-8 gap-1.5 text-xs"
          busy={logsLoading}
          aria-label={logsLoading ? '刷新日志中' : '刷新日志'}
          onClick={() => loadLogs()}
        >
          <RefreshCw className="size-3.5" />
          刷新
        </Button>
      </div>

      {entries.length === 0 ? (
        <div
          className="flex min-h-56 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60 text-sm text-muted-foreground"
          data-test="logs-empty"
        >
          暂无匹配的日志条目
        </div>
      ) : (
        <div
          className="max-h-[58vh] [scrollbar-gutter:stable] overflow-auto rounded-2xl border border-border bg-shell-ground/50 font-mono text-xs"
          data-test="logs-list"
        >
          {entries.map((entry, idx) => (
            <div
              key={`${entry.timestamp}-${idx}`}
              className="flex items-start gap-2.5 border-b border-border/60 px-3.5 py-2 last:border-b-0"
            >
              <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{entry.timestamp}</span>
              <span
                className={cn(
                  'w-11 shrink-0 text-[11px] font-medium uppercase',
                  entry.level === 'error'
                    ? 'text-destructive'
                    : entry.level === 'warn'
                      ? 'text-warning'
                      : 'text-muted-foreground'
                )}
              >
                {entry.level}
              </span>
              <span className="shrink-0 rounded bg-shell-page px-1.5 py-0.5 text-[11px] text-foreground">
                {entry.scope}
              </span>
              <span className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap text-foreground">{entry.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function SystemSubView() {
  const overview = useRagStore((s) => s.overview)

  const ragRows = [
    { label: '嵌入模型', value: overview?.ragConfig.embedModel ?? '—', mono: true },
    { label: '重排模型', value: overview?.ragConfig.rerankModel ?? '—', mono: true },
    { label: 'OCR 模型', value: overview?.ragConfig.ocrModel ?? '—', mono: true },
    { label: '作答模型', value: overview?.ragConfig.llmModel ?? '—', mono: true },
    { label: '切块窗口', value: overview ? keepPairs(`${overview.ragConfig.windowChars} 字`) : '—' },
    { label: '窗口重叠', value: overview ? keepPairs(`${overview.ragConfig.windowOverlap} 字`) : '—' },
    { label: '向量候选数', value: overview ? String(overview.ragConfig.denseCandidates) : '—' },
    { label: '默认 Top-R', value: overview ? String(overview.ragConfig.topR) : '—' },
  ]

  const memoryRows = [
    { label: 'MEMORY.md', value: overview ? formatBytes(overview.memory.memoryBytes) : '—' },
    { label: '专题文件数', value: overview ? keepPairs(`${overview.memory.topicCount} 份`) : '—' },
    {
      label: 'FTS5 索引',
      value: overview ? (overview.memory.indexExists ? formatBytes(overview.memory.indexBytes) : '未生成') : '—',
    },
    { label: '日志文件', value: overview ? overview.memory.logFilePath || '未启用' : '—', mono: true },
  ]

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-test="system-view">
      <section className="overflow-hidden rounded-2xl border border-border">
        <header className="border-b border-border bg-shell-ground/60 px-4 py-2.5 text-xs font-medium text-muted-foreground">
          RAG 管道只读参数
        </header>
        <div className="divide-y divide-border">
          {ragRows.map((row) => (
            <div key={row.label} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
              <span className="shrink-0 text-muted-foreground">{row.label}</span>
              <span className={cn('min-w-0 truncate text-right text-foreground tabular-nums', row.mono && 'font-mono')}>
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-border">
        <header className="border-b border-border bg-shell-ground/60 px-4 py-2.5 text-xs font-medium text-muted-foreground">
          记忆索引与日志存储
        </header>
        <div className="divide-y divide-border">
          {memoryRows.map((row) => (
            <div key={row.label} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
              <span className="shrink-0 text-muted-foreground">{row.label}</span>
              <TruncatedText
                mode="middle"
                className={cn('max-w-[70%] min-w-0 text-right text-foreground tabular-nums', row.mono && 'font-mono')}
                tooltipText={row.value}
              >
                {row.value}
              </TruncatedText>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

export function ObservabilityPanel() {
  const [subTab, setSubTab] = useState<ObsTab>('tasks')
  const loadTasks = useRagStore((s) => s.loadTasks)
  const loadLogs = useRagStore((s) => s.loadLogs)
  const loadOverview = useRagStore((s) => s.loadOverview)

  useEffect(() => {
    if (subTab === 'tasks') loadTasks()
    else if (subTab === 'logs') loadLogs()
    else loadOverview()
  }, [subTab, loadTasks, loadLogs, loadOverview])

  const tabs: Array<{ id: ObsTab; label: string }> = [
    { id: 'tasks', label: '后台任务' },
    { id: 'logs', label: '运行日志' },
    { id: 'system', label: '管道与索引' },
  ]

  return (
    <div className="flex flex-col gap-4" data-test="observability-panel">
      <div
        className="flex items-center gap-1 self-start rounded-xl bg-shell-ground p-1"
        role="tablist"
        aria-label="运行观测视图"
      >
        {tabs.map((tab) => {
          const active = subTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-test={`obs-tab-${tab.id}`}
              onClick={() => setSubTab(tab.id)}
              className={cn(
                'h-7 rounded-lg px-3 text-xs font-medium transition-colors',
                active ? 'bg-shell-page text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      {subTab === 'tasks' ? <TasksSubView /> : null}
      {subTab === 'logs' ? <LogsSubView /> : null}
      {subTab === 'system' ? <SystemSubView /> : null}
    </div>
  )
}
