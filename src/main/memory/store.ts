import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { MemoryTopicSummary } from '../../shared/protocol.ts'

export const MEMORY_FILE_NAME = 'MEMORY.md'
export const MEMORY_BACKUP_NAME = 'MEMORY.md.bak'
export const MEMORY_TOPICS_DIR = 'memory'
export const TOPIC_MAX_BYTES = 16 * 1024
const TOPIC_SUMMARY_MAX_CHARS = 80
const TOPIC_INDEX_HEADING = '## 专题目录'
const TOPIC_FILE_NAME_RE = /^[a-z0-9][a-z0-9-_]{0,63}\.md$/i

// 按规范化后的 agentDir 维度的进程内提交锁：只包毫秒级磁盘提交，绝不包 LLM 网络调用。
const commitLocks = new Map<string, Promise<void>>()

function lockKey(agentDir: string): string {
  const normalized = resolve(agentDir)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export async function withMemoryCommitLock<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const key = lockKey(agentDir)
  const prev = commitLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise
  })
  const tail = prev.then(() => current)
  commitLocks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (commitLocks.get(key) === tail) commitLocks.delete(key)
  }
}

export function writeAtomically(target: string, text: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, target)
}

export function backupMemoryFile(agentDir: string): void {
  const src = join(agentDir, MEMORY_FILE_NAME)
  if (!existsSync(src)) return
  copyFileSync(src, join(agentDir, MEMORY_BACKUP_NAME))
}

export function normalizeTopicName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes('\\')) {
    throw new Error(`非法记忆专题名：${rawName}`)
  }
  const withoutPrefix = trimmed.startsWith(`${MEMORY_TOPICS_DIR}/`)
    ? trimmed.slice(MEMORY_TOPICS_DIR.length + 1)
    : trimmed
  if (!withoutPrefix || withoutPrefix.includes('/')) {
    throw new Error(`非法记忆专题名：${rawName}`)
  }
  const candidate = /\.md$/i.test(withoutPrefix) ? withoutPrefix : `${withoutPrefix}.md`
  if (!TOPIC_FILE_NAME_RE.test(candidate)) {
    throw new Error(`非法记忆专题名：${rawName}`)
  }
  return candidate
}

function resolveTopicPath(agentDir: string, rawName: string): { fileName: string; filePath: string } {
  const fileName = normalizeTopicName(rawName)
  const topicsDir = resolve(agentDir, MEMORY_TOPICS_DIR)
  const filePath = resolve(topicsDir, fileName)
  if (dirname(filePath) !== topicsDir) {
    throw new Error(`非法记忆专题名：${rawName}`)
  }
  return { fileName, filePath }
}

export function extractTopicSummary(content: string): string {
  const lines = content.split(/\r?\n/).map((line) => line.trim())
  const heading = lines.find((line) => /^#{1,6}\s+\S/.test(line))
  const first = heading ?? lines.find((line) => line.length > 0) ?? ''
  return first
    .replace(/^#+\s*/, '')
    .trim()
    .slice(0, TOPIC_SUMMARY_MAX_CHARS)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function topicLinePattern(fileName: string): RegExp {
  return new RegExp(`^[ \\t]*[-*]\\s+\`?${MEMORY_TOPICS_DIR}/${escapeRegExp(fileName)}\`?\\s*[：:].*$`, 'im')
}

function formatTopicIndexLine(topic: MemoryTopicSummary): string {
  return `- ${MEMORY_TOPICS_DIR}/${topic.name}：${topic.summary || topic.name}`
}

function appendTopicIndexLines(markdown: string, topics: MemoryTopicSummary[]): string {
  const lines = topics.map(formatTopicIndexLine).join('\n')
  const trimmed = markdown.trimEnd()
  if (trimmed.length === 0) return `${TOPIC_INDEX_HEADING}\n${lines}`
  const hasIndexSection =
    /^#{1,6}\s*专题目录\s*$/m.test(trimmed) ||
    new RegExp(`^[ \\t]*[-*]\\s+\`?${MEMORY_TOPICS_DIR}/[^\\s\`：:]+\`?\\s*[：:]`, 'im').test(trimmed)
  return hasIndexSection ? `${trimmed}\n${lines}` : `${trimmed}\n\n${TOPIC_INDEX_HEADING}\n${lines}`
}

function upsertTopicIndex(markdown: string, topic: MemoryTopicSummary): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const pattern = topicLinePattern(topic.name)
  const line = formatTopicIndexLine(topic)
  if (pattern.test(normalized)) {
    return normalized.replace(pattern, () => line)
  }
  return appendTopicIndexLines(normalized, [topic])
}

export function reconcileTopicIndex(markdown: string, topics: MemoryTopicSummary[]): string {
  if (topics.length === 0) return markdown
  const normalized = markdown.replace(/\r\n/g, '\n')
  const missing = topics.filter((topic) => !topicLinePattern(topic.name).test(normalized))
  if (missing.length === 0) return markdown
  return appendTopicIndexLines(normalized, missing)
}

export function listTopics(agentDir: string): MemoryTopicSummary[] {
  const topicsDir = join(agentDir, MEMORY_TOPICS_DIR)
  if (!existsSync(topicsDir)) return []
  const names = readdirSync(topicsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && TOPIC_FILE_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return names.map((name) => ({
    name,
    summary: extractTopicSummary(readFileSync(join(topicsDir, name), 'utf8')),
  }))
}

export function readTopic(agentDir: string, name: string): string {
  const { fileName, filePath } = resolveTopicPath(agentDir, name)
  if (!existsSync(filePath)) {
    throw new Error(`记忆专题不存在：${fileName}`)
  }
  return readFileSync(filePath, 'utf8')
}

export async function writeTopic(agentDir: string, name: string, content: string): Promise<MemoryTopicSummary> {
  const { fileName, filePath } = resolveTopicPath(agentDir, name)
  if (content.trim().length === 0) {
    throw new Error('记忆专题内容不能为空')
  }
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > TOPIC_MAX_BYTES) {
    throw new Error(`记忆专题超出 ${TOPIC_MAX_BYTES} 字节上限（当前 ${bytes} 字节）`)
  }
  return withMemoryCommitLock(agentDir, () => {
    const topicsDir = join(agentDir, MEMORY_TOPICS_DIR)
    mkdirSync(topicsDir, { recursive: true })
    writeAtomically(filePath, content)
    const summary = extractTopicSummary(content)
    const topic: MemoryTopicSummary = { name: fileName, summary }
    const memoryPath = join(agentDir, MEMORY_FILE_NAME)
    const existing = existsSync(memoryPath) ? readFileSync(memoryPath, 'utf8') : ''
    const nextMemory = upsertTopicIndex(existing, topic)
    backupMemoryFile(agentDir)
    writeAtomically(memoryPath, nextMemory)
    return topic
  })
}
