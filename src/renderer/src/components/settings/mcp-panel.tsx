import { ArrowLeft, Plug, Plus, RefreshCw, Upload } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Button } from '@/components/motion/button/base'
import { Input } from '@/components/motion/input'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { cn } from '@/lib/utils'
import { useMcpStore } from '@/stores/mcp-store'
import type { McpServerInput, McpServerView, McpTransportType } from '../../../../shared/protocol'

type McpViewState = { kind: 'list' } | { kind: 'form'; editing?: McpServerView } | { kind: 'import' }

const POLL_DELAYS_MS = [600, 1500, 3000] as const

const TEXTAREA_CLASS =
  'w-full rounded-xl border border-border bg-shell-page px-3.5 py-2 font-mono text-xs leading-5 text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-foreground/40 focus:ring-2 focus:ring-ring/40'

function formatKeyValues(record?: Record<string, string>): string {
  if (!record) return ''
  return Object.entries(record)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}

function parseKeyValues(text: string, label: string): { value?: Record<string, string>; error?: string } {
  const out: Record<string, string> = {}
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) {
      return { error: `${label}第 ${i + 1} 行格式应为 KEY=VALUE` }
    }
    const key = line.slice(0, eqIndex).trim()
    if (!key) {
      return { error: `${label}第 ${i + 1} 行键名不能为空` }
    }
    out[key] = line.slice(eqIndex + 1)
  }
  return { value: Object.keys(out).length > 0 ? out : undefined }
}

function parseArgs(text: string): string[] | undefined {
  const args = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return args.length > 0 ? args : undefined
}

function serverTargetText(server: McpServerView): string {
  if (server.type === 'http') return server.url
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
}

function statusMeta(server: McpServerView): { dotClass: string; label: string } {
  if (server.status === 'connected') {
    return { dotClass: 'bg-success', label: `已连接 · ${server.toolCount} 个工具` }
  }
  if (server.status === 'disabled') {
    return { dotClass: 'bg-muted-foreground/50', label: '已停用' }
  }
  if (server.status === 'error') {
    return { dotClass: 'bg-destructive', label: '异常' }
  }
  return { dotClass: 'bg-warning', label: '连接中' }
}

function TransportToggle({ value, onChange }: { value: McpTransportType; onChange: (next: McpTransportType) => void }) {
  const options: ReadonlyArray<{ value: McpTransportType; label: string; testId: string }> = [
    { value: 'stdio', label: 'Stdio', testId: 'mcp-form-type-stdio' },
    { value: 'http', label: 'HTTP', testId: 'mcp-form-type-http' },
  ]
  const buttonRefs = useRef<Partial<Record<McpTransportType, HTMLButtonElement | null>>>({})

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = options.findIndex((o) => o.value === value)
    let next: (typeof options)[number] | undefined
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = options[(idx + 1) % options.length]
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
      next = options[(idx - 1 + options.length) % options.length]
    if (!next) return
    event.preventDefault()
    onChange(next.value)
    buttonRefs.current[next.value]?.focus({ preventScroll: true })
  }

  return (
    <div
      role="radiogroup"
      aria-label="传输协议"
      onKeyDown={onKeyDown}
      className="inline-flex w-fit items-center gap-0.5 rounded-xl bg-foreground/[0.06] p-0.5 dark:bg-foreground/[0.07]"
    >
      {options.map((opt) => {
        const selected = opt.value === value
        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[opt.value] = el
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            data-test={opt.testId}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex h-7 items-center justify-center rounded-[10px] px-3 font-mono text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
              selected
                ? 'bg-shell-page text-foreground shadow-xs ring-1 ring-shell-line ring-inset dark:bg-foreground/[0.14]'
                : 'text-foreground/70 hover:text-foreground'
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

function McpFormView({
  editing,
  onBack,
  onSaved,
}: {
  editing?: McpServerView
  onBack: () => void
  onSaved: (appliedImmediately: boolean) => void
}) {
  const save = useMcpStore((s) => s.save)
  const [type, setType] = useState<McpTransportType>(editing?.type ?? 'stdio')
  const [name, setName] = useState(editing?.name ?? '')
  const [command, setCommand] = useState(editing?.type === 'stdio' ? editing.command : '')
  const [argsText, setArgsText] = useState(editing?.type === 'stdio' ? (editing.args ?? []).join('\n') : '')
  const [cwd, setCwd] = useState(editing?.type === 'stdio' ? (editing.cwd ?? '') : '')
  const [envText, setEnvText] = useState(editing?.type === 'stdio' ? formatKeyValues(editing.env) : '')
  const [url, setUrl] = useState(editing?.type === 'http' ? editing.url : '')
  const [headersText, setHeadersText] = useState(editing?.type === 'http' ? formatKeyValues(editing.headers) : '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [timeoutText, setTimeoutText] = useState(editing?.timeout !== undefined ? String(editing.timeout) : '')
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setFormError(null)
    const trimmedName = name.trim()
    if (!/^[A-Za-z0-9_-]+$/.test(trimmedName)) {
      setFormError('服务名仅支持字母、数字、下划线和连字符')
      return
    }
    let timeout: number | undefined
    if (timeoutText.trim() !== '') {
      const parsed = Number(timeoutText.trim())
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setFormError('超时时间需为正数')
        return
      }
      timeout = parsed
    }

    const common = {
      name: trimmedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(editing?.enabled !== undefined ? { enabled: editing.enabled } : {}),
    }

    let server: McpServerInput
    if (type === 'stdio') {
      const trimmedCommand = command.trim()
      if (!trimmedCommand) {
        setFormError('请填写启动命令')
        return
      }
      const parsedEnv = parseKeyValues(envText, '环境变量')
      if (parsedEnv.error) {
        setFormError(parsedEnv.error)
        return
      }
      const args = parseArgs(argsText)
      server = {
        ...common,
        type: 'stdio',
        command: trimmedCommand,
        ...(args ? { args } : {}),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        ...(parsedEnv.value ? { env: parsedEnv.value } : {}),
      }
    } else {
      const trimmedUrl = url.trim()
      if (!trimmedUrl) {
        setFormError('请填写服务地址')
        return
      }
      const parsedHeaders = parseKeyValues(headersText, '请求头')
      if (parsedHeaders.error) {
        setFormError(parsedHeaders.error)
        return
      }
      server = {
        ...common,
        type: 'http',
        url: trimmedUrl,
        ...(parsedHeaders.value ? { headers: parsedHeaders.value } : {}),
      }
    }

    setSaving(true)
    const result = await save({
      ...(editing ? { originalName: editing.name } : {}),
      server,
    })
    setSaving(false)
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    onSaved(result.appliedImmediately)
  }

  const inputClassNames = { field: 'h-9 rounded-xl bg-shell-page', input: 'text-sm' }
  const monoInputClassNames = { field: 'h-9 rounded-xl bg-shell-page', input: 'font-mono text-sm' }

  return (
    <form data-test="mcp-form" onSubmit={(e) => void handleSubmit(e)} className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <Button size="sm" variant="ghost" className="-ml-2 shrink-0 gap-1.5" onClick={onBack}>
          <ArrowLeft className="size-3.5" />
          返回列表
        </Button>
        <span className="text-sm font-medium text-foreground">{editing ? '编辑服务' : '新增服务'}</span>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl border border-shell-line bg-shell-ground/70 p-4">
        <div className="flex flex-col gap-1.5">
          <span className="px-1 text-sm font-medium text-foreground">传输协议</span>
          <TransportToggle value={type} onChange={setType} />
        </div>

        <Input
          label="服务名"
          value={name}
          onChange={setName}
          placeholder="github"
          data-test="mcp-form-name"
          classNames={monoInputClassNames}
        />

        {type === 'stdio' ? (
          <>
            <Input
              label="命令"
              value={command}
              onChange={setCommand}
              placeholder="npx"
              data-test="mcp-form-command"
              classNames={monoInputClassNames}
            />
            <label className="flex flex-col gap-1.5">
              <span className="px-1 text-sm font-medium text-foreground">参数（每行一个）</span>
              <textarea
                rows={3}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\n.'}
                className={TEXTAREA_CLASS}
              />
            </label>
            <Input
              label="工作目录"
              value={cwd}
              onChange={setCwd}
              placeholder="/path/to/dir"
              classNames={monoInputClassNames}
            />
            <label className="flex flex-col gap-1.5">
              <span className="px-1 text-sm font-medium text-foreground">环境变量（KEY=VALUE）</span>
              <textarea
                rows={3}
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
                placeholder={'API_TOKEN=${MY_TOKEN}'}
                className={TEXTAREA_CLASS}
              />
            </label>
          </>
        ) : (
          <>
            <Input
              label="地址"
              value={url}
              onChange={setUrl}
              placeholder="https://example.com/mcp"
              data-test="mcp-form-url"
              classNames={monoInputClassNames}
            />
            <label className="flex flex-col gap-1.5">
              <span className="px-1 text-sm font-medium text-foreground">请求头（KEY=VALUE）</span>
              <textarea
                rows={3}
                value={headersText}
                onChange={(e) => setHeadersText(e.target.value)}
                placeholder={'Authorization=Bearer ${TOKEN}'}
                className={TEXTAREA_CLASS}
              />
            </label>
          </>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Input
            label="描述"
            value={description}
            onChange={setDescription}
            placeholder="可选"
            classNames={inputClassNames}
          />
          <Input
            label="超时（秒）"
            type="number"
            min="1"
            step="any"
            value={timeoutText}
            onChange={setTimeoutText}
            placeholder="可选"
            classNames={{ field: 'h-9 rounded-xl bg-shell-page', input: 'text-sm tabular-nums' }}
          />
        </div>

        {formError && (
          <p role="alert" className="text-xs wrap-anywhere text-destructive">
            {formError}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button size="sm" variant="secondary" onClick={onBack} disabled={saving}>
            取消
          </Button>
          <Button type="submit" size="sm" variant="primary" busy={saving} data-test="mcp-form-submit">
            保存
          </Button>
        </div>
      </div>
    </form>
  )
}

function McpImportView({
  onBack,
  onImported,
}: {
  onBack: () => void
  onImported: (count: number, appliedImmediately: boolean) => void
}) {
  const importJson = useMcpStore((s) => s.importJson)
  const [jsonText, setJsonText] = useState('')
  const [conflicts, setConflicts] = useState<string[]>([])
  const [importError, setImportError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)

  const submitImport = async (overwrite: boolean) => {
    setImportError(null)
    if (!jsonText.trim()) {
      setImportError('请粘贴 JSON 配置')
      return
    }
    setImporting(true)
    const result = await importJson(jsonText, overwrite)
    setImporting(false)
    if (!result.ok) {
      setImportError(result.error)
      return
    }
    if (result.conflicts && result.conflicts.length > 0) {
      setConflicts(result.conflicts)
      return
    }
    setConflicts([])
    onImported(result.imported.length, result.appliedImmediately)
  }

  return (
    <div data-test="mcp-import" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <Button size="sm" variant="ghost" className="-ml-2 shrink-0 gap-1.5" onClick={onBack}>
          <ArrowLeft className="size-3.5" />
          返回列表
        </Button>
        <span className="text-sm font-medium text-foreground">JSON 导入</span>
      </div>

      <div className="flex flex-col gap-4 rounded-2xl border border-shell-line bg-shell-ground/70 p-4">
        <textarea
          rows={10}
          value={jsonText}
          onChange={(e) => {
            setJsonText(e.target.value)
            if (conflicts.length > 0) setConflicts([])
          }}
          placeholder={'{"mcpServers": { ... }}'}
          data-test="mcp-import-textarea"
          className={cn(TEXTAREA_CLASS, 'min-h-56 resize-y p-3')}
        />

        {conflicts.length > 0 && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          >
            <span className="min-w-0 flex-1 wrap-anywhere">
              存在同名服务：<span className="font-mono">{conflicts.join(', ')}</span>
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="sm" variant="secondary" onClick={() => setConflicts([])} disabled={importing}>
                取消
              </Button>
              <Button size="sm" variant="primary" busy={importing} onClick={() => void submitImport(true)}>
                覆盖导入
              </Button>
            </div>
          </div>
        )}

        {importError && (
          <p role="alert" className="text-xs wrap-anywhere text-destructive">
            {importError}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button size="sm" variant="secondary" onClick={onBack} disabled={importing}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            busy={importing}
            data-test="mcp-import-submit"
            onClick={() => void submitImport(false)}
          >
            导入
          </Button>
        </div>
      </div>
    </div>
  )
}

export function McpPanel() {
  const servers = useMcpStore((s) => s.servers)
  const fileError = useMcpStore((s) => s.fileError)
  const loading = useMcpStore((s) => s.loading)
  const busyName = useMcpStore((s) => s.busyName)
  const error = useMcpStore((s) => s.error)
  const load = useMcpStore((s) => s.load)
  const toggle = useMcpStore((s) => s.toggle)
  const remove = useMcpStore((s) => s.remove)
  const clearError = useMcpStore((s) => s.clearError)

  const [view, setView] = useState<McpViewState>({ kind: 'list' })
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null)
  const [pollEpoch, setPollEpoch] = useState(0)

  useEffect(() => {
    void load().then(() => setPollEpoch((n) => n + 1))
  }, [load])

  const hasPending = servers.some((s) => s.status === 'pending')

  useEffect(() => {
    if (view.kind !== 'list' || !hasPending || pollEpoch === 0) return
    let cancelled = false
    const timers: number[] = []
    for (const delay of POLL_DELAYS_MS) {
      timers.push(
        window.setTimeout(() => {
          if (cancelled) return
          const stillPending = useMcpStore.getState().servers.some((s) => s.status === 'pending')
          if (!stillPending) return
          void useMcpStore.getState().load({ silent: true })
        }, delay)
      )
    }
    return () => {
      cancelled = true
      for (const id of timers) window.clearTimeout(id)
    }
  }, [view.kind, hasPending, pollEpoch])

  const handleToggle = async (server: McpServerView, next: boolean) => {
    const result = await toggle(server.name, next)
    if (!result.ok) return
    setPollEpoch((n) => n + 1)
    toast(
      result.appliedImmediately
        ? next
          ? '服务已启用'
          : '服务已停用'
        : next
          ? '已启用，将在空闲时生效'
          : '已停用，将在空闲时生效'
    )
  }

  const handleDelete = async (name: string) => {
    const result = await remove(name)
    setConfirmDeleteName(null)
    if (!result.ok) return
    setPollEpoch((n) => n + 1)
    toast(result.appliedImmediately ? '服务已删除' : '已删除，将在空闲时生效')
  }

  if (view.kind === 'form') {
    return (
      <div data-test="mcp-panel" className="min-w-0">
        <McpFormView
          editing={view.editing}
          onBack={() => {
            clearError()
            setView({ kind: 'list' })
          }}
          onSaved={(appliedImmediately) => {
            clearError()
            setView({ kind: 'list' })
            setPollEpoch((n) => n + 1)
            toast(appliedImmediately ? '服务已保存' : '已保存，将在空闲时生效')
          }}
        />
      </div>
    )
  }

  if (view.kind === 'import') {
    return (
      <div data-test="mcp-panel" className="min-w-0">
        <McpImportView
          onBack={() => {
            clearError()
            setView({ kind: 'list' })
          }}
          onImported={(count, appliedImmediately) => {
            clearError()
            setView({ kind: 'list' })
            setPollEpoch((n) => n + 1)
            toast(appliedImmediately ? `已导入 ${count} 个服务` : `已导入 ${count} 个服务，将在空闲时生效`)
          }}
        />
      </div>
    )
  }

  return (
    <div data-test="mcp-panel" className="flex min-w-0 flex-col gap-4">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground tabular-nums">{servers.length} 个服务</span>
        <div className="flex items-center gap-2">
          <Button
            size="icon"
            variant="ghost"
            className="size-8 rounded-xl text-muted-foreground hover:text-foreground"
            aria-label="刷新状态"
            data-test="mcp-refresh"
            disabled={loading}
            onClick={() => void load().then(() => setPollEpoch((n) => n + 1))}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="gap-1.5"
            disabled={Boolean(fileError)}
            data-test="mcp-import-json"
            onClick={() => {
              clearError()
              setView({ kind: 'import' })
            }}
          >
            <Upload className="size-3.5" />
            JSON 导入
          </Button>
          <Button
            size="sm"
            variant="primary"
            className="gap-1.5"
            disabled={Boolean(fileError)}
            data-test="mcp-add"
            onClick={() => {
              clearError()
              setView({ kind: 'form' })
            }}
          >
            <Plus className="size-3.5" />
            新增服务
          </Button>
        </div>
      </div>

      {fileError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
        >
          {fileError}
        </div>
      )}

      {error && !fileError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
        >
          {error}
        </div>
      )}

      {servers.length === 0 && !loading && !fileError ? (
        <div className="flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-shell-line bg-shell-ground/70">
          <div className="flex size-10 items-center justify-center rounded-xl bg-shell-page text-muted-foreground">
            <Plug className="size-[18px]" />
          </div>
          <p className="text-xs text-muted-foreground">暂无 MCP 服务</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {servers.map((server) => {
            const meta = statusMeta(server)
            const busy = busyName === server.name
            const confirming = confirmDeleteName === server.name
            return (
              <div
                key={server.name}
                data-test={`mcp-card-${server.name}`}
                className="flex min-w-0 flex-col gap-3 rounded-2xl border border-shell-line bg-shell-ground/70 p-4"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={server.name}>
                    {server.name}
                  </span>
                  <span className="shrink-0 rounded-md border border-shell-line bg-shell-page px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {server.type}
                  </span>
                  <SettingSwitch
                    checked={server.enabled !== false}
                    disabled={busy || Boolean(fileError)}
                    aria-label={server.enabled !== false ? `停用 ${server.name}` : `启用 ${server.name}`}
                    data-test={`mcp-toggle-${server.name}`}
                    onCheckedChange={(checked) => void handleToggle(server, checked)}
                  />
                </div>

                <div className="flex min-w-0 flex-col gap-1.5">
                  <p className="truncate font-mono text-xs text-muted-foreground" title={serverTargetText(server)}>
                    {serverTargetText(server) || '—'}
                  </p>
                  {server.description && (
                    <p className="truncate text-xs text-muted-foreground" title={server.description}>
                      {server.description}
                    </p>
                  )}
                </div>

                {server.error && (
                  <p className="line-clamp-2 text-xs wrap-anywhere text-destructive" title={server.error}>
                    {server.error}
                  </p>
                )}

                <div className="mt-auto flex items-center justify-between gap-2 pt-1">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', meta.dotClass)} />
                    <span className="truncate tabular-nums">{meta.label}</span>
                  </span>

                  <div className="flex shrink-0 items-center gap-2 text-xs">
                    {confirming ? (
                      <>
                        <button
                          type="button"
                          disabled={busy || Boolean(fileError)}
                          onClick={() => void handleDelete(server.name)}
                          className="font-medium text-destructive transition-colors hover:opacity-80 disabled:opacity-50"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteName(null)}
                          className="text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busy || Boolean(fileError)}
                          onClick={() => {
                            clearError()
                            setView({ kind: 'form', editing: server })
                          }}
                          className="text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          disabled={busy || Boolean(fileError)}
                          onClick={() => setConfirmDeleteName(server.name)}
                          className="text-muted-foreground transition-colors hover:text-destructive disabled:opacity-50"
                        >
                          删除
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
