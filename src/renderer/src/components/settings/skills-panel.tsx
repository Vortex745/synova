import { ArrowLeft, FileText, FolderOpen, LoaderCircle, Puzzle, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Markdown } from '@/components/chat/markdown'
import { Button } from '@/components/motion/button/base'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { cn } from '@/lib/utils'
import { useSkillsStore } from '@/stores/skills-store'
import type { SkillCardView } from '../../../../shared/protocol'

interface PendingConflict {
  name: string
  sourcePath: string
}

export function SkillsPanel() {
  const skills = useSkillsStore((s) => s.skills)
  const diagnostics = useSkillsStore((s) => s.diagnostics)
  const loading = useSkillsStore((s) => s.loading)
  const busyId = useSkillsStore((s) => s.busyId)
  const importing = useSkillsStore((s) => s.importing)
  const error = useSkillsStore((s) => s.error)
  const detail = useSkillsStore((s) => s.detail)
  const detailLoading = useSkillsStore((s) => s.detailLoading)
  const detailError = useSkillsStore((s) => s.detailError)
  const load = useSkillsStore((s) => s.load)
  const toggle = useSkillsStore((s) => s.toggle)
  const openDetail = useSkillsStore((s) => s.openDetail)
  const closeDetail = useSkillsStore((s) => s.closeDetail)
  const pickImport = useSkillsStore((s) => s.pickImport)
  const importPath = useSkillsStore((s) => s.importPath)
  const remove = useSkillsStore((s) => s.remove)
  const clearError = useSkillsStore((s) => s.clearError)

  const [conflict, setConflict] = useState<PendingConflict | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [dropError, setDropError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    void load()
  }, [load])

  const runImport = async (sourcePath: string, overwrite = false) => {
    setDropError(null)
    const result = await importPath(sourcePath, overwrite)
    if (!result.ok) {
      setConflict(null)
      return
    }
    if (result.status === 'conflict') {
      setConflict({ name: result.name, sourcePath })
      return
    }
    setConflict(null)
    toast(result.appliedImmediately ? `已导入 ${result.name}` : `已导入 ${result.name}，将在空闲时生效`)
  }

  const handlePickImport = async (mode: 'folder' | 'file') => {
    clearError()
    setDropError(null)
    const picked = await pickImport(mode)
    if (!picked.ok || picked.canceled) return
    await runImport(picked.sourcePath, false)
  }

  const handleToggle = async (skill: SkillCardView, next: boolean) => {
    const result = await toggle(skill.id, next)
    if (!result.ok) return
    toast(
      result.appliedImmediately
        ? next
          ? '技能已启用'
          : '技能已停用'
        : next
          ? '已启用，将在空闲时生效'
          : '已停用，将在空闲时生效'
    )
  }

  const handleDelete = async (id: string) => {
    const result = await remove(id)
    setConfirmDeleteId(null)
    if (!result.ok) return
    toast(result.appliedImmediately ? '技能已删除' : '已删除，将在空闲时生效')
  }

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (!dragging) setDragging(true)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    if (!file) return
    const resolvedPath = window.api.resolveSkillDropPath(file)
    if (!resolvedPath) {
      setDropError('无法读取拖入路径，请使用上方「导入文件夹」或「导入 SKILL.md」按钮')
      return
    }
    clearError()
    void runImport(resolvedPath, false)
  }

  if (detail || detailLoading || detailError) {
    return (
      <div data-test="skills-panel" className="min-w-0">
        <div data-test="skill-detail" className="flex min-w-0 flex-col gap-4">
          <div className="flex min-h-8 items-center justify-between gap-2">
            <Button
              size="sm"
              variant="ghost"
              data-test="skill-detail-back"
              className="-ml-2 shrink-0 gap-1.5"
              onClick={closeDetail}
            >
              <ArrowLeft className="size-3.5" />
              返回列表
            </Button>
          </div>

          {detailLoading && (
            <div className="flex min-h-56 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/70">
              <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
            </div>
          )}

          {detailError && !detailLoading && (
            <div
              role="alert"
              className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
            >
              {detailError}
            </div>
          )}

          {detail && !detailLoading && (
            <>
              <div className="flex min-w-0 flex-col gap-2 rounded-2xl border border-shell-line bg-shell-ground/70 p-4">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{detail.name}</span>
                </div>
                <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{detail.filePath}</p>
                {detail.companionFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {detail.companionFiles.map((relPath) => (
                      <span
                        key={relPath}
                        className="rounded-md border border-shell-line bg-shell-page px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                      >
                        {relPath}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="min-w-0 rounded-2xl border border-shell-line bg-shell-ground/70 p-4">
                <Markdown content={detail.content} />
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  const visibleError = dropError ?? error

  return (
    <div
      data-test="skills-panel"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        'flex min-h-full min-w-0 flex-col gap-4 rounded-2xl transition-colors',
        dragging && 'ring-2 ring-foreground/25 ring-offset-4 ring-offset-shell-page'
      )}
    >
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0 tabular-nums">{skills.length} 个技能</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="icon"
            variant="ghost"
            className="size-8 rounded-xl text-muted-foreground hover:text-foreground"
            aria-label="刷新技能"
            data-test="skills-refresh"
            disabled={loading || importing}
            onClick={() => void load()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="gap-1.5"
            disabled={importing}
            data-test="skills-import-file"
            onClick={() => void handlePickImport('file')}
          >
            <FileText className="size-3.5" />
            导入 SKILL.md
          </Button>
          <Button
            size="sm"
            variant="primary"
            className="gap-1.5"
            busy={importing}
            data-test="skills-import-folder"
            onClick={() => void handlePickImport('folder')}
          >
            <FolderOpen className="size-3.5" />
            导入文件夹
          </Button>
        </div>
      </div>

      {conflict && (
        <div
          role="alert"
          data-test="skills-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-2.5 text-xs text-foreground"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">
            已存在同名技能：<span className="font-mono">{conflict.name}</span>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="secondary" disabled={importing} onClick={() => setConflict(null)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              busy={importing}
              data-test="skills-conflict-overwrite"
              onClick={() => void runImport(conflict.sourcePath, true)}
            >
              覆盖导入
            </Button>
          </div>
        </div>
      )}

      {visibleError && (
        <div
          role="alert"
          data-test="skills-error"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
        >
          {visibleError}
        </div>
      )}

      {diagnostics.length > 0 && (
        <div
          data-test="skills-diagnostics"
          className="flex flex-col gap-1 rounded-xl border border-shell-line bg-shell-ground/70 px-4 py-2.5 text-xs text-muted-foreground"
        >
          {diagnostics.map((item) => (
            <p key={item} className="wrap-anywhere">
              {item}
            </p>
          ))}
        </div>
      )}

      {skills.length === 0 && !loading ? (
        <div className="flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-shell-line bg-shell-ground/70">
          <div className="flex size-10 items-center justify-center rounded-xl bg-shell-page text-muted-foreground">
            <Puzzle className="size-[18px]" />
          </div>
          <p className="text-xs text-muted-foreground">暂无技能</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {skills.map((skill) => {
            const busy = busyId === skill.id
            const confirming = confirmDeleteId === skill.id
            return (
              <div
                key={skill.id}
                data-test={`skill-card-${skill.id}`}
                className="flex min-h-32 min-w-0 flex-col gap-3 rounded-2xl border border-shell-line bg-shell-ground/70 p-4"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void openDetail(skill.id)}
                    title={skill.name}
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground hover:underline"
                  >
                    {skill.name}
                  </button>
                  <SettingSwitch
                    checked={skill.enabled}
                    disabled={busy}
                    aria-label={skill.enabled ? `停用 ${skill.name}` : `启用 ${skill.name}`}
                    data-test={`skill-toggle-${skill.id}`}
                    onCheckedChange={(checked) => void handleToggle(skill, checked)}
                  />
                </div>

                <p className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">{skill.description}</p>

                <div className="mt-auto flex items-center justify-between gap-2 pt-1 text-xs">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void openDetail(skill.id)}
                    className="text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    查看
                  </button>

                  {skill.source === 'imported' && (
                    <div className="flex shrink-0 items-center gap-2">
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDelete(skill.id)}
                            className="font-medium text-destructive transition-colors hover:opacity-80 disabled:opacity-50"
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                            className="text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(skill.id)}
                          className="text-muted-foreground transition-colors hover:text-destructive disabled:opacity-50"
                        >
                          删除
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
