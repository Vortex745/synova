import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, Search } from 'lucide-react'
import { AgentDisclosure } from '@/components/agents/agent-disclosure'
import { Button } from '@/components/motion/button/base'
import { Input } from '@/components/motion/input'
import { Loader } from '@/components/motion/loader'
import { Alert, AlertContent, AlertDescription, AlertIcon } from '@/components/motion/alert'
import { TruncatedText } from '@/components/motion/truncated-text'
import { EASE_ENTER, EASE_EXIT } from '@/lib/ease'
import { effectiveMs, staggerDelayMs, useMotionTokens } from '@/lib/motion-tokens'
import { keepPairs } from '@/lib/typography'
import { cn } from '@/lib/utils'
import { useRagStore } from '@/stores/rag-store'

const TOP_K_OPTIONS = [5, 10, 15] as const

const COLLAPSED_PREVIEW_PX = 40

function PassagePreview({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement | null>(null)
  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const [open, setOpen] = useState(false)
  const [fullHeight, setFullHeight] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setFullHeight(el.scrollHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text])
  const clamped = fullHeight > COLLAPSED_PREVIEW_PX + 1
  const expandMs = effectiveMs('accordion', tokens.accordion.duration, tokens)
  const collapseMs = effectiveMs('accordion', 200, tokens)
  return (
    <div>
      <motion.div
        initial={false}
        animate={{ height: clamped ? (open ? fullHeight : COLLAPSED_PREVIEW_PX) : 'auto' }}
        transition={
          reduce
            ? { duration: 0 }
            : { duration: (open ? expandMs : collapseMs) / 1000, ease: open ? EASE_ENTER : EASE_EXIT }
        }
        className="overflow-hidden"
      >
        <p ref={ref} className="text-xs leading-5 wrap-anywhere text-muted-foreground">
          {keepPairs(text)}
        </p>
      </motion.div>
      {clamped ? (
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="mt-1 min-w-[4.5em] text-left text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          {open ? '收起' : '展开全文'}
        </button>
      ) : null}
    </div>
  )
}

export function SearchPanel() {
  const searching = useRagStore((s) => s.searching)
  const searchResult = useRagStore((s) => s.searchResult)
  const searchError = useRagStore((s) => s.searchError)
  const [lastSearchError, setLastSearchError] = useState<string | null>(null)
  if (searchError && searchError !== lastSearchError) setLastSearchError(searchError)
  const shownSearchError = searchError ?? lastSearchError
  const searchTest = useRagStore((s) => s.searchTest)
  const [query, setQuery] = useState('')
  const [topK, setTopK] = useState<number>(15)
  const [useRerank, setUseRerank] = useState(true)
  const [generateAnswer, setGenerateAnswer] = useState(true)

  const reduce = useReducedMotion() ?? false
  const tokens = useMotionTokens()
  const duration = effectiveMs('list', tokens.list.duration, tokens)
  const opacityMs = effectiveMs('list', 140, tokens)
  const exitMs = effectiveMs('list', 140, tokens)
  const stagger = effectiveMs('list', tokens.list.stagger, tokens)
  const offset = tokens.list.offset

  const runSearch = (q: string) => {
    if (!q.trim() || searching) return
    searchTest(q.trim(), {
      topK,
      skipRerank: !useRerank,
      generateAnswer,
    })
  }

  return (
    <div className="flex flex-col gap-4" data-test="search-panel">
      <div className="flex flex-col gap-2.5">
        <div data-test="search-input">
          <Input
            value={query}
            onChange={setQuery}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
              e.preventDefault()
              runSearch(query)
            }}
            placeholder="输入问题测试召回与重排…"
            title="输入问题测试召回与重排…"
            aria-label="检索知识库"
            leftIcon={<Search className="size-4" />}
            rightIcon={
              <Button
                size="icon"
                variant="ghost"
                className="size-9"
                aria-label="检索"
                data-test="search-button"
                disabled={searching}
                onClick={() => runSearch(query)}
              >
                {searching ? <Loader variant="spinner" size={14} label="检索中" /> : <ArrowRight className="size-4" />}
              </Button>
            }
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center gap-1 rounded-xl bg-shell-ground p-1" role="group" aria-label="Top-K">
            <span className="px-2 text-muted-foreground">Top-K</span>
            {TOP_K_OPTIONS.map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={topK === k}
                data-test={`search-topk-${k}`}
                onClick={() => setTopK(k)}
                className={cn(
                  'h-6 rounded-lg px-2 text-xs font-medium tabular-nums transition-colors',
                  topK === k ? 'bg-shell-page text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {k}
              </button>
            ))}
          </div>

          <button
            type="button"
            aria-pressed={useRerank}
            data-test="search-toggle-rerank"
            onClick={() => setUseRerank((v) => !v)}
            className={cn(
              'h-8 rounded-xl border px-3 text-xs font-medium transition-colors',
              useRerank
                ? 'border-foreground/25 bg-shell-ground text-foreground'
                : 'border-shell-line bg-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            重排 {useRerank ? '开' : '关'}
          </button>

          <button
            type="button"
            aria-pressed={generateAnswer}
            data-test="search-toggle-answer"
            onClick={() => setGenerateAnswer((v) => !v)}
            className={cn(
              'h-8 rounded-xl border px-3 text-xs font-medium transition-colors',
              generateAnswer
                ? 'border-foreground/25 bg-shell-ground text-foreground'
                : 'border-shell-line bg-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            生成回答 {generateAnswer ? '开' : '关'}
          </button>
        </div>
      </div>

      <AgentDisclosure open={Boolean(searchError)}>
        {shownSearchError ? (
          <Alert variant="destructive" className="px-4 py-3">
            <AlertIcon />
            <AlertContent>
              <AlertDescription>{shownSearchError}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}
      </AgentDisclosure>

      <AnimatePresence initial={false}>
        {searchResult ? (
          <motion.div
            key="search-result"
            className="flex flex-col gap-3"
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: offset }}
            animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
            exit={{ opacity: 0, transition: { duration: exitMs / 1000, ease: EASE_EXIT } }}
            transition={
              reduce
                ? { duration: opacityMs / 1000, ease: 'easeOut' }
                : {
                    opacity: { duration: opacityMs / 1000, ease: 'easeOut' },
                    y: { duration: duration / 1000, ease: EASE_ENTER },
                  }
            }
          >
            <div
              className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums"
              data-test="search-meta"
            >
              <span>{keepPairs(`命中 ${searchResult.passages.length} 段`)}</span>
              <span>{keepPairs(`耗时 ${searchResult.elapsedMs} ms`)}</span>
              <span>{searchResult.reranked ? '已重排' : '仅向量'}</span>
            </div>

            {searchResult.answer !== null ? (
              <div
                className="rounded-2xl border border-shell-line bg-shell-ground/60 px-4 py-3"
                data-test="search-answer"
              >
                <p className="prose-body-zh text-sm leading-6">{keepPairs(searchResult.answer)}</p>
              </div>
            ) : null}

            {searchResult.passages.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">未命中相关切块</p>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-border" data-test="search-results">
                {searchResult.passages.map((p, i) => {
                  const delay = reduce ? 0 : staggerDelayMs(i, stagger) / 1000
                  return (
                    <motion.div
                      key={`${p.docTitle}-${p.heading}-${i}`}
                      className="flex flex-col gap-1 border-b border-border px-4 py-3 last:border-b-0"
                      initial={reduce ? { opacity: 0 } : { opacity: 0, y: offset }}
                      animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0 }}
                      transition={
                        reduce
                          ? { duration: opacityMs / 1000, ease: 'easeOut', delay }
                          : {
                              opacity: { duration: opacityMs / 1000, ease: 'easeOut', delay },
                              y: { duration: duration / 1000, ease: EASE_ENTER, delay },
                            }
                      }
                    >
                      <div className="flex items-start gap-3">
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">[{i + 1}]</span>
                        <TruncatedText
                          lines={2}
                          className="min-w-0 flex-1 text-sm"
                          tooltipText={p.heading ? `${p.docTitle}·${p.heading}` : p.docTitle}
                        >
                          {p.heading ? `${p.docTitle}·${p.heading}` : p.docTitle}
                        </TruncatedText>
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {(p.score * 100).toFixed(1)}%
                        </span>
                      </div>
                      <PassagePreview text={p.content} />
                    </motion.div>
                  )
                })}
              </div>
            )}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}
