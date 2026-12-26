import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useMemo, useState } from 'react'
import { FileText, Search, Trash2, X } from 'lucide-react'
import { Button } from '@/components/motion/button/base'
import { Input } from '@/components/motion/input'
import { Loader } from '@/components/motion/loader'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { Alert, AlertAction, AlertContent, AlertDescription, AlertIcon } from '@/components/motion/alert'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/motion/tooltip'
import { TruncatedText } from '@/components/motion/truncated-text'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, staggerDelayMs, useMotionReplay, useMotionTokens } from '@/lib/motion-tokens'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useRagStore } from '@/stores/rag-store'
import type { RagDocInfo } from '../../../../shared/protocol'

const ISSUE_LABELS: Record<string, string> = {
  title_accuracy: '标题不符',
  chunk_integrity: '切分不完整',
  structure_clarity: '结构不清',
}

const DOC_STATUS: Record<RagDocInfo['status'], { label: string; dot: string }> = {
  ok: { label: '正常', dot: 'bg-success' },
  'needs-review': { label: '需复核', dot: 'bg-warning' },
  unverified: { label: '未校验', dot: 'bg-muted-foreground/50' },
  failed: { label: '失败', dot: 'bg-destructive' },
}

type StatusFilter = 'all' | RagDocInfo['status']

const STATUS_FILTERS: Array<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'ok', label: '正常' },
  { id: 'needs-review', label: '需复核' },
  { id: 'unverified', label: '未校验' },
  { id: 'failed', label: '失败' },
]

function formatShortDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}`
}

function DocRow({
  doc,
  selected,
  onSelect,
  onDelete,
}: {
  doc: RagDocInfo
  selected: boolean
  onSelect: () => void
  onDelete: () => void
}) {
  const status = DOC_STATUS[doc.status]
  const issues =
    doc.status === 'needs-review' && doc.formatIssues.length > 0
      ? doc.formatIssues.map((issue) => ISSUE_LABELS[issue] ?? issue).join('、')
      : null
  const statusNode = (
    <span
      aria-label={issues ? `${status.label}：${issues}` : status.label}
      className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span className={cn('size-1.5 rounded-full', status.dot)} />
      {status.label}
    </span>
  )

  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-2.5 px-3.5 py-2.5 transition-colors',
        selected ? 'bg-shell-ground' : 'hover:bg-shell-ground/50'
      )}
      data-test="doc-row"
      data-selected={selected ? 'true' : undefined}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-foreground/40"
        data-test="doc-select"
      >
        <TruncatedText
          mode="middle"
          className="min-w-0 flex-1 text-sm font-medium text-foreground"
          tooltipText={doc.title}
        >
          {doc.title}
        </TruncatedText>
        {issues ? (
          <Tooltip content={issues} side="top">
            {statusNode}
          </Tooltip>
        ) : (
          statusNode
        )}
        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {keepPairs(`${doc.chunkCount} 段`)}
        </span>
      </button>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="size-7 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
            aria-label="删除文档"
            data-test="delete-doc"
            onClick={onDelete}
          >
            <Trash2 className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">删除文档</TooltipContent>
      </Tooltip>
    </div>
  )
}

function PassageInspector() {
  const selectedDocId = useRagStore((s) => s.selectedDocId)
  const docDetail = useRagStore((s) => s.docDetail)
  const loadingDetail = useRagStore((s) => s.loadingDetail)
  const detailError = useRagStore((s) => s.detailError)
  const selectDoc = useRagStore((s) => s.selectDoc)

  if (!selectedDocId) {
    return (
      <div
        className="flex min-h-64 flex-col items-center justify-center gap-2 rounded-2xl border border-shell-line bg-shell-ground/60 px-6 text-center"
        data-test="passage-empty"
      >
        <FileText className="size-5 text-muted-foreground" />
        <p className="text-xs text-muted-foreground">选择文档查看切块正文</p>
      </div>
    )
  }

  if (loadingDetail) {
    return (
      <div className="flex min-h-64 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60">
        <Loader variant="spinner" size={16} label="加载切块中" />
      </div>
    )
  }

  if (detailError) {
    return (
      <div className="flex min-h-64 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60 p-4">
        <Alert variant="destructive" className="px-4 py-3">
          <AlertIcon />
          <AlertContent>
            <AlertDescription>{detailError}</AlertDescription>
            <AlertAction>
              <Button size="sm" variant="secondary" onClick={() => selectDoc(selectedDocId)}>
                重试
              </Button>
            </AlertAction>
          </AlertContent>
        </Alert>
      </div>
    )
  }

  if (!docDetail) return null
  const { doc, passages } = docDetail
  const status = DOC_STATUS[doc.status]

  return (
    <div
      className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border bg-shell-page"
      data-test="passage-inspector"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <TruncatedText mode="middle" className="text-sm font-semibold text-foreground" tooltipText={doc.title}>
            {doc.title}
          </TruncatedText>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span className="flex items-center gap-1.5">
              <span className={cn('size-1.5 rounded-full', status.dot)} />
              {status.label}
            </span>
            <span>{keepPairs(`${doc.pageCount} 页`)}</span>
            <span>{keepPairs(`${passages.length} 段`)}</span>
            <time dateTime={doc.createdAt}>{formatShortDate(doc.createdAt)}</time>
          </div>
          {doc.formatIssues.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {doc.formatIssues.map((issue) => (
                <span key={issue} className="rounded-md bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
                  {ISSUE_LABELS[issue] ?? issue}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="关闭切块预览"
          onClick={() => selectDoc(null)}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div
        className="max-h-[60vh] [scrollbar-gutter:stable] divide-y divide-border overflow-y-auto"
        data-test="passage-list"
      >
        {passages.length === 0 ? (
          <p className="py-12 text-center text-xs text-muted-foreground">该文档暂无切块</p>
        ) : (
          passages.map((passage) => (
            <div key={passage.id} className="px-4 py-3" data-test="passage-item">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                <span className="font-medium text-foreground">
                  #{passage.seq + 1}
                  {passage.heading ? ` ${passage.heading}` : ''}
                </span>
                <span>{keepPairs(`${passage.content.length} 字`)}</span>
              </div>
              <p className="mt-1.5 text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                {passage.content}
              </p>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

export function DocumentsPanel() {
  const overview = useRagStore((s) => s.overview)
  const docs = useRagStore((s) => s.docs)
  const selectedDocId = useRagStore((s) => s.selectedDocId)
  const selectDoc = useRagStore((s) => s.selectDoc)
  const removeDoc = useRagStore((s) => s.removeDoc)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [pendingDelete, setPendingDelete] = useState<RagDocInfo | null>(null)
  const [listNonce, setListNonce] = useState(0)
  useMotionReplay('list', () => setListNonce((value) => value + 1))

  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const duration = effectiveMs('list', tokens.list.duration, tokens)
  const opacityMs = effectiveMs('list', 140, tokens)
  const exitMs = effectiveMs('list', 140, tokens)
  const stagger = effectiveMs('list', tokens.list.stagger, tokens)
  const offset = tokens.list.offset

  const filteredDocs = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return docs.filter((doc) => {
      if (statusFilter !== 'all' && doc.status !== statusFilter) return false
      if (q && !doc.title.toLowerCase().includes(q)) return false
      return true
    })
  }, [docs, statusFilter, keyword])

  const stats = [
    { label: '文档', value: overview?.docsCount ?? docs.length, filter: 'all' as StatusFilter },
    {
      label: '需复核',
      value: overview?.needsReviewCount ?? docs.filter((d) => d.status === 'needs-review').length,
      filter: 'needs-review' as StatusFilter,
    },
    {
      label: '总切块',
      value: overview?.passagesCount ?? docs.reduce((sum, d) => sum + d.chunkCount, 0),
      filter: null,
    },
    { label: '导入失败', value: overview?.importsFailedCount ?? 0, filter: null },
  ]

  return (
    <div className="flex flex-col gap-4" data-test="documents-panel">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {stats.map((item) => {
          const active = item.filter !== null && statusFilter === item.filter && item.filter !== 'all'
          const Tag = item.filter ? 'button' : 'div'
          return (
            <Tag
              key={item.label}
              {...(item.filter ? { type: 'button' as const, onClick: () => setStatusFilter(item.filter!) } : {})}
              className={cn(
                'flex flex-col gap-1 rounded-2xl border px-4 py-3 text-left transition-colors',
                active ? 'border-foreground/30 bg-shell-ground' : 'border-shell-line bg-shell-ground/60',
                item.filter && 'hover:bg-shell-ground'
              )}
            >
              <span className="text-xs text-muted-foreground">{item.label}</span>
              <span className="font-display text-xl font-semibold text-foreground tabular-nums">{item.value}</span>
            </Tag>
          )
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          className="flex flex-wrap items-center gap-1 rounded-xl bg-shell-ground p-1"
          role="group"
          aria-label="状态筛选"
        >
          {STATUS_FILTERS.map((item) => {
            const active = statusFilter === item.id
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                data-test={`doc-filter-${item.id}`}
                onClick={() => setStatusFilter(item.id)}
                className={cn(
                  'h-7 rounded-lg px-2.5 text-xs font-medium transition-colors',
                  active ? 'bg-shell-page text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {item.label}
              </button>
            )
          })}
        </div>
        <div className="w-full sm:w-60">
          <Input
            value={keyword}
            onChange={setKeyword}
            placeholder="筛选文档标题…"
            aria-label="筛选文档标题"
            leftIcon={<Search className="size-3.5" />}
            classNames={{ field: 'h-9 text-xs' }}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div>
          {filteredDocs.length === 0 ? (
            <div
              className="flex min-h-64 items-center justify-center rounded-2xl border border-shell-line bg-shell-ground/60 px-6 text-center text-sm text-muted-foreground"
              data-test="doc-empty"
            >
              {docs.length === 0 ? '暂无文档，可在桌面端输入框上传 PDF' : '没有匹配的文档'}
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-border" data-test="doc-list">
              <AnimatePresence initial={false}>
                {filteredDocs.map((doc, index) => {
                  const delay = reduce ? 0 : staggerDelayMs(index, stagger) / 1000
                  return (
                    <motion.div
                      key={`${doc.id}-${listNonce}`}
                      layout="position"
                      className="overflow-hidden border-b border-border last:border-b-0"
                      initial={reduce ? { opacity: 0 } : { opacity: 0, y: offset, height: 0 }}
                      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, height: 'auto' }}
                      exit={
                        reduce
                          ? { opacity: 0, transition: { duration: exitMs / 1000, ease: EASE_EXIT } }
                          : {
                              opacity: 0,
                              height: 0,
                              transition: {
                                opacity: { duration: exitMs / 1000, ease: EASE_EXIT },
                                height: { duration: duration / 1000, ease: EASE_ENTER, delay: exitMs / 1000 },
                              },
                            }
                      }
                      transition={
                        reduce
                          ? { duration: opacityMs / 1000, ease: 'easeOut', delay }
                          : {
                              opacity: { duration: opacityMs / 1000, ease: 'easeOut', delay },
                              y: { duration: duration / 1000, ease: EASE_ENTER, delay },
                              height: { duration: duration / 1000, ease: EASE_ENTER, delay },
                              layout: { duration: duration / 1000, ease: EASE_ENTER },
                            }
                      }
                    >
                      <DocRow
                        doc={doc}
                        selected={doc.id === selectedDocId}
                        onSelect={() => selectDoc(doc.id)}
                        onDelete={() => setPendingDelete(doc)}
                      />
                    </motion.div>
                  )
                })}
              </AnimatePresence>
            </div>
          )}
        </div>

        <PassageInspector />
      </div>

      <MorphingModal
        viewId={pendingDelete ? 'delete' : null}
        onClose={() => setPendingDelete(null)}
        placement="center"
        ariaLabel="删除文档"
      >
        <div data-test="delete-confirm">
          <h3 lang="zh-CN" data-budoux className="font-display text-base font-medium">
            {'删'}
            <wbr />
            {'除'}
            <wbr />
            {'文档？'}
          </h3>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            {pendingDelete ? keepPairs(`${pendingDelete.title}及其全部段落将被移除。`) : ''}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button
              size="sm"
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                if (pendingDelete) removeDoc(pendingDelete.id)
                setPendingDelete(null)
              }}
            >
              删除
            </Button>
          </div>
        </div>
      </MorphingModal>
    </div>
  )
}
