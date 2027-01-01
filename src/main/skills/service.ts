import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  type Dirent,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { loadSkills, parseFrontmatter, stripFrontmatter, type LoadSkillsResult } from '@earendil-works/pi-coding-agent'
import type {
  SkillCardView,
  SkillDetailView,
  SkillSource,
  SkillsImportResponse,
  SkillsListResponse,
} from '../../shared/protocol.ts'
import type { AppDb } from '../db/client.ts'
import { getSkillsEnabledMap, setSkillsEnabledMap } from '../db/skills-enabled.ts'
import { ensureWorkerSkills } from '../tasks/worker.ts'

export const WORKER_BUILTIN_SKILLS = new Set(['file-edit', 'command-run'])

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_SKILL_NAME_LENGTH = 64
const MAX_SKILL_DESCRIPTION_LENGTH = 1024
const MAX_COMPANION_FILES = 100
const MAX_IMPORT_FILES = 200
const MAX_IMPORT_BYTES = 10 * 1024 * 1024

interface DiscoveredSkill {
  id: string
  name: string
  description: string
  source: SkillSource
  filePath: string
  baseDir: string
  mtimeMs: number
}

interface DiscoveryResult {
  entries: DiscoveredSkill[]
  exists: boolean
  diagnostics: string[]
}

interface ValidatedFrontmatter {
  name: string
  description: string
}

interface PlannedCopyFile {
  srcPath: string
  relPath: string
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join('/')
}

function normalizeForCompare(pathValue: string): string {
  const resolved = resolve(pathValue)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(rootPath: string, candidatePath: string, allowEqual = true): boolean {
  const rootNorm = normalizeForCompare(rootPath)
  const candNorm = normalizeForCompare(candidatePath)
  const rel = relative(rootNorm, candNorm)
  if (rel === '') return allowEqual
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function isSkippedDirEntry(name: string): boolean {
  return name === '.git' || name === 'node_modules' || name.startsWith('.')
}

function isSkippedImportEntry(name: string): boolean {
  return (
    name === '.git' || name === 'node_modules' || name === '.DS_Store' || name === 'Thumbs.db' || name.endsWith('.tmp')
  )
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function resolveGlobalSkillsDir(): string {
  return process.env.SYNOVA_GLOBAL_SKILLS_DIR?.trim() || join(homedir(), '.agents', 'skills')
}

export function resolveImportedSkillsDir(agentDir: string): string {
  return join(agentDir, 'skills')
}

function skillId(source: SkillSource, name: string): string {
  return `${source}:${name}`
}

function oppositeSource(source: SkillSource): SkillSource {
  return source === 'global' ? 'imported' : 'global'
}

function isEnabledByMap(map: Record<string, boolean>, source: SkillSource, name: string): boolean {
  const id = skillId(source, name)
  if (Object.hasOwn(map, id)) return map[id]
  return source === 'imported'
}

function validateSkillFrontmatter(
  raw: string
): { ok: true; value: ValidatedFrontmatter } | { ok: false; error: string } {
  let frontmatter: unknown
  try {
    ;({ frontmatter } = parseFrontmatter(raw))
  } catch (err) {
    return { ok: false, error: `技能 frontmatter 解析失败：${errorMessageOf(err)}` }
  }
  if (typeof frontmatter !== 'object' || frontmatter === null || Array.isArray(frontmatter)) {
    return { ok: false, error: '技能 frontmatter 必须为 YAML 键值对象' }
  }
  const record = frontmatter as Record<string, unknown>
  const name = record.name
  if (typeof name !== 'string' || name.length < 1 || name.length > MAX_SKILL_NAME_LENGTH || !SKILL_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `技能名称无效（需为 1-${MAX_SKILL_NAME_LENGTH} 位小写字母、数字与单连字符）`,
    }
  }
  const description = record.description
  if (typeof description !== 'string' || description.trim().length === 0) {
    return { ok: false, error: '技能描述不能为空' }
  }
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    return { ok: false, error: `技能描述超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 字符上限` }
  }
  return { ok: true, value: { name, description } }
}

function discoverSkillsInDir(dir: string, source: SkillSource): DiscoveryResult {
  const entries: DiscoveredSkill[] = []
  const diagnostics: string[] = []
  const seenNames = new Set<string>()
  const seenRealPaths = new Set<string>()

  if (!existsSync(dir)) {
    return { entries, exists: false, diagnostics }
  }

  let rootIsDir = false
  try {
    rootIsDir = statSync(dir).isDirectory()
  } catch (err) {
    diagnostics.push(`无法读取技能目录（${dir}）：${errorMessageOf(err)}`)
    return { entries, exists: false, diagnostics }
  }
  if (!rootIsDir) {
    diagnostics.push(`技能路径不是目录（${dir}）`)
    return { entries, exists: false, diagnostics }
  }

  const visitedDirs = new Set<string>()

  const registerFile = (filePath: string): void => {
    let resolvedFile = filePath
    try {
      resolvedFile = realpathSync(filePath)
    } catch (err) {
      diagnostics.push(`无法解析技能文件路径（${filePath}）：${errorMessageOf(err)}`)
      return
    }
    if (seenRealPaths.has(resolvedFile)) return

    let raw: string
    let mtimeMs: number
    try {
      raw = readFileSync(filePath, 'utf8')
      mtimeMs = statSync(filePath).mtimeMs
    } catch (err) {
      diagnostics.push(`无法读取技能文件（${filePath}）：${errorMessageOf(err)}`)
      return
    }
    const validated = validateSkillFrontmatter(raw)
    if (!validated.ok) {
      diagnostics.push(`${validated.error}（${filePath}）`)
      return
    }
    const { name, description } = validated.value
    if (WORKER_BUILTIN_SKILLS.has(name)) return
    if (seenNames.has(name)) {
      diagnostics.push(`技能名称重复：${name}（${filePath}）`)
      return
    }
    seenNames.add(name)
    seenRealPaths.add(resolvedFile)
    entries.push({
      id: skillId(source, name),
      name,
      description,
      source,
      filePath: resolve(filePath),
      baseDir: resolve(dirname(filePath)),
      mtimeMs,
    })
  }

  const walk = (currentDir: string, includeRootFiles: boolean): void => {
    let realCurrent = currentDir
    try {
      realCurrent = realpathSync(currentDir)
    } catch (err) {
      diagnostics.push(`无法解析目录路径（${currentDir}）：${errorMessageOf(err)}`)
      return
    }
    if (visitedDirs.has(realCurrent)) return
    visitedDirs.add(realCurrent)

    let dirEntries: Dirent[]
    try {
      dirEntries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      diagnostics.push(`无法读取目录（${currentDir}）：${errorMessageOf(err)}`)
      return
    }

    const skillMdEntry = dirEntries.find((entry) => entry.name === 'SKILL.md')
    if (skillMdEntry) {
      const fullPath = join(currentDir, skillMdEntry.name)
      let isFile = skillMdEntry.isFile()
      if (skillMdEntry.isSymbolicLink()) {
        try {
          isFile = statSync(fullPath).isFile()
        } catch (err) {
          diagnostics.push(`技能符号链接无效（${fullPath}）：${errorMessageOf(err)}`)
          return
        }
      }
      if (isFile) {
        registerFile(fullPath)
        return
      }
    }

    for (const entry of dirEntries) {
      if (isSkippedDirEntry(entry.name)) continue
      const fullPath = join(currentDir, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        try {
          const stats = statSync(fullPath)
          isDirectory = stats.isDirectory()
          isFile = stats.isFile()
        } catch (err) {
          diagnostics.push(`技能符号链接无效（${fullPath}）：${errorMessageOf(err)}`)
          continue
        }
      }
      if (isDirectory) {
        walk(fullPath, false)
        continue
      }
      if (isFile && includeRootFiles && entry.name.endsWith('.md')) {
        registerFile(fullPath)
      }
    }
  }

  walk(dir, true)
  return { entries, exists: true, diagnostics }
}

function discoverAll(
  agentDir: string,
  globalDir?: string
): {
  globalDir: string
  globalDirExists: boolean
  importedDir: string
  entries: DiscoveredSkill[]
  diagnostics: string[]
} {
  const resolvedGlobalDir = globalDir ?? resolveGlobalSkillsDir()
  const importedDir = resolveImportedSkillsDir(agentDir)
  const globalResult = discoverSkillsInDir(resolvedGlobalDir, 'global')
  const importedResult = discoverSkillsInDir(importedDir, 'imported')
  // 同名唯一且后来者覆盖前者：先写全局，再合并本地（同时间戳本地优先）
  const merged = new Map<string, DiscoveredSkill>()
  for (const entry of globalResult.entries) {
    merged.set(entry.name, entry)
  }
  for (const entry of importedResult.entries) {
    const existing = merged.get(entry.name)
    if (!existing || entry.mtimeMs >= existing.mtimeMs) {
      merged.set(entry.name, entry)
    }
  }
  const entries = Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name))
  return {
    globalDir: resolvedGlobalDir,
    globalDirExists: globalResult.exists,
    importedDir,
    entries,
    diagnostics: [...importedResult.diagnostics, ...globalResult.diagnostics],
  }
}

function toCardViews(entries: DiscoveredSkill[], map: Record<string, boolean>): SkillCardView[] {
  return entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    source: entry.source,
    enabled: isEnabledByMap(map, entry.source, entry.name),
    filePath: entry.filePath,
    baseDir: entry.baseDir,
  }))
}

function collectCompanionFiles(baseDir: string): string[] {
  const files: string[] = []
  const visitedDirs = new Set<string>()

  const walk = (currentDir: string): void => {
    if (files.length >= MAX_COMPANION_FILES) return
    let realCurrent = currentDir
    try {
      realCurrent = realpathSync(currentDir)
    } catch {
      return
    }
    if (visitedDirs.has(realCurrent)) return
    visitedDirs.add(realCurrent)

    let dirEntries: Dirent[]
    try {
      dirEntries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of dirEntries) {
      if (files.length >= MAX_COMPANION_FILES) return
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const fullPath = join(currentDir, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        try {
          const stats = statSync(fullPath)
          if (!isInsideRoot(baseDir, realpathSync(fullPath), true)) continue
          isDirectory = stats.isDirectory()
          isFile = stats.isFile()
        } catch {
          continue
        }
      }
      if (isDirectory) {
        walk(fullPath)
        continue
      }
      if (!isFile) continue
      const rel = toPosix(relative(baseDir, fullPath))
      if (rel === 'SKILL.md') continue
      files.push(rel)
    }
  }

  walk(baseDir)
  return files
}

function planFolderCopy(sourcePath: string): { skillMdPath: string; files: PlannedCopyFile[] } {
  const sourceRootReal = realpathSync(sourcePath)
  const skillMdPath = join(sourcePath, 'SKILL.md')
  let skillMdLstat
  try {
    skillMdLstat = lstatSync(skillMdPath)
  } catch {
    throw new Error('所选目录缺少 SKILL.md 文件')
  }
  if (skillMdLstat.isSymbolicLink()) {
    let realSkillMd: string
    try {
      realSkillMd = realpathSync(skillMdPath)
    } catch {
      throw new Error('SKILL.md 是无效的符号链接')
    }
    if (!isInsideRoot(sourceRootReal, realSkillMd, true)) {
      throw new Error('SKILL.md 符号链接越出源目录')
    }
  }
  let skillMdStat
  try {
    skillMdStat = statSync(skillMdPath)
  } catch {
    throw new Error('无法读取 SKILL.md 文件')
  }
  if (!skillMdStat.isFile()) {
    throw new Error('SKILL.md 不是有效文件')
  }

  const files: PlannedCopyFile[] = []
  const visitedDirs = new Set<string>()
  let totalBytes = 0

  const walk = (currentDir: string): void => {
    const realCurrent = realpathSync(currentDir)
    if (visitedDirs.has(realCurrent)) return
    visitedDirs.add(realCurrent)

    const dirEntries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of dirEntries) {
      if (isSkippedImportEntry(entry.name)) continue
      const fullPath = join(currentDir, entry.name)
      const relPath = relative(sourcePath, fullPath)
      const segments = relPath.split(sep)
      if (segments.some((seg) => seg === '..')) {
        throw new Error(`检测到非法路径段：${toPosix(relPath)}`)
      }

      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      let fileSize = 0
      if (entry.isSymbolicLink()) {
        let targetReal: string
        try {
          targetReal = realpathSync(fullPath)
        } catch {
          throw new Error(`检测到无效的符号链接：${toPosix(relPath)}`)
        }
        if (!isInsideRoot(sourceRootReal, targetReal, true)) {
          throw new Error(`检测到越出源目录的符号链接：${toPosix(relPath)}`)
        }
        const stats = statSync(fullPath)
        isDirectory = stats.isDirectory()
        isFile = stats.isFile()
        fileSize = stats.size
      } else if (isFile) {
        fileSize = statSync(fullPath).size
      }

      if (isDirectory) {
        walk(fullPath)
        continue
      }
      if (!isFile) continue
      if (files.length >= MAX_IMPORT_FILES) {
        throw new Error(`导入文件数量超过上限（最多 ${MAX_IMPORT_FILES} 个）`)
      }
      totalBytes += fileSize
      if (totalBytes > MAX_IMPORT_BYTES) {
        throw new Error('导入技能总大小超过 10 MB 上限')
      }
      files.push({ srcPath: fullPath, relPath })
    }
  }

  walk(sourcePath)
  return { skillMdPath, files }
}

function collectEnabledUserSkillPaths(map: Record<string, boolean>, agentDir: string, globalDir?: string): string[] {
  const discovered = discoverAll(agentDir, globalDir)
  return discovered.entries
    .filter((entry) => !WORKER_BUILTIN_SKILLS.has(entry.name) && isEnabledByMap(map, entry.source, entry.name))
    .map((entry) => entry.filePath)
}

export function listSkills(db: AppDb, agentDir: string, globalDir?: string): SkillsListResponse {
  const discovered = discoverAll(agentDir, globalDir)
  const map = getSkillsEnabledMap(db)
  return {
    skills: toCardViews(discovered.entries, map),
    globalDir: discovered.globalDir,
    globalDirExists: discovered.globalDirExists,
    importedDir: discovered.importedDir,
    diagnostics: discovered.diagnostics,
  }
}

export function toggleSkill(
  db: AppDb,
  agentDir: string,
  id: string,
  enabled: boolean,
  globalDir?: string
): SkillCardView[] {
  const discovered = discoverAll(agentDir, globalDir)
  const target = discovered.entries.find((entry) => entry.id === id)
  if (!target) {
    throw new Error(`未找到技能：${id}`)
  }
  const map = getSkillsEnabledMap(db)
  map[id] = enabled
  const oppId = skillId(oppositeSource(target.source), target.name)
  if (enabled || Object.hasOwn(map, oppId)) {
    map[oppId] = false
  }
  setSkillsEnabledMap(db, map)
  return toCardViews(discovered.entries, map)
}

export function readSkillDetail(_db: AppDb, agentDir: string, id: string, globalDir?: string): SkillDetailView {
  const discovered = discoverAll(agentDir, globalDir)
  const target = discovered.entries.find((entry) => entry.id === id)
  if (!target) {
    throw new Error(`未找到技能：${id}`)
  }
  const raw = readFileSync(target.filePath, 'utf8')
  const stripped = stripFrontmatter(raw).trim()
  const companionFiles = basename(target.filePath) === 'SKILL.md' ? collectCompanionFiles(target.baseDir) : []
  return {
    id: target.id,
    name: target.name,
    source: target.source,
    filePath: target.filePath,
    content: stripped.length > 0 ? stripped : raw,
    companionFiles,
  }
}

export function importSkill(
  db: AppDb,
  agentDir: string,
  request: { sourcePath: string; overwrite?: boolean },
  globalDir?: string
): SkillsImportResponse {
  const sourcePath = request.sourcePath.trim()
  if (!sourcePath) throw new Error('导入路径不能为空')

  let sourceLstat
  try {
    sourceLstat = lstatSync(sourcePath)
  } catch {
    throw new Error('导入路径不存在')
  }
  if (sourceLstat.isSymbolicLink()) {
    throw new Error('不支持直接导入符号链接路径')
  }

  let name: string
  let copyPlan: PlannedCopyFile[]
  let singleFilePath: string | undefined

  if (sourceLstat.isFile()) {
    if (!sourcePath.toLowerCase().endsWith('.md')) {
      throw new Error('仅支持导入 .md 文件或包含 SKILL.md 的文件夹')
    }
    if (sourceLstat.size > MAX_IMPORT_BYTES) {
      throw new Error('导入技能总大小超过 10 MB 上限')
    }
    const raw = readFileSync(sourcePath, 'utf8')
    const validated = validateSkillFrontmatter(raw)
    if (!validated.ok) throw new Error(validated.error)
    name = validated.value.name
    singleFilePath = sourcePath
    copyPlan = []
  } else if (sourceLstat.isDirectory()) {
    const plan = planFolderCopy(sourcePath)
    const raw = readFileSync(plan.skillMdPath, 'utf8')
    const validated = validateSkillFrontmatter(raw)
    if (!validated.ok) throw new Error(validated.error)
    name = validated.value.name
    copyPlan = plan.files
  } else {
    throw new Error('导入路径既不是文件也不是文件夹')
  }

  if (WORKER_BUILTIN_SKILLS.has(name)) {
    throw new Error(`技能名称 ${name} 为内置保留名，无法导入`)
  }

  const importedDir = resolveImportedSkillsDir(agentDir)
  const targetDir = join(importedDir, name)
  if (existsSync(targetDir) && !request.overwrite) {
    return { status: 'conflict', name }
  }

  mkdirSync(importedDir, { recursive: true })
  const stagingDir = join(importedDir, `.import-${randomUUID()}`)
  try {
    mkdirSync(stagingDir, { recursive: true })
    if (singleFilePath) {
      copyFileSync(singleFilePath, join(stagingDir, 'SKILL.md'))
    } else {
      for (const item of copyPlan) {
        const destPath = join(stagingDir, item.relPath)
        mkdirSync(dirname(destPath), { recursive: true })
        copyFileSync(item.srcPath, destPath)
      }
    }

    if (existsSync(targetDir)) {
      const backupDir = join(importedDir, `.backup-${randomUUID()}`)
      renameSync(targetDir, backupDir)
      try {
        renameSync(stagingDir, targetDir)
      } catch (err) {
        try {
          renameSync(backupDir, targetDir)
        } catch {
          // 保留备份目录由人工处理
        }
        throw err
      }
      rmSync(backupDir, { recursive: true, force: true })
    } else {
      renameSync(stagingDir, targetDir)
    }
    const now = new Date()
    utimesSync(join(targetDir, 'SKILL.md'), now, now)
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true })
    throw err
  }

  const map = getSkillsEnabledMap(db)
  map[skillId('imported', name)] = true
  map[skillId('global', name)] = false
  setSkillsEnabledMap(db, map)

  return {
    status: 'imported',
    name,
    skills: listSkills(db, agentDir, globalDir).skills,
  }
}

export function deleteImportedSkill(db: AppDb, agentDir: string, id: string, globalDir?: string): SkillCardView[] {
  if (id.startsWith('global:')) {
    throw new Error('全局技能为只读，无法删除')
  }
  if (!id.startsWith('imported:')) {
    throw new Error(`无效的技能 ID：${id}`)
  }
  const name = id.slice('imported:'.length)
  if (WORKER_BUILTIN_SKILLS.has(name)) {
    throw new Error('内置技能无法删除')
  }

  const discovered = discoverAll(agentDir, globalDir)
  const target = discovered.entries.find((entry) => entry.id === id && entry.source === 'imported')
  if (!target) {
    throw new Error(`未找到本地技能：${id}`)
  }
  const importedDir = resolve(discovered.importedDir)
  if (!isInsideRoot(importedDir, target.baseDir, false)) {
    throw new Error('技能路径越界，已拒绝删除')
  }

  rmSync(target.baseDir, { recursive: true, force: true })
  const map = getSkillsEnabledMap(db)
  delete map[id]
  setSkillsEnabledMap(db, map)
  return listSkills(db, agentDir, globalDir).skills
}

const MAX_EXPLICIT_SKILLS = 10

function nameFromSkillId(id: string): string | undefined {
  if (id.startsWith('global:')) return id.slice('global:'.length)
  if (id.startsWith('imported:')) return id.slice('imported:'.length)
  return undefined
}

export function expandExplicitSkills(
  agentDir: string,
  skillIds: readonly string[],
  text: string,
  globalDir?: string
): string {
  const uniqueIds: string[] = []
  const seenIds = new Set<string>()
  for (const rawId of skillIds) {
    const id = rawId.trim()
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)
    uniqueIds.push(id)
    if (uniqueIds.length >= MAX_EXPLICIT_SKILLS) break
  }
  if (uniqueIds.length === 0) return text

  const discovered = discoverAll(agentDir, globalDir)
  const byId = new Map(discovered.entries.map((entry) => [entry.id, entry]))
  const byName = new Map(discovered.entries.map((entry) => [entry.name, entry]))
  const expandedNames = new Set<string>()
  const blocks: string[] = []

  for (const id of uniqueIds) {
    const fallbackName = nameFromSkillId(id)
    const entry = byId.get(id) ?? (fallbackName ? byName.get(fallbackName) : undefined)
    if (!entry) {
      throw new Error('技能不存在或已被移除')
    }
    if (expandedNames.has(entry.name)) continue
    expandedNames.add(entry.name)

    let raw: string
    try {
      raw = readFileSync(entry.filePath, 'utf8')
    } catch {
      throw new Error('技能不存在或已被移除')
    }
    const body = stripFrontmatter(raw).trim()
    blocks.push(
      `<skill name="${entry.name}" location="${entry.filePath}">\nReferences are relative to ${entry.baseDir}.\n\n${body}\n</skill>`
    )
  }

  if (blocks.length === 0) return text
  return text ? `${blocks.join('\n\n')}\n\n${text}` : blocks.join('\n\n')
}

export function loadEnabledUserSkills(db: AppDb, agentDir: string, globalDir?: string): LoadSkillsResult {
  const skillPaths = collectEnabledUserSkillPaths(getSkillsEnabledMap(db), agentDir, globalDir)
  if (skillPaths.length === 0) return { skills: [], diagnostics: [] }
  return loadSkills({
    cwd: agentDir,
    agentDir,
    skillPaths,
    includeDefaults: false,
  })
}

export function loadWorkerEffectiveSkills(
  db: AppDb,
  taskDir: string,
  agentDir: string,
  globalDir?: string
): LoadSkillsResult {
  return loadWorkerEffectiveSkillsWithMap(getSkillsEnabledMap(db), taskDir, agentDir, globalDir)
}

/** 纯 map 版本的技能扫描与加载：不读 SQLite，供隔离 Worker 子进程在本地执行扫描 */
export function loadWorkerEffectiveSkillsWithMap(
  map: Record<string, boolean>,
  taskDir: string,
  agentDir: string,
  globalDir?: string
): LoadSkillsResult {
  ensureWorkerSkills(agentDir)
  const importedDir = resolveImportedSkillsDir(agentDir)
  const builtinPaths = Array.from(WORKER_BUILTIN_SKILLS)
    .map((name) => join(importedDir, name, 'SKILL.md'))
    .filter((filePath) => existsSync(filePath))
  const userPaths = collectEnabledUserSkillPaths(map, agentDir, globalDir)
  const skillPaths = [...builtinPaths, ...userPaths]
  if (skillPaths.length === 0) return { skills: [], diagnostics: [] }
  return loadSkills({
    cwd: taskDir,
    agentDir,
    skillPaths,
    includeDefaults: false,
  })
}
