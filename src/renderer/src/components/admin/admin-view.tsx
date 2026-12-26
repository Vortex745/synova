import { Activity, FileText, History, Moon, RefreshCw, Search, Sun, type LucideIcon } from 'lucide-react'
import { useRef, useState, type KeyboardEvent } from 'react'
import { DocumentsPanel } from '@/components/admin/documents-panel'
import { ImportsPanel } from '@/components/admin/imports-panel'
import { ObservabilityPanel } from '@/components/admin/observability-panel'
import { SearchPanel } from '@/components/admin/search-panel'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { SynovaLogo } from '@/components/layout/logo'
import { SIDEBAR_ICON_BUTTON, SIDEBAR_ROW, SIDEBAR_ROW_CURRENT, SIDEBAR_ROW_IDLE } from '@/components/layout/row'
import { Alert, AlertAction, AlertClose, AlertContent, AlertDescription, AlertIcon } from '@/components/motion/alert'
import { Button } from '@/components/motion/button/base'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { useTheme } from '@/components/theme-provider'
import { cn } from '@/lib/utils'
import { useRagStore } from '@/stores/rag-store'

export type AdminSection = 'documents' | 'search' | 'imports' | 'observability'

interface AdminNavItem {
  id: AdminSection
  label: string
  icon: LucideIcon
}

const ADMIN_NAV: AdminNavItem[] = [
  { id: 'documents', label: '文档治理', icon: FileText },
  { id: 'search', label: '检索调测', icon: Search },
  { id: 'imports', label: '导入记录', icon: History },
  { id: 'observability', label: '运行观测', icon: Activity },
]

export function AdminView() {
  const [section, setSection] = useState<AdminSection>('documents')
  const tabRefs = useRef<Partial<Record<AdminSection, HTMLButtonElement | null>>>({})
  const docsCount = useRagStore((s) => s.overview?.docsCount ?? s.docs.length)
  const lastEvent = useRagStore((s) => s.lastEvent)
  const loadError = useRagStore((s) => s.loadError)
  const [lastLoadError, setLastLoadError] = useState<string | null>(null)
  if (loadError && loadError !== lastLoadError) setLastLoadError(loadError)
  const shownLoadError = loadError ?? lastLoadError
  const refreshAll = useRagStore((s) => s.refreshAll)
  const clearLoadError = useRagStore((s) => s.clearLoadError)
  const { resolvedTheme, setTheme } = useTheme()

  const activeItem = ADMIN_NAV.find((item) => item.id === section) ?? ADMIN_NAV[0]
  const importRunning = Boolean(lastEvent && lastEvent.stage !== 'done' && lastEvent.stage !== 'failed')

  const onTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = ADMIN_NAV.findIndex((item) => item.id === section)
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % ADMIN_NAV.length
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft')
      nextIndex = (currentIndex - 1 + ADMIN_NAV.length) % ADMIN_NAV.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = ADMIN_NAV.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const next = ADMIN_NAV[nextIndex]
    setSection(next.id)
    tabRefs.current[next.id]?.focus({ preventScroll: true })
  }

  return (
    <div
      className="app-ui flex h-svh w-full overflow-hidden bg-shell-ground p-2 max-md:flex-col max-md:p-0"
      data-test="admin-view"
    >
      <aside
        aria-label="后台导航"
        className="flex w-56 shrink-0 flex-col bg-shell-ground px-2 py-2 max-md:w-full max-md:border-b max-md:border-shell-line max-md:px-2 max-md:py-2"
      >
        <div className="mb-3 flex h-10 shrink-0 items-center justify-between px-2.5 max-md:mb-2 max-md:h-9">
          <div className="flex items-center gap-[9px]">
            <SynovaLogo className="h-5 w-auto shrink-0 text-foreground" />
            <span lang="en" className="font-display text-base font-semibold tracking-tight text-foreground">
              Synova
            </span>
            <span className="text-xs text-muted-foreground">后台</span>
          </div>
          <div className="hidden items-center gap-1 max-md:flex">
            <Button
              size="icon"
              variant="ghost"
              className={SIDEBAR_ICON_BUTTON}
              aria-label="刷新数据"
              onClick={refreshAll}
            >
              <RefreshCw className="size-4" />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className={SIDEBAR_ICON_BUTTON}
              aria-label={resolvedTheme === 'dark' ? '切换浅色主题' : '切换深色主题'}
              onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
            >
              {resolvedTheme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </Button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="后台分区"
          onKeyDown={onTabListKeyDown}
          className="scrollbar-hide flex flex-1 flex-col gap-1 max-md:flex-row max-md:justify-between max-md:gap-1"
        >
          {ADMIN_NAV.map((item) => {
            const selected = item.id === section
            const Icon = item.icon
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[item.id] = el
                }}
                type="button"
                role="tab"
                id={`admin-tab-${item.id}`}
                aria-selected={selected}
                aria-controls={selected ? `admin-panel-${item.id}` : undefined}
                tabIndex={selected ? 0 : -1}
                data-test={`admin-tab-${item.id}`}
                onClick={() => setSection(item.id)}
                className={cn(
                  SIDEBAR_ROW,
                  selected ? SIDEBAR_ROW_CURRENT : SIDEBAR_ROW_IDLE,
                  'max-md:h-9 max-md:w-auto max-md:flex-1 max-md:justify-center max-md:gap-1 max-md:px-1.5 max-md:text-xs'
                )}
              >
                <Icon className="size-[18px] shrink-0 max-md:size-3.5" />
                <span className="min-w-0 flex-1 truncate max-md:flex-none">{item.label}</span>
                {item.id === 'documents' ? (
                  <span
                    aria-hidden={docsCount === 0 || undefined}
                    className={cn(
                      'min-w-[3ch] shrink-0 text-right text-xs text-muted-foreground tabular-nums max-md:hidden',
                      docsCount === 0 && 'invisible'
                    )}
                  >
                    {docsCount}
                  </span>
                ) : null}
                {item.id === 'imports' && importRunning ? (
                  <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label="导入进行中" />
                ) : null}
              </button>
            )
          })}
        </div>

        <div className="mt-auto flex items-center justify-end gap-1 pt-2 max-md:hidden">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className={SIDEBAR_ICON_BUTTON}
                aria-label="刷新数据"
                data-test="admin-refresh"
                onClick={refreshAll}
              >
                <RefreshCw className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">刷新数据</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className={SIDEBAR_ICON_BUTTON}
                aria-label={resolvedTheme === 'dark' ? '切换浅色主题' : '切换深色主题'}
                data-test="admin-theme-toggle"
                onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
              >
                {resolvedTheme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{resolvedTheme === 'dark' ? '浅色主题' : '深色主题'}</TooltipContent>
          </Tooltip>
        </div>
      </aside>

      <main className="shell-card flex h-full min-h-0 flex-1 flex-col overflow-hidden max-md:rounded-none max-md:border-0">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-shell-line px-6 max-md:px-4">
          <h1 className="font-display text-xl font-semibold tracking-tight text-foreground">{activeItem.label}</h1>
          {importRunning ? (
            <button
              type="button"
              onClick={() => setSection('imports')}
              className="flex items-center gap-1.5 rounded-full bg-shell-ground px-3 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="size-1.5 rounded-full bg-warning" />
              导入进行中
            </button>
          ) : null}
        </header>

        <div className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto px-6 py-5 max-md:px-4 max-md:py-4">
          <AgentDisclosure open={Boolean(loadError)}>
            {shownLoadError ? (
              <Alert variant="destructive" className="mb-4 px-4 py-3">
                <AlertIcon />
                <AlertContent>
                  <AlertDescription>{shownLoadError}</AlertDescription>
                  <AlertAction>
                    <Button size="sm" variant="secondary" onClick={refreshAll}>
                      重试
                    </Button>
                  </AlertAction>
                </AlertContent>
                <AlertClose onClick={clearLoadError} />
              </Alert>
            ) : null}
          </AgentDisclosure>

          <div
            role="tabpanel"
            id={`admin-panel-${activeItem.id}`}
            aria-labelledby={`admin-tab-${activeItem.id}`}
            data-test={`admin-panel-${activeItem.id}`}
            className="mx-auto w-full max-w-5xl"
          >
            {section === 'documents' ? <DocumentsPanel /> : null}
            {section === 'search' ? <SearchPanel /> : null}
            {section === 'imports' ? <ImportsPanel /> : null}
            {section === 'observability' ? <ObservabilityPanel /> : null}
          </div>
        </div>
      </main>
    </div>
  )
}
