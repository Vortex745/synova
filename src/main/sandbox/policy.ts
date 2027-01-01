import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { SandboxRiskLevel } from '../../shared/protocol.ts'

export type SandboxProfile = 'router-readonly' | 'worker'

export type SandboxRiskCategory =
  | 'destructive-system'
  | 'delete-outside-workspace'
  | 'write-outside-workspace'
  | 'sensitive-path'
  | 'remote-script-exec'
  | 'readonly-violation'

export type PolicyDecision =
  | { verdict: 'allow' }
  | { verdict: 'deny'; reason: string }
  | {
      verdict: 'ask'
      risk: SandboxRiskLevel
      category: SandboxRiskCategory
      summary: string
      commandOrPath: string
      reason: string
    }

export interface PolicyContext {
  profile: SandboxProfile
  cwd: string
  agentDir?: string
  vaultDir?: string
}

export interface ToolCallPolicyInput {
  toolName: string
  input: Record<string, unknown>
}

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/
const GIT_BASH_DRIVE_RE = /^\/([a-zA-Z])(?:\/(.*))?$/

function normalizeForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function expandHomeAndPosixDrive(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return trimmed
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  if (process.platform === 'win32') {
    const driveMatch = GIT_BASH_DRIVE_RE.exec(trimmed)
    if (driveMatch) {
      const letter = driveMatch[1]!.toUpperCase()
      const rest = (driveMatch[2] ?? '').replace(/\//g, '\\')
      return rest ? `${letter}:\\${rest}` : `${letter}:\\`
    }
  }
  return trimmed
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath)
  const tail: string[] = []
  let current = abs
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return abs
    tail.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''))
    current = parent
  }
  try {
    const realBase = realpathSync(current)
    return tail.length > 0 ? join(realBase, ...tail) : realBase
  } catch {
    return abs
  }
}

export function isPathInside(rootDir: string, candidatePath: string): boolean {
  const realRoot = canonicalizePath(rootDir)
  const realTarget = canonicalizePath(candidatePath)
  const rel = relative(normalizeForCompare(realRoot), normalizeForCompare(realTarget))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolveCandidatePath(cwd: string, rawPath: string): string {
  const expanded = expandHomeAndPosixDrive(rawPath)
  if (WIN_DRIVE_RE.test(expanded) || isAbsolute(expanded)) {
    return resolve(expanded)
  }
  return resolve(cwd, expanded)
}

function getSensitivePaths(
  agentDir?: string,
  vaultDir?: string
): Array<{ label: string; path: string; hardDeny?: boolean }> {
  const home = homedir()
  const list: Array<{ label: string; path: string; hardDeny?: boolean }> = [
    { label: 'SSH 密钥目录 (~/.ssh)', path: join(home, '.ssh') },
    { label: 'AWS 凭据目录 (~/.aws)', path: join(home, '.aws') },
    { label: 'GPG 密钥目录 (~/.gnupg)', path: join(home, '.gnupg') },
  ]
  if (vaultDir) {
    list.push({ label: '集中加密密钥仓库 (.vault)', path: vaultDir, hardDeny: true })
  }
  if (agentDir) {
    const userDataDir = dirname(agentDir)
    if (!vaultDir) {
      list.push({ label: '集中加密密钥仓库 (.vault)', path: join(userDataDir, '.vault'), hardDeny: true })
    }
    list.push(
      { label: '模型认证文件 (auth.json)', path: join(agentDir, 'auth.json'), hardDeny: true },
      { label: '模型配置文件 (models.json)', path: join(agentDir, 'models.json'), hardDeny: true },
      { label: '应用数据库 (app.db)', path: join(userDataDir, 'app.db') },
      { label: '应用数据库日志 (app.db-wal)', path: join(userDataDir, 'app.db-wal') },
      { label: '应用数据库共享内存 (app.db-shm)', path: join(userDataDir, 'app.db-shm') }
    )
  }
  return list
}

function matchSensitivePath(
  targetPath: string,
  agentDir?: string,
  vaultDir?: string
): { label: string; hardDeny: boolean } | undefined {
  const targetNorm = normalizeForCompare(canonicalizePath(targetPath))
  for (const entry of getSensitivePaths(agentDir, vaultDir)) {
    const entryNorm = normalizeForCompare(canonicalizePath(entry.path))
    if (targetNorm === entryNorm) return { label: entry.label, hardDeny: entry.hardDeny === true }
    const rel = relative(entryNorm, targetNorm)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel))
      return { label: entry.label, hardDeny: entry.hardDeny === true }
  }
  return undefined
}

function isGitInternalPath(cwd: string, targetPath: string): boolean {
  const rel = relative(normalizeForCompare(canonicalizePath(cwd)), normalizeForCompare(canonicalizePath(targetPath)))
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  return segments.includes('.git')
}

function stripQuotesOnly(token: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!
    if (quote) {
      if (ch === quote) quote = null
      else out += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

function deobfuscateCommandToken(token: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (quote === '"' && ch === '\\' && i + 1 < token.length) {
        out += token[++i]!
      } else {
        out += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '\\' && i + 1 < token.length) {
      const next = token[i + 1]!
      if (/[a-zA-Z0-9._-]/.test(next)) {
        out += next
        i++
        continue
      }
    }
    out += ch
  }
  return out
}

function splitShellClauses(command: string): string[] {
  const clauses: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    const next = command[i + 1]
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && next !== undefined) {
        current += next
        i++
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\\' && next !== undefined) {
      current += ch + next
      i++
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (current.trim()) clauses.push(current.trim())
      current = ''
      continue
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) clauses.push(current.trim())
      current = ''
      i++
      continue
    }
    if (ch === '|') {
      if (current.trim()) clauses.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) clauses.push(current.trim())
  return clauses
}

function tokenizeClause(clause: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i]!
    const next = clause[i + 1]
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && next !== undefined) {
        current += next
        i++
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

function extractCommandName(tokens: string[]): { cmd: string; args: string[] } | null {
  let idx = 0
  while (idx < tokens.length && isEnvAssignment(tokens[idx]!)) idx++
  if (idx >= tokens.length) return null
  let raw = deobfuscateCommandToken(tokens[idx]!)
  while ((raw === 'command' || raw === 'env' || raw === 'noglob' || raw === 'nohup') && idx + 1 < tokens.length) {
    idx++
    while (idx < tokens.length && (isEnvAssignment(tokens[idx]!) || tokens[idx]!.startsWith('-'))) idx++
    if (idx >= tokens.length) return null
    raw = deobfuscateCommandToken(tokens[idx]!)
  }
  const base = raw.split(/[\\/]/).pop() ?? raw
  const normalized = base.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  return { cmd: normalized, args: tokens.slice(idx + 1) }
}

function extractRedirectionTargets(clause: string): string[] {
  const targets: string[] = []
  let quote: "'" | '"' | null = null
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (quote === '"' && ch === '\\' && i + 1 < clause.length) i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch !== '>') continue
    let j = i + 1
    if (clause[j] === '>') j++
    if (clause[j] === '&') {
      i = j
      continue
    }
    while (j < clause.length && /\s/.test(clause[j]!)) j++
    let target = ''
    let targetQuote: "'" | '"' | null = null
    while (j < clause.length) {
      const c = clause[j]!
      if (targetQuote) {
        if (c === targetQuote) targetQuote = null
        else target += c
        j++
        continue
      }
      if (c === "'" || c === '"') {
        targetQuote = c
        j++
        continue
      }
      if (/\s|[;&|]/.test(c)) break
      target += c
      j++
    }
    if (target) targets.push(target)
    i = j - 1
  }
  return targets
}

function isNullSink(target: string): boolean {
  const lower = target.trim().toLowerCase()
  return lower === '/dev/null' || lower === 'nul' || lower === 'nul:'
}

function hasDynamicShellExpansion(value: string): boolean {
  return /\$\(|`|\$[A-Za-z_{]/.test(value)
}

function isRootOrWildcardTarget(raw: string): boolean {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return true
  if (
    cleaned === '/' ||
    cleaned === '\\' ||
    cleaned === '~' ||
    cleaned === '.' ||
    cleaned === './' ||
    cleaned === '.\\'
  ) {
    return true
  }
  if (/^[a-zA-Z]:[\\/]?$/.test(cleaned) || /^\/[a-zA-Z]\/?$/.test(cleaned)) return true
  if (cleaned === '*' || cleaned === './*' || cleaned === '.\\*' || cleaned === '/*') return true
  return false
}

const DELETE_COMMANDS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'del',
  'erase',
  'rd',
  'remove-item',
  'ri',
  'clear-content',
  'clc',
  'sdelete',
])

const CRITICAL_SYSTEM_COMMANDS = new Set(['format', 'diskpart', 'mkfs', 'dd', 'shutdown', 'reboot', 'bcdedit'])

const READONLY_BLOCKED_COMMANDS = new Set([
  ...DELETE_COMMANDS,
  ...CRITICAL_SYSTEM_COMMANDS,
  'sudo',
  'su',
  'mv',
  'move',
  'move-item',
  'cp',
  'copy',
  'copy-item',
  'mkdir',
  'md',
  'new-item',
  'touch',
  'set-content',
  'add-content',
  'out-file',
  'tee',
  'chmod',
  'chown',
  'icacls',
  'takeown',
  'reg',
  'sc',
  'kill',
  'taskkill',
  'stop-process',
])

const SENSITIVE_COMMAND_MARKERS: Array<{ re: RegExp; label: string; hardDeny?: boolean }> = [
  { re: /(?:^|[\\/\s'"])\.vault(?:[\\/\s'"]|$)/i, label: '.vault', hardDeny: true },
  { re: /(?:^|[\\/\s'"])secrets\.enc\.json(?=$|[\s'":;,])/i, label: 'secrets.enc.json', hardDeny: true },
  { re: /(?:^|[\\/\s'"])models\.json(?=$|[\s'":;,])/i, label: 'models.json', hardDeny: true },
  { re: /(?:^|[\\/\s'"])auth\.json(?=$|[\s'":;,])/i, label: 'auth.json', hardDeny: true },
  { re: /(?:^|[\\/\s'"])app\.db(?:-wal|-shm)?(?=$|[\s'":;,])/i, label: 'app.db' },
  { re: /(?:~|[\\/])\.ssh(?:[\\/]|$|\s)/i, label: '~/.ssh' },
  { re: /(?:~|[\\/])\.aws(?:[\\/]|$|\s)/i, label: '~/.aws' },
  { re: /(?:~|[\\/])\.gnupg(?:[\\/]|$|\s)/i, label: '~/.gnupg' },
]

function askDecision(
  risk: SandboxRiskLevel,
  category: SandboxRiskCategory,
  summary: string,
  commandOrPath: string,
  reason: string
): PolicyDecision {
  return { verdict: 'ask', risk, category, summary, commandOrPath, reason }
}

function evaluateReadTool(input: Record<string, unknown>, ctx: PolicyContext): PolicyDecision {
  const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
  if (!rawPath) return { verdict: 'allow' }
  const resolved = resolveCandidatePath(ctx.cwd, rawPath)
  const sensitive = matchSensitivePath(resolved, ctx.agentDir, ctx.vaultDir)
  if (!sensitive) return { verdict: 'allow' }
  if (sensitive.hardDeny) {
    return { verdict: 'deny', reason: `集中密钥隔离策略禁止访问：${sensitive.label}` }
  }
  if (ctx.profile === 'router-readonly') {
    return { verdict: 'deny', reason: `主对话只读策略禁止读取敏感文件：${sensitive.label}` }
  }
  return askDecision(
    'high',
    'sensitive-path',
    `读取敏感文件：${sensitive.label}`,
    rawPath,
    `目标路径命中敏感凭据或数据库：${sensitive.label}`
  )
}

function evaluateWriteOrEditTool(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): PolicyDecision {
  const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
  if (!rawPath) return { verdict: 'allow' }
  const resolved = resolveCandidatePath(ctx.cwd, rawPath)
  const sensitive = matchSensitivePath(resolved, ctx.agentDir, ctx.vaultDir)
  if (sensitive) {
    if (sensitive.hardDeny) {
      return { verdict: 'deny', reason: `集中密钥隔离策略禁止修改：${sensitive.label}` }
    }
    if (ctx.profile === 'router-readonly') {
      return { verdict: 'deny', reason: `主对话只读策略禁止修改敏感文件：${sensitive.label}` }
    }
    return askDecision(
      'critical',
      'sensitive-path',
      `修改敏感文件：${sensitive.label}`,
      rawPath,
      `${toolName} 试图修改敏感文件（${sensitive.label}）`
    )
  }
  if (!isPathInside(ctx.cwd, resolved)) {
    if (ctx.profile === 'router-readonly') {
      return { verdict: 'deny', reason: `主对话只读策略禁止修改任务目录外文件：${rawPath}` }
    }
    return askDecision(
      'high',
      'write-outside-workspace',
      '修改任务目录外文件',
      rawPath,
      `${toolName} 目标路径超出当前任务目录（${ctx.cwd}）`
    )
  }
  if (isGitInternalPath(ctx.cwd, resolved)) {
    return askDecision(
      'high',
      'write-outside-workspace',
      '修改 .git 内部文件',
      rawPath,
      `${toolName} 试图写入受保护的 .git 目录`
    )
  }
  return { verdict: 'allow' }
}

function isFlagToken(token: string, cmd: string): boolean {
  const cleaned = stripQuotesOnly(token)
  if (!cleaned) return true
  if (cleaned === '--') return true
  if (cleaned.startsWith('-')) return true
  if ((cmd === 'del' || cmd === 'erase' || cmd === 'rd' || cmd === 'rmdir') && /^\/[a-zA-Z]/.test(cleaned)) {
    return true
  }
  return false
}

function evaluateBashCommand(command: string, ctx: PolicyContext): PolicyDecision {
  const trimmed = command.trim()
  if (!trimmed) return { verdict: 'allow' }

  // 检测远程脚本直接管道执行（curl/wget ... | sh/bash/pwsh 或 Invoke-Expression）
  if (
    /\b(?:curl|wget|irm|invoke-restmethod|invoke-webrequest)\b[\s\S]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b/i.test(
      trimmed
    )
  ) {
    if (ctx.profile === 'router-readonly') {
      return { verdict: 'deny', reason: '主对话只读策略禁止直接执行远程下载脚本' }
    }
    return askDecision(
      'critical',
      'remote-script-exec',
      '直接执行远程脚本',
      trimmed,
      '命令将网络下载内容直接交给 Shell 执行'
    )
  }

  // 检测直接读写敏感凭据/数据库文件
  for (const marker of SENSITIVE_COMMAND_MARKERS) {
    if (marker.re.test(trimmed)) {
      if (marker.hardDeny) {
        return { verdict: 'deny', reason: `集中密钥隔离策略禁止命令访问（${marker.label}）` }
      }
      if (ctx.profile === 'router-readonly') {
        return { verdict: 'deny', reason: `主对话只读策略禁止访问敏感路径（${marker.label}）` }
      }
      return askDecision(
        'high',
        'sensitive-path',
        `命令访问敏感路径（${marker.label}）`,
        trimmed,
        `命令引用了受保护的凭据或数据库：${marker.label}`
      )
    }
  }

  const clauses = splitShellClauses(trimmed)
  for (const clause of clauses) {
    const redirTargets = extractRedirectionTargets(clause)
    for (const target of redirTargets) {
      if (isNullSink(target)) continue
      if (ctx.profile === 'router-readonly') {
        return { verdict: 'deny', reason: `主对话只读策略禁止通过重定向写入文件：${target}` }
      }
      if (hasDynamicShellExpansion(target)) {
        return askDecision(
          'high',
          'write-outside-workspace',
          '向动态路径重定向写入',
          trimmed,
          `无法确认重定向目标「${target}」是否位于任务目录内`
        )
      }
      const resolvedTarget = resolveCandidatePath(ctx.cwd, target)
      const sensitive = matchSensitivePath(resolvedTarget, ctx.agentDir, ctx.vaultDir)
      if (sensitive) {
        if (sensitive.hardDeny) {
          return { verdict: 'deny', reason: `集中密钥隔离策略禁止重定向写入（${sensitive.label}）` }
        }
        return askDecision(
          'critical',
          'sensitive-path',
          `重定向写入敏感文件（${sensitive.label}）`,
          trimmed,
          `重定向目标命中受保护路径：${sensitive.label}`
        )
      }
      if (!isPathInside(ctx.cwd, resolvedTarget)) {
        return askDecision(
          'high',
          'write-outside-workspace',
          '向任务目录外写入文件',
          trimmed,
          `重定向目标「${target}」超出当前任务目录`
        )
      }
    }

    const tokens = tokenizeClause(clause)
    const parsed = extractCommandName(tokens)
    if (!parsed) continue
    const { cmd, args } = parsed
    const cleanArgs = args.map(stripQuotesOnly)
    const lowerArgs = cleanArgs.map((a) => a.toLowerCase())

    if (ctx.profile === 'router-readonly') {
      if (READONLY_BLOCKED_COMMANDS.has(cmd)) {
        return {
          verdict: 'deny',
          reason: `主对话只读策略禁止执行写/删或系统变更命令（${cmd}）；请通过 dispatch_task 派发给 Worker`,
        }
      }
      if (cmd === 'sed' && lowerArgs.some((a) => a === '-i' || a.startsWith('-i'))) {
        return {
          verdict: 'deny',
          reason: '主对话只读策略禁止原地修改文件（sed -i）；请通过 dispatch_task 派发给 Worker',
        }
      }
      if (cmd === 'find' && lowerArgs.includes('-delete')) {
        return { verdict: 'deny', reason: '主对话只读策略禁止执行 find -delete；请通过 dispatch_task 派发给 Worker' }
      }
      if (cmd === 'git') {
        const sub = lowerArgs.find((a) => !a.startsWith('-'))
        const readonlyGit = new Set([
          'status',
          'log',
          'diff',
          'show',
          'branch',
          'rev-parse',
          'ls-files',
          'grep',
          'describe',
        ])
        if (sub && !readonlyGit.has(sub)) {
          return {
            verdict: 'deny',
            reason: `主对话只读策略禁止执行修改型 git 子命令（git ${sub}）；请通过 dispatch_task 派发给 Worker`,
          }
        }
      }
      if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'pip' || cmd === 'pip3') {
        const sub = lowerArgs.find((a) => !a.startsWith('-'))
        const readonlyPkg = new Set(['list', 'ls', 'view', 'info', 'show', 'outdated', 'version', '--version', '-v'])
        if (sub && !readonlyPkg.has(sub)) {
          return {
            verdict: 'deny',
            reason: `主对话只读策略禁止执行包变更命令（${cmd} ${sub}）；请通过 dispatch_task 派发给 Worker`,
          }
        }
      }
      continue
    }

    // ---- Worker 模式 ----
    if (CRITICAL_SYSTEM_COMMANDS.has(cmd)) {
      return askDecision(
        'critical',
        'destructive-system',
        `高危系统命令：${cmd}`,
        trimmed,
        `命令「${cmd}」会修改或破坏操作系统与磁盘状态`
      )
    }
    if (cmd === 'sudo' || cmd === 'su') {
      return askDecision(
        'critical',
        'destructive-system',
        `提权执行命令：${cmd}`,
        trimmed,
        '命令尝试提升系统权限执行操作'
      )
    }
    if ((cmd === 'chmod' || cmd === 'chown') && cleanArgs.some((a) => /(?:^|[^0-9])777(?:[^0-9]|$)/.test(a))) {
      return askDecision(
        'high',
        'destructive-system',
        `宽松权限变更：${cmd} 777`,
        trimmed,
        '命令尝试将文件或目录权限设为 777'
      )
    }
    if (cmd === 'git') {
      const sub = lowerArgs.find((a) => !a.startsWith('-'))
      if (sub === 'reset' && lowerArgs.includes('--hard')) {
        return askDecision(
          'high',
          'delete-outside-workspace',
          '执行 git reset --hard',
          trimmed,
          '将不可逆丢弃工作区与暂存区改动'
        )
      }
      if (sub === 'clean' && lowerArgs.some((a) => /^-[a-z]*f/.test(a) || a === '--force')) {
        return askDecision(
          'high',
          'delete-outside-workspace',
          '执行 git clean 清理未跟踪文件',
          trimmed,
          '将直接删除未跟踪的文件或目录'
        )
      }
    }
    if (cmd === 'find' && lowerArgs.includes('-delete')) {
      const paths = cleanArgs.filter((a) => !a.startsWith('-') && a !== '!' && a !== '(' && a !== ')')
      const targetRoot = paths[0] ?? '.'
      if (hasDynamicShellExpansion(targetRoot) || isRootOrWildcardTarget(targetRoot)) {
        return askDecision(
          'high',
          'delete-outside-workspace',
          '批量删除文件（find -delete）',
          trimmed,
          'find -delete 将批量删除匹配文件且无法自动恢复'
        )
      }
      const resolved = resolveCandidatePath(ctx.cwd, targetRoot)
      if (!isPathInside(ctx.cwd, resolved)) {
        return askDecision(
          'high',
          'delete-outside-workspace',
          '删除任务目录外文件（find -delete）',
          trimmed,
          `目标目录「${targetRoot}」位于当前任务目录之外`
        )
      }
      return askDecision(
        'high',
        'delete-outside-workspace',
        '批量删除文件（find -delete）',
        trimmed,
        'find -delete 会递归删除所有匹配项'
      )
    }
    if (DELETE_COMMANDS.has(cmd)) {
      const targets: string[] = []
      let afterDoubleDash = false
      for (const rawArg of args) {
        const arg = stripQuotesOnly(rawArg)
        if (!afterDoubleDash && arg === '--') {
          afterDoubleDash = true
          continue
        }
        if (!afterDoubleDash && isFlagToken(rawArg, cmd)) continue
        targets.push(arg)
      }
      if (targets.length === 0) {
        return askDecision(
          'high',
          'delete-outside-workspace',
          `执行删除命令：${cmd}`,
          trimmed,
          '删除命令缺少可校验的目标路径'
        )
      }
      for (const target of targets) {
        if (hasDynamicShellExpansion(target)) {
          return askDecision(
            'high',
            'delete-outside-workspace',
            '删除动态路径文件',
            trimmed,
            `删除目标「${target}」包含变量或子命令，无法静态确认位于任务目录内`
          )
        }
        if (isRootOrWildcardTarget(target)) {
          const isSystemRoot = target === '/' || target === '\\' || target === '~' || /^[a-zA-Z]:[\\/]?$/.test(target)
          return askDecision(
            isSystemRoot ? 'critical' : 'high',
            'delete-outside-workspace',
            isSystemRoot ? '删除根目录或用户主目录' : '大范围清空当前目录',
            trimmed,
            `删除目标「${target}」影响范围过大或指向系统根路径`
          )
        }
        const resolved = resolveCandidatePath(ctx.cwd, target)
        const sensitive = matchSensitivePath(resolved, ctx.agentDir, ctx.vaultDir)
        if (sensitive) {
          if (sensitive.hardDeny) {
            return { verdict: 'deny', reason: `集中密钥隔离策略禁止删除（${sensitive.label}）` }
          }
          return askDecision(
            'critical',
            'sensitive-path',
            `删除敏感路径：${sensitive.label}`,
            trimmed,
            `删除目标命中受保护路径：${sensitive.label}`
          )
        }
        if (!isPathInside(ctx.cwd, resolved)) {
          return askDecision(
            'high',
            'delete-outside-workspace',
            '删除任务目录外文件',
            trimmed,
            `删除目标「${target}」超出当前任务目录（${ctx.cwd}）`
          )
        }
        if (isGitInternalPath(ctx.cwd, resolved)) {
          return askDecision(
            'high',
            'delete-outside-workspace',
            '删除 .git 内部文件',
            trimmed,
            '禁止未经确认删除 .git 目录内容'
          )
        }
      }
    }
  }

  return { verdict: 'allow' }
}

export function evaluateToolCall(call: ToolCallPolicyInput, ctx: PolicyContext): PolicyDecision {
  const { toolName, input } = call
  if (toolName === 'read') return evaluateReadTool(input, ctx)
  if (toolName === 'write' || toolName === 'edit') return evaluateWriteOrEditTool(toolName, input, ctx)
  if (toolName === 'bash' || toolName === 'powershell') {
    const command = typeof input.command === 'string' ? input.command : ''
    return evaluateBashCommand(command, ctx)
  }
  return { verdict: 'allow' }
}
