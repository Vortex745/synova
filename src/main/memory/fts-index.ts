import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { textOf, unwrapUserMessageTexts } from '../chat/pi-shared.ts'
import { MEMORY_TOPICS_DIR, normalizeTopicName } from './store.ts'

export const MEMORY_INDEX_FILE_NAME = 'memory-index.sqlite'
export const INDEX_SCHEMA_VERSION = '1'
export const TOKENIZER_VERSION = '1'

export type MemorySourceType = 'transcript' | 'topic'
export type MemoryHitRole = 'user' | 'assistant' | 'topic'

export interface MemorySearchHit {
  date: string
  role: MemoryHitRole
  excerpt: string
  source?: string
}

export interface MemoryIndexSyncStats {
  transcriptsIndexed: number
  transcriptsRebuilt: number
  transcriptsSkipped: number
  transcriptsPruned: number
  topicsIndexed: number
  topicsSkipped: number
  topicsPruned: number
  entriesAdded: number
}

const MIN_LIMIT = 1
const MAX_LIMIT = 20
const DEFAULT_LIMIT = 8
const EXCERPT_MAX_CHARS = 300
const TOPIC_CHUNK_MAX_CHARS = 1500
const MAX_AND_TERMS = 6
const MAX_OR_TERMS = 12
const FILE_DATE_RE = /^(\d{4}-\d{2}-\d{2})/
const ASCII_IDENTIFIER_RE = /[a-z0-9]+(?:[._\-/][a-z0-9]+)+/g
const IDENTIFIER_SEP_RE = /[._\-/]+/g
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const CJK_ONLY_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}/g

const ZH_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' })

const STOPWORDS = new Set([
  '的',
  '了',
  '在',
  '是',
  '和',
  '与',
  '及',
  '或',
  '而',
  '但',
  '就',
  '都',
  '也',
  '很',
  '把',
  '被',
  '给',
  '让',
  '从',
  '对',
  '为',
  '以',
  '之',
  '其',
  '于',
  '吗',
  '呢',
  '吧',
  '啊',
  '哦',
  '嗯',
  '呀',
  '嘛',
  '这',
  '那',
  '个',
  '着',
  '什么',
  '怎么',
  '如何',
  '为什么',
  '哪个',
  '哪些',
  '是否',
  '请问',
  '帮我',
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'with',
  'by',
  'from',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'it',
  'its',
  'this',
  'that',
  'as',
  'if',
  'so',
  'we',
  'you',
  'i',
  'he',
  'she',
  'they',
  'do',
  'does',
  'did',
])

interface SourceRow {
  source_type: MemorySourceType
  source_name: string
  offset: number
  size: number
  mtime_ms: number
}

interface SearchRow {
  id: number
  source_type: MemorySourceType
  source_name: string
  date: string
  role: MemoryHitRole
  content: string
}

interface MetaRow {
  key: string
  value: string
}

interface NameRow {
  name: string
}

interface QueryPlan {
  andTerms: string[]
  orTerms: string[]
  rawPhrases: string[]
}

function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

function emitCjkBigrams(text: string, out: string[]): void {
  for (let i = 0; i <= text.length - 2; i++) {
    const bigram = text.slice(i, i + 2)
    if (!STOPWORDS.has(bigram)) out.push(bigram)
  }
}

export function tokenizeMemoryText(text: string): string {
  const normalized = normalizeText(text)
  if (!normalized.trim()) return ''

  const tokens: string[] = []
  const identifierSpans: Array<{ start: number; end: number }> = []

  // Preserve connected ASCII/code identifiers as underscore-normalized phrases + sub-parts
  for (const match of normalized.matchAll(ASCII_IDENTIFIER_RE)) {
    const raw = match[0]
    const start = match.index ?? 0
    identifierSpans.push({ start, end: start + raw.length })
    const whole = raw.replace(IDENTIFIER_SEP_RE, '_')
    tokens.push(whole)
    for (const part of raw.split(IDENTIFIER_SEP_RE)) {
      if (part.length >= 2 && !STOPWORDS.has(part)) tokens.push(part)
    }
  }

  for (const part of ZH_SEGMENTER.segment(normalized)) {
    if (!part.isWordLike) continue
    const start = part.index
    const end = start + part.segment.length
    if (identifierSpans.some((span) => start >= span.start && end <= span.end)) continue
    const seg = part.segment.trim()
    if (!seg) continue
    if (CJK_CHAR_RE.test(seg)) {
      if (!STOPWORDS.has(seg)) tokens.push(seg)
    } else {
      const cleaned = seg.replace(IDENTIFIER_SEP_RE, '_')
      if (cleaned && !STOPWORDS.has(cleaned)) tokens.push(cleaned)
    }
  }

  // Emit overlapping bigrams once per contiguous CJK run so boundary splits never drop phrases
  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    emitCjkBigrams(match[0], tokens)
  }

  return tokens.join(' ')
}

function pushUnique(list: string[], seen: Set<string>, token: string, limit: number): void {
  if (!token || seen.has(token) || list.length >= limit) return
  seen.add(token)
  list.push(token)
}

function buildQueryPlan(query: string): QueryPlan {
  const normalized = normalizeText(query).trim()
  if (!normalized) return { andTerms: [], orTerms: [], rawPhrases: [] }

  const rawPhrases: string[] = []
  const rawSeen = new Set<string>()
  for (const chunk of normalized.split(/\s+/)) {
    if (chunk.length >= 2 && !rawSeen.has(chunk)) {
      rawSeen.add(chunk)
      rawPhrases.push(chunk)
    }
  }
  rawPhrases.sort((a, b) => b.length - a.length)

  const andTerms: string[] = []
  const andSeen = new Set<string>()
  const orTerms: string[] = []
  const orSeen = new Set<string>()

  const identifierSpans: Array<{ start: number; end: number }> = []
  const identifierSubparts: string[] = []

  for (const match of normalized.matchAll(ASCII_IDENTIFIER_RE)) {
    const raw = match[0]
    const start = match.index ?? 0
    identifierSpans.push({ start, end: start + raw.length })
    const whole = raw.replace(IDENTIFIER_SEP_RE, '_')
    pushUnique(andTerms, andSeen, whole, MAX_AND_TERMS)
    pushUnique(orTerms, orSeen, whole, MAX_OR_TERMS)
    for (const part of raw.split(IDENTIFIER_SEP_RE)) {
      if (part.length >= 2 && !STOPWORDS.has(part)) identifierSubparts.push(part)
    }
  }

  const insideIdentifier = (start: number, end: number): boolean =>
    identifierSpans.some((span) => start >= span.start && end <= span.end)

  interface SegItem {
    seg: string
    start: number
    end: number
    isCjk: boolean
  }

  const segItems: SegItem[] = []
  for (const part of ZH_SEGMENTER.segment(normalized)) {
    if (!part.isWordLike) continue
    const start = part.index
    const end = start + part.segment.length
    if (insideIdentifier(start, end)) continue
    const seg = part.segment.trim()
    if (!seg || STOPWORDS.has(seg)) continue
    segItems.push({ seg, start, end, isCjk: CJK_ONLY_RE.test(seg) })
  }

  const extraOrTerms: string[] = []

  // Group adjacent 1-char CJK segments (e.g. '根'+'号' -> '根号', '报'+'错' -> '报错')
  // so AND queries match documents regardless of how Intl.Segmenter split the document.
  let idx = 0
  while (idx < segItems.length) {
    const item = segItems[idx]!
    if (item.isCjk && item.seg.length === 1) {
      let runEnd = idx + 1
      let runText = item.seg
      while (
        runEnd < segItems.length &&
        segItems[runEnd]!.isCjk &&
        segItems[runEnd]!.seg.length === 1 &&
        segItems[runEnd]!.start === segItems[runEnd - 1]!.end
      ) {
        runText += segItems[runEnd]!.seg
        runEnd += 1
      }
      if (runText.length >= 2) {
        const bigrams: string[] = []
        emitCjkBigrams(runText, bigrams)
        for (const bg of bigrams) {
          pushUnique(andTerms, andSeen, bg, MAX_AND_TERMS)
          pushUnique(orTerms, orSeen, bg, MAX_OR_TERMS)
        }
        for (let k = idx; k < runEnd; k++) extraOrTerms.push(segItems[k]!.seg)
      } else {
        pushUnique(andTerms, andSeen, item.seg, MAX_AND_TERMS)
        pushUnique(orTerms, orSeen, item.seg, MAX_OR_TERMS)
      }
      idx = runEnd
      continue
    }

    if (item.isCjk) {
      pushUnique(andTerms, andSeen, item.seg, MAX_AND_TERMS)
      pushUnique(orTerms, orSeen, item.seg, MAX_OR_TERMS)
      if (item.seg.length >= 3) emitCjkBigrams(item.seg, extraOrTerms)
    } else {
      const cleaned = item.seg.replace(IDENTIFIER_SEP_RE, '_')
      if (cleaned && !STOPWORDS.has(cleaned)) {
        pushUnique(andTerms, andSeen, cleaned, MAX_AND_TERMS)
        pushUnique(orTerms, orSeen, cleaned, MAX_OR_TERMS)
      }
    }
    idx += 1
  }

  for (const part of identifierSubparts) pushUnique(orTerms, orSeen, part, MAX_OR_TERMS)
  for (const extra of extraOrTerms) pushUnique(orTerms, orSeen, extra, MAX_OR_TERMS)

  // Fallback when all segments were filtered out (e.g. stopword-only query)
  if (orTerms.length === 0) {
    for (const part of ZH_SEGMENTER.segment(normalized)) {
      if (!part.isWordLike) continue
      const seg = part.segment.trim().replace(IDENTIFIER_SEP_RE, '_')
      if (!seg) continue
      pushUnique(andTerms, andSeen, seg, MAX_AND_TERMS)
      pushUnique(orTerms, orSeen, seg, MAX_OR_TERMS)
    }
  }

  return { andTerms, orTerms, rawPhrases }
}

export function tokenizeMemoryQuery(query: string): string[] {
  return buildQueryPlan(query).orTerms
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, Math.floor(limit)))
}

function resolveDate(fileName: string, entryTimestamp: unknown, mtimeMs: number): string {
  const fileMatch = FILE_DATE_RE.exec(fileName)
  if (fileMatch) return fileMatch[1]!
  if (typeof entryTimestamp === 'string' && FILE_DATE_RE.test(entryTimestamp)) {
    return entryTimestamp.slice(0, 10)
  }
  return new Date(mtimeMs).toISOString().slice(0, 10)
}

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

function makeExcerpt(content: string, plan: QueryPlan): string {
  const normalized = content.replace(/\s+/g, ' ').trim()
  if (normalized.length <= EXCERPT_MAX_CHARS) return normalized

  const lower = normalized.toLowerCase()
  let firstMatchIdx = -1

  // Prefer matching raw phrases first, then fallback to tokenized query terms
  const tiers: string[][] = [plan.rawPhrases, plan.andTerms, plan.orTerms]
  for (const tier of tiers) {
    for (const term of tier) {
      const idx = lower.indexOf(term)
      if (idx !== -1 && (firstMatchIdx === -1 || idx < firstMatchIdx)) {
        firstMatchIdx = idx
      }
    }
    if (firstMatchIdx !== -1) break
  }

  if (firstMatchIdx === -1) firstMatchIdx = 0

  const halfBefore = Math.floor(EXCERPT_MAX_CHARS / 3)
  let start = Math.max(0, Math.min(firstMatchIdx - halfBefore, normalized.length - EXCERPT_MAX_CHARS))
  const hasPrefix = start > 0
  let sliceMax = EXCERPT_MAX_CHARS - (hasPrefix ? 1 : 0)
  const hasSuffix = start + sliceMax < normalized.length
  if (hasSuffix) sliceMax -= 1
  if (start + sliceMax > normalized.length) start = Math.max(0, normalized.length - sliceMax)
  const body = normalized.slice(start, start + sliceMax)
  return `${hasPrefix ? '…' : ''}${body}${hasSuffix ? '…' : ''}`
}

function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text]
  const out: string[] = []
  const lines = text.split('\n')
  let current = ''

  for (const line of lines) {
    if (line.length > maxChars) {
      if (current.trim()) {
        out.push(current.trim())
        current = ''
      }
      for (let i = 0; i < line.length; i += maxChars) {
        const piece = line.slice(i, i + maxChars).trim()
        if (piece) out.push(piece)
      }
      continue
    }
    const candidate = current ? `${current}\n${line}` : line
    if (candidate.length > maxChars) {
      if (current.trim()) out.push(current.trim())
      current = line
    } else {
      current = candidate
    }
  }
  if (current.trim()) out.push(current.trim())
  return out
}

export function splitTopicMarkdown(markdown: string, maxChars = TOPIC_CHUNK_MAX_CHARS): string[] {
  const normalized = markdown.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  const sections: Array<{ heading: string; lines: string[] }> = []
  let currentHeading = ''
  let currentLines: string[] = []

  for (const line of normalized.split('\n')) {
    if (/^#{1,6}\s+\S/.test(line.trim())) {
      if (currentHeading || currentLines.some((l) => l.trim().length > 0)) {
        sections.push({ heading: currentHeading, lines: currentLines })
      }
      currentHeading = line.trim()
      currentLines = []
    } else {
      currentLines.push(line)
    }
  }
  if (currentHeading || currentLines.some((l) => l.trim().length > 0)) {
    sections.push({ heading: currentHeading, lines: currentLines })
  }

  const chunks: string[] = []
  for (const section of sections) {
    const body = section.lines.join('\n').trim()
    const prefix = section.heading ? `${section.heading}\n` : ''
    if (!body) {
      if (section.heading) chunks.push(section.heading.slice(0, maxChars))
      continue
    }

    const paragraphs = body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0)

    const bodyBudget = Math.max(128, maxChars - prefix.length)
    let acc = ''

    const flush = (): void => {
      if (!acc) return
      const full = prefix ? `${prefix}${acc}` : acc
      chunks.push(full.length > maxChars ? full.slice(0, maxChars) : full)
      acc = ''
    }

    for (const para of paragraphs) {
      if (para.length > bodyBudget) {
        flush()
        for (const piece of splitLongText(para, bodyBudget)) {
          const full = prefix ? `${prefix}${piece}` : piece
          chunks.push(full.length > maxChars ? full.slice(0, maxChars) : full)
        }
        continue
      }
      const next = acc ? `${acc}\n\n${para}` : para
      if (next.length > bodyBudget) {
        flush()
        acc = para
      } else {
        acc = next
      }
    }
    flush()
  }

  return chunks.filter((chunk) => chunk.trim().length > 0)
}

function readBytes(filePath: string, from: number, to: number): Buffer {
  const length = Math.max(0, to - from)
  if (length === 0) return Buffer.alloc(0)
  const fd = openSync(filePath, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const bytesRead = readSync(fd, buffer, 0, length, from)
    return bytesRead === length ? buffer : buffer.subarray(0, bytesRead)
  } finally {
    closeSync(fd)
  }
}

function removeIndexFiles(indexPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const target = `${indexPath}${suffix}`
    if (!existsSync(target)) continue
    try {
      rmSync(target, { force: true })
    } catch {
      // ignore unlink errors; retry will surface persistent filesystem failures
    }
  }
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_sources (
      source_type TEXT NOT NULL,
      source_name TEXT NOT NULL,
      offset INTEGER NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      PRIMARY KEY (source_type, source_name)
    );
    CREATE TABLE IF NOT EXISTS memory_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_name TEXT NOT NULL,
      date TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_entries_source
      ON memory_entries (source_type, source_name);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts
      USING fts5(tokens, tokenize='unicode61');
  `)
  const upsertMeta = db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  )
  upsertMeta.run('schema_version', INDEX_SCHEMA_VERSION)
  upsertMeta.run('tokenizer_version', TOKENIZER_VERSION)
}

function hasValidSchema(db: DatabaseSync): boolean {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'memory_sources', 'memory_entries', 'memory_fts')"
    )
    .all() as unknown as NameRow[]
  if (tables.length !== 4) return false

  const rows = db
    .prepare("SELECT key, value FROM meta WHERE key IN ('schema_version', 'tokenizer_version')")
    .all() as unknown as MetaRow[]
  const map = new Map(rows.map((r) => [r.key, r.value]))
  return map.get('schema_version') === INDEX_SCHEMA_VERSION && map.get('tokenizer_version') === TOKENIZER_VERSION
}

function openFreshIndex(indexPath: string): DatabaseSync {
  const db = new DatabaseSync(indexPath)
  try {
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;')
    ensureSchema(db)
    return db
  } catch (err) {
    try {
      db.close()
    } catch {
      // ignore close error
    }
    throw err
  }
}

function openValidatedIndex(indexPath: string): DatabaseSync {
  const existed = existsSync(indexPath)
  if (!existed) return openFreshIndex(indexPath)

  const db = new DatabaseSync(indexPath)
  try {
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;')
    if (!hasValidSchema(db)) {
      db.close()
      removeIndexFiles(indexPath)
      return openFreshIndex(indexPath)
    }
    return db
  } catch (err) {
    try {
      db.close()
    } catch {
      // ignore close error
    }
    throw err
  }
}

function withIndexDb<T>(agentDir: string, fn: (db: DatabaseSync) => T): T {
  const indexPath = join(agentDir, MEMORY_INDEX_FILE_NAME)
  let attempt = 0
  while (true) {
    let db: DatabaseSync | null = null
    try {
      db = openValidatedIndex(indexPath)
      return fn(db)
    } catch (err) {
      if (db) {
        try {
          db.close()
        } catch {
          // ignore close error
        }
        db = null
      }
      if (attempt === 0) {
        attempt += 1
        removeIndexFiles(indexPath)
        continue
      }
      throw err
    } finally {
      if (db) {
        try {
          db.close()
        } catch {
          // ignore close error
        }
      }
    }
  }
}

function isSafeTopicFileName(name: string): boolean {
  if (!name.toLowerCase().endsWith('.md')) return false
  try {
    return normalizeTopicName(name) === name
  } catch {
    return false
  }
}

interface ParsedTranscriptSlice {
  entries: Array<{ date: string; role: 'user' | 'assistant'; content: string; tokens: string }>
  consumedBytes: number
}

function parseTranscriptBuffer(buf: Buffer, fileName: string, mtimeMs: number): ParsedTranscriptSlice {
  if (buf.length === 0) return { entries: [], consumedBytes: 0 }

  const lastNewline = buf.lastIndexOf(0x0a)
  let completeBuf = buf
  let consumedBytes = buf.length
  let trailingLine: string | null = null

  if (lastNewline !== buf.length - 1) {
    // Trailing content without newline: parse if valid JSON, otherwise wait for completion
    const tailStr = buf
      .subarray(lastNewline + 1)
      .toString('utf8')
      .trim()
    if (tailStr) {
      try {
        JSON.parse(tailStr)
        trailingLine = tailStr
        completeBuf = lastNewline >= 0 ? buf.subarray(0, lastNewline + 1) : Buffer.alloc(0)
        consumedBytes = buf.length
      } catch {
        completeBuf = lastNewline >= 0 ? buf.subarray(0, lastNewline + 1) : Buffer.alloc(0)
        consumedBytes = lastNewline >= 0 ? lastNewline + 1 : 0
      }
    } else {
      consumedBytes = buf.length
    }
  }

  const lines = completeBuf.length > 0 ? completeBuf.toString('utf8').split('\n') : []
  if (trailingLine !== null) lines.push(trailingLine)

  const entries: ParsedTranscriptSlice['entries'] = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let entry: { type?: string; timestamp?: unknown; message?: { role?: string; content?: unknown } }
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (entry?.type !== 'message') continue
    const { role, content } = entry.message ?? {}
    if (role !== 'user' && role !== 'assistant') continue

    const candidates =
      role === 'user' ? unwrapUserMessageTexts(textOf({ role, content })) : [textOf({ role, content }).trim()]
    const date = resolveDate(fileName, entry.timestamp, mtimeMs)

    for (const candidate of candidates) {
      if (!candidate) continue
      const tokens = tokenizeMemoryText(candidate)
      if (!tokens) continue
      entries.push({ date, role, content: candidate, tokens })
    }
  }

  return { entries, consumedBytes }
}

function syncMemoryIndexWithDb(db: DatabaseSync, agentDir: string): MemoryIndexSyncStats {
  const stats: MemoryIndexSyncStats = {
    transcriptsIndexed: 0,
    transcriptsRebuilt: 0,
    transcriptsSkipped: 0,
    transcriptsPruned: 0,
    topicsIndexed: 0,
    topicsSkipped: 0,
    topicsPruned: 0,
    entriesAdded: 0,
  }

  const existingSources = db
    .prepare('SELECT source_type, source_name, offset, size, mtime_ms FROM memory_sources')
    .all() as unknown as SourceRow[]
  const prevTranscripts = new Map<string, SourceRow>()
  const prevTopics = new Map<string, SourceRow>()
  for (const row of existingSources) {
    if (row.source_type === 'transcript') prevTranscripts.set(row.source_name, row)
    else if (row.source_type === 'topic') prevTopics.set(row.source_name, row)
  }

  const transcriptActions: Array<{
    name: string
    path: string
    size: number
    mtimeMs: number
    from: number
    rebuild: boolean
  }> = []
  const seenTranscripts = new Set<string>()

  for (const entry of readdirSync(agentDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    seenTranscripts.add(entry.name)
    const filePath = join(agentDir, entry.name)
    const st = statSync(filePath)
    const prev = prevTranscripts.get(entry.name)
    if (prev && st.size === prev.offset && st.size === prev.size && st.mtimeMs === prev.mtime_ms) {
      stats.transcriptsSkipped += 1
      continue
    }
    if (prev && st.size > prev.offset) {
      transcriptActions.push({
        name: entry.name,
        path: filePath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        from: prev.offset,
        rebuild: false,
      })
    } else {
      transcriptActions.push({
        name: entry.name,
        path: filePath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        from: 0,
        rebuild: prev !== undefined,
      })
    }
  }

  const prunedTranscripts: string[] = []
  for (const name of prevTranscripts.keys()) {
    if (!seenTranscripts.has(name)) prunedTranscripts.push(name)
  }

  const topicActions: Array<{ name: string; path: string; size: number; mtimeMs: number }> = []
  const seenTopics = new Set<string>()
  const topicsDir = join(agentDir, MEMORY_TOPICS_DIR)
  if (existsSync(topicsDir)) {
    for (const entry of readdirSync(topicsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !isSafeTopicFileName(entry.name)) continue
      seenTopics.add(entry.name)
      const filePath = join(topicsDir, entry.name)
      const st = statSync(filePath)
      const prev = prevTopics.get(entry.name)
      if (prev && st.size === prev.size && st.mtimeMs === prev.mtime_ms) {
        stats.topicsSkipped += 1
        continue
      }
      topicActions.push({ name: entry.name, path: filePath, size: st.size, mtimeMs: st.mtimeMs })
    }
  }

  const prunedTopics: string[] = []
  for (const name of prevTopics.keys()) {
    if (!seenTopics.has(name)) prunedTopics.push(name)
  }

  if (
    transcriptActions.length === 0 &&
    prunedTranscripts.length === 0 &&
    topicActions.length === 0 &&
    prunedTopics.length === 0
  ) {
    return stats
  }

  const deleteFtsForSource = db.prepare(
    'DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memory_entries WHERE source_type = ? AND source_name = ?)'
  )
  const deleteEntriesForSource = db.prepare('DELETE FROM memory_entries WHERE source_type = ? AND source_name = ?')
  const deleteSource = db.prepare('DELETE FROM memory_sources WHERE source_type = ? AND source_name = ?')
  const insertEntry = db.prepare(
    'INSERT INTO memory_entries (source_type, source_name, date, role, content) VALUES (?, ?, ?, ?, ?)'
  )
  const insertFts = db.prepare('INSERT INTO memory_fts (rowid, tokens) VALUES (?, ?)')
  const upsertSource = db.prepare(`
    INSERT INTO memory_sources (source_type, source_name, offset, size, mtime_ms)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_type, source_name)
    DO UPDATE SET offset = excluded.offset, size = excluded.size, mtime_ms = excluded.mtime_ms
  `)

  const clearSource = (sourceType: MemorySourceType, sourceName: string): void => {
    deleteFtsForSource.run(sourceType, sourceName)
    deleteEntriesForSource.run(sourceType, sourceName)
  }

  db.exec('BEGIN')
  try {
    for (const name of prunedTranscripts) {
      clearSource('transcript', name)
      deleteSource.run('transcript', name)
      stats.transcriptsPruned += 1
    }

    for (const action of transcriptActions) {
      if (action.rebuild) {
        clearSource('transcript', action.name)
        stats.transcriptsRebuilt += 1
      }
      const buf = readBytes(action.path, action.from, action.size)
      const parsed = parseTranscriptBuffer(buf, action.name, action.mtimeMs)
      for (const item of parsed.entries) {
        const res = insertEntry.run('transcript', action.name, item.date, item.role, item.content)
        insertFts.run(Number(res.lastInsertRowid), item.tokens)
        stats.entriesAdded += 1
      }
      upsertSource.run('transcript', action.name, action.from + parsed.consumedBytes, action.size, action.mtimeMs)
      stats.transcriptsIndexed += 1
    }

    for (const name of prunedTopics) {
      clearSource('topic', name)
      deleteSource.run('topic', name)
      stats.topicsPruned += 1
    }

    for (const action of topicActions) {
      clearSource('topic', action.name)
      const raw = readFileSync(action.path, 'utf8')
      const date = new Date(action.mtimeMs).toISOString().slice(0, 10)
      for (const chunk of splitTopicMarkdown(raw)) {
        const tokens = tokenizeMemoryText(chunk)
        if (!tokens) continue
        const res = insertEntry.run('topic', action.name, date, 'topic', chunk)
        insertFts.run(Number(res.lastInsertRowid), tokens)
        stats.entriesAdded += 1
      }
      upsertSource.run('topic', action.name, action.size, action.size, action.mtimeMs)
      stats.topicsIndexed += 1
    }

    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore rollback error
    }
    throw err
  }

  return stats
}

export function syncMemoryIndex(agentDir: string): MemoryIndexSyncStats {
  if (!existsSync(agentDir)) {
    return {
      transcriptsIndexed: 0,
      transcriptsRebuilt: 0,
      transcriptsSkipped: 0,
      transcriptsPruned: 0,
      topicsIndexed: 0,
      topicsSkipped: 0,
      topicsPruned: 0,
      entriesAdded: 0,
    }
  }
  return withIndexDb(agentDir, (db) => syncMemoryIndexWithDb(db, agentDir))
}

// 单文件定点清理：会话删除时立即移除该 .jsonl 的 FTS5/entries/sources 记录（O(1)，索引文件不存在时直接跳过）
export function pruneTranscriptFromIndex(agentDir: string, sourceName: string): boolean {
  const indexPath = join(agentDir, MEMORY_INDEX_FILE_NAME)
  if (!sourceName || !existsSync(indexPath)) return false
  return withIndexDb(agentDir, (db) => {
    db.exec('BEGIN')
    try {
      db.prepare(
        'DELETE FROM memory_fts WHERE rowid IN (SELECT id FROM memory_entries WHERE source_type = ? AND source_name = ?)'
      ).run('transcript', sourceName)
      db.prepare('DELETE FROM memory_entries WHERE source_type = ? AND source_name = ?').run('transcript', sourceName)
      const res = db
        .prepare('DELETE FROM memory_sources WHERE source_type = ? AND source_name = ?')
        .run('transcript', sourceName)
      db.exec('COMMIT')
      return Number(res.changes) > 0
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }
  })
}

const RANKED_FTS_SQL = `
  SELECT
    e.id,
    e.source_type,
    e.source_name,
    e.date,
    e.role,
    e.content
  FROM memory_fts
  JOIN memory_entries e ON e.id = memory_fts.rowid
  WHERE memory_fts MATCH ?
  ORDER BY
    (bm25(memory_fts) - (0.25 / (1.0 + MAX(0.0, julianday('now') - COALESCE(julianday(e.date), julianday('now') - 3650)) / 30.0))) ASC,
    e.date DESC,
    e.id DESC
  LIMIT ?
`

export function queryMemoryIndex(agentDir: string, query: string, limit = DEFAULT_LIMIT): MemorySearchHit[] {
  if (!existsSync(agentDir)) return []
  const plan = buildQueryPlan(query)
  if (plan.orTerms.length === 0) return []
  const maxHits = clampLimit(limit)

  return withIndexDb(agentDir, (db) => {
    syncMemoryIndexWithDb(db, agentDir)

    const stmt = db.prepare(RANKED_FTS_SQL)
    const hits: MemorySearchHit[] = []
    const seenIds = new Set<number>()

    const pushRow = (row: SearchRow): void => {
      if (seenIds.has(row.id) || hits.length >= maxHits) return
      seenIds.add(row.id)
      hits.push({
        date: row.date,
        role: row.role,
        excerpt: makeExcerpt(row.content, plan),
        source: row.source_name,
      })
    }

    if (plan.andTerms.length > 0) {
      const andExpr = plan.andTerms.map(quoteFtsTerm).join(' AND ')
      const andRows = stmt.all(andExpr, maxHits) as unknown as SearchRow[]
      for (const row of andRows) pushRow(row)
    }

    const sameSingleQuery =
      plan.andTerms.length === 1 && plan.orTerms.length === 1 && plan.andTerms[0] === plan.orTerms[0]

    if (hits.length < maxHits && !sameSingleQuery) {
      const orExpr = plan.orTerms.map(quoteFtsTerm).join(' OR ')
      const orRows = stmt.all(orExpr, maxHits + seenIds.size) as unknown as SearchRow[]
      for (const row of orRows) pushRow(row)
    }

    return hits
  })
}
