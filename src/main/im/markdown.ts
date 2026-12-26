import type { ChatApprovalRequestEvent, SandboxApprovalDecision } from '../../shared/protocol.ts'

export type ImSlashCommand = 'new' | 'stop' | 'status' | 'help'

export interface ParsedApprovalCommand {
  decision: SandboxApprovalDecision
  shortCode?: string
}

const ALLOW_RE = /^(?:允许|同意|批准|通过|allow|approve|yes|y)(?:\s+#?([A-Za-z]\d+))?$/i
const DENY_RE = /^(?:拒绝|不同意|拦截|取消|deny|reject|no|n)(?:\s+#?([A-Za-z]\d+))?$/i

export function parseApprovalCommand(text: string): ParsedApprovalCommand | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const allowMatch = ALLOW_RE.exec(trimmed)
  if (allowMatch) {
    return {
      decision: 'allow',
      ...(allowMatch[1] ? { shortCode: allowMatch[1].toUpperCase() } : {}),
    }
  }
  const denyMatch = DENY_RE.exec(trimmed)
  if (denyMatch) {
    return {
      decision: 'deny',
      ...(denyMatch[1] ? { shortCode: denyMatch[1].toUpperCase() } : {}),
    }
  }
  return null
}

export function parseImSlashCommand(text: string): { command: ImSlashCommand } | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const firstToken = trimmed.split(/\s+/, 1)[0]?.toLowerCase()
  if (firstToken === '/new') return { command: 'new' }
  if (firstToken === '/stop') return { command: 'stop' }
  if (firstToken === '/status') return { command: 'status' }
  if (firstToken === '/help') return { command: 'help' }
  return null
}

export function formatApprovalPrompt(event: ChatApprovalRequestEvent, timeoutSec: number): string {
  const code = event.shortCode ? `#${event.shortCode}` : event.id.slice(0, 6)
  const riskLabel = event.risk === 'critical' ? '极高风险' : '高风险'
  const minutes = Math.max(1, Math.round(timeoutSec / 60))
  return [
    `【高危操作待确认 ${code}】`,
    `风险等级：${riskLabel}（${event.toolName}）`,
    `任务：${event.taskTitle}`,
    `摘要：${event.summary}`,
    `命令/路径：${event.commandOrPath}`,
    `原因：${event.reason}`,
    '',
    `请在 ${minutes} 分钟内回复「允许」或「拒绝」（多条待确认时请带编号，如：允许 ${event.shortCode ?? code}）。超时将自动拒绝。`,
  ].join('\n')
}

export function formatAmbiguousApprovalsPrompt(pending: ChatApprovalRequestEvent[]): string {
  const lines = ['当前有多条待确认的高危操作，请附带编号回复（例如「允许 A1」或「拒绝 A1」）：']
  for (const item of pending) {
    lines.push(`- ${item.shortCode ?? item.id.slice(0, 6)}：${item.summary}（${item.commandOrPath}）`)
  }
  return lines.join('\n')
}

export function formatImHelpMessage(): string {
  return [
    'Synova 快捷指令：',
    '- /new：开启新会话（旧记录保留在桌面侧边栏）',
    '- /stop：中止当前回复与进行中的后台任务',
    '- /status：查看当前会话与任务状态',
    '- /help：显示本帮助',
    '高危操作确认时，直接回复「允许」或「拒绝」（多条时附带编号，如「允许 A1」）。',
  ].join('\n')
}

/**
 * 将长回复按段落与换行安全切分，确保每段不超过平台单条字符上限（如 QQ 2000 字），
 * 同时避免把 Markdown 代码块腰斩后失去闭合围栏。
 */
export function splitTextChunks(text: string, maxChars: number): string[] {
  const normalized = text.trim()
  if (!normalized) return []
  const limit = Math.max(64, maxChars)
  if (normalized.length <= limit) return [normalized]

  const lines = normalized.split('\n')
  const chunks: string[] = []
  let current = ''
  let openFence: string | null = null

  const pushChunk = (raw: string): void => {
    const trimmed = raw.trim()
    if (trimmed) chunks.push(trimmed)
  }

  for (const line of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trim())
    const nextCandidate = current ? `${current}\n${line}` : line
    const closingOverhead = openFence ? openFence.length + 1 : 0

    if (nextCandidate.length + closingOverhead <= limit) {
      current = nextCandidate
      if (fenceMatch) {
        if (!openFence) openFence = fenceMatch[1]!
        else if (line.trim().startsWith(openFence)) openFence = null
      }
      continue
    }

    if (current) {
      pushChunk(openFence ? `${current}\n${openFence}` : current)
      current = openFence ? `${openFence}\n` : ''
    }

    // 单行本身超过上限时按字符切分
    let remaining = line
    const effectiveLimit = Math.max(32, limit - (openFence ? openFence.length * 2 + 2 : 0))
    while (remaining.length > effectiveLimit) {
      const piece = remaining.slice(0, effectiveLimit)
      const combined = current ? `${current}${piece}` : piece
      pushChunk(openFence ? `${combined}\n${openFence}` : combined)
      remaining = remaining.slice(effectiveLimit)
      current = openFence ? `${openFence}\n` : ''
    }
    current = current ? `${current}${remaining}` : remaining
    if (fenceMatch) {
      if (!openFence) openFence = fenceMatch[1]!
      else if (line.trim().startsWith(openFence)) openFence = null
    }
  }

  if (current) {
    pushChunk(openFence ? `${current}\n${openFence}` : current)
  }
  return chunks
}
