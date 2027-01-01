import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { SessionManager, type LoadSkillsResult } from '@earendil-works/pi-coding-agent'
import type { AppDb } from '../db/client.ts'
import type {
  ChatSubagentStepEvent,
  ApprovalSource,
  ChatNoticeEvent,
  ChatTaskActivityEvent,
  ChatTaskEvent,
  SandboxMode,
} from '../../shared/protocol.ts'
import { extractFirstUserPrompt } from '../chat/checkpoint.ts'
import { errorMessageOf, TASK_REPORT_PREFIX, type AgentMode } from '../chat/pi-shared.ts'
import type { ApprovalRequester } from '../sandbox/approval-broker.ts'
import { ensureTasksTable, getTask, insertTask, listTasks, updateTask, type TaskRow } from './store.ts'
import { runWorker } from './worker.ts'

export const DEFAULT_IM_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

// Router 需要暴露的最小面（避免与 chat 模块产生类型耦合）
export interface RouterLike {
  send: (text: string) => Promise<string>
}

export interface InterruptResult {
  ok: boolean
  message: string
}

export interface DispatchTaskRequest {
  title: string
  prompt: string
  sessionId?: string
  source?: ApprovalSource
}

export interface TaskDispatcherOptions {
  db: AppDb
  workspaceRoot: string
  agentDir?: string
  workerMode: AgentMode
  /** real 模式下 settings 键 worker.model 的值（"provider/model"），缺省第一个可用 */
  workerModel?: string
  /** 动态读取最新 worker.model（设置页修改后台任务模型后无需重启即对下次任务生效） */
  getWorkerModel?: () => string | undefined
  workerStreamDelayMs?: number
  /** Worker 模型回合预算，缺省 runWorker 的 12 */
  workerMaxTurns?: number
  getDesktopSessionId?: () => string | undefined
  onTaskEvent: (event: ChatTaskEvent) => void
  onNotice: (event: ChatNoticeEvent) => void
  /** 任务执行活动预览（seq 由本层逐任务赋值，单调递增不密集）；缺省不订阅 */
  onSubagentStep?: (event: ChatSubagentStepEvent) => void
  onActivity?: (event: ChatTaskActivityEvent) => void
  /** 可选技能加载器：透传给 runWorker */
  resolveSkills?: (taskDir: string) => LoadSkillsResult
  /** 实时读取当前沙箱权限模式 */
  getSandboxMode?: () => SandboxMode
  /** 审查模式高危操作审批桥 */
  requestApproval?: ApprovalRequester
  /** IM 来源高危审批超时毫秒数（缺省 5 分钟） */
  getImApprovalTimeoutMs?: () => number
  /** 按来源 sessionId 定位目标 Router；提供时按任务归属精准回注，避免跨会话串台 */
  resolveRouter?: (sessionId: string) => Promise<RouterLike | null> | RouterLike | null
}

export interface TaskDispatcher {
  /** 同步落账（queued）并异步启动 Worker，立即返回 taskId 给 dispatch_task 工具 */
  handleDispatch: (input: DispatchTaskRequest) => { taskId: string }
  /** 叫停任务：taskId 缺省时取最近一个进行中的任务；等 Worker 完全停下后返回 */
  interrupt: (taskId?: string) => Promise<InterruptResult>
  /** 叫停归属某会话的所有运行中任务（供 IM /stop 精准中止，不误杀其他会话任务） */
  interruptSessionTasks: (sessionId: string) => Promise<number>
  /** 从断点续跑已中止或重启中断的任务：taskId 缺省时取最近一个可续跑任务 */
  resume: (taskId?: string, overrides?: { source?: ApprovalSource }) => Promise<InterruptResult>
  /** 判断某任务行在磁盘上是否存在可恢复的 Worker 会话文件 */
  canResumeTask: (row: Pick<TaskRow, 'id' | 'status' | 'sessionFile'>) => boolean
  /** Router 创建完成后挂接（兼容旧调用与无 sessionId 历史任务）；传 null 解除挂接 */
  attachRouter: (router: RouterLike | null) => void
}

/** 校验并定位 Worker 会话 .jsonl 文件（严格限制在 agentDir/workers/<taskId>/ 顶层） */
export function resolveWorkerSessionFile(
  agentDir: string | undefined,
  taskId: string,
  recordedFile?: string | null
): string | undefined {
  if (!agentDir) return undefined
  const sessionDir = resolve(join(agentDir, 'workers', taskId))
  const normDir = process.platform === 'win32' ? sessionDir.toLowerCase() : sessionDir
  if (recordedFile) {
    const candidate = resolve(sessionDir, basename(recordedFile))
    const parentNorm = process.platform === 'win32' ? dirname(candidate).toLowerCase() : dirname(candidate)
    if (parentNorm === normDir && candidate.endsWith('.jsonl') && existsSync(candidate)) {
      return candidate
    }
  }
  if (!existsSync(sessionDir)) return undefined
  let latest: { path: string; mtimeMs: number } | undefined
  for (const name of readdirSync(sessionDir)) {
    if (!name.endsWith('.jsonl')) continue
    const full = join(sessionDir, name)
    try {
      const st = statSync(full)
      if (!st.isFile()) continue
      if (!latest || st.mtimeMs > latest.mtimeMs) latest = { path: full, mtimeMs: st.mtimeMs }
    } catch {
      // 忽略瞬时不可读文件
    }
  }
  return latest?.path
}

export function createTaskDispatcher(options: TaskDispatcherOptions): TaskDispatcher {
  ensureTasksTable(options.db)
  let router: RouterLike | null = null
  const finalized = new Set<string>()
  // 进行中的 Worker：叫停句柄（AbortController）+ 完成承诺（interrupt 要等 Worker 完全停下）+ 来源会话
  const workers = new Map<string, { controller: AbortController; done: Promise<void>; sessionId?: string }>()

  function canResumeTask(row: Pick<TaskRow, 'id' | 'status' | 'sessionFile'>): boolean {
    if (row.status !== 'aborted' && row.status !== 'interrupted') return false
    return Boolean(resolveWorkerSessionFile(options.agentDir, row.id, row.sessionFile))
  }

  function injectTaskReport(
    target: RouterLike | null | undefined,
    title: string,
    status: 'done' | 'failed',
    report?: string
  ): void {
    if (!target) return
    const text = `${TASK_REPORT_PREFIX} 任务「${title}」${status === 'done' ? '已完成' : '已失败'}：${report}`
    void target.send(text).catch((err) => {
      options.onNotice({ kind: 'router-error', message: `任务结果注入失败：${errorMessageOf(err)}` })
    })
  }

  // Worker 运行期间桌面可能切换会话，每次推送都按当前会话判断。
  function visibleOnDesktop(sessionId?: string | null): boolean {
    return !sessionId || !options.getDesktopSessionId || sessionId === options.getDesktopSessionId()
  }

  function finalize(taskId: string, title: string, status: 'done' | 'failed' | 'aborted', report?: string): void {
    if (finalized.has(taskId)) return
    finalized.add(taskId)
    const row = getTask(options.db, taskId)
    const sessionFile = resolveWorkerSessionFile(options.agentDir, taskId, row?.sessionFile)
    updateTask(options.db, taskId, {
      status,
      ...(report !== undefined ? { report } : {}),
      ...(sessionFile ? { sessionFile: basename(sessionFile) } : {}),
      finishedAt: new Date().toISOString(),
    })
    const resumable = status === 'aborted' && Boolean(sessionFile)
    if (visibleOnDesktop(row?.sessionId))
      options.onTaskEvent({
        taskId,
        title,
        status,
        ...(report !== undefined ? { report } : {}),
        ...(resumable ? { resumable: true } : {}),
      })
    // aborted 不注回 Router（Worker 不再有任何产出或汇报）；done/failed 按来源 sessionId 精准回注，
    // 防止桌面切会话或多 IM 会话并行时任务结果串台到无关会话。
    if (status === 'done' || status === 'failed') {
      const originSessionId = row?.sessionId ?? undefined
      if (originSessionId && options.resolveRouter) {
        void Promise.resolve(options.resolveRouter(originSessionId))
          .then((target) => injectTaskReport(target, title, status, report))
          .catch((err) => {
            options.onNotice({ kind: 'router-error', message: `定位任务来源会话失败：${errorMessageOf(err)}` })
          })
      } else {
        injectTaskReport(router, title, status, report)
      }
    }
  }

  function launchWorker(params: {
    taskId: string
    title: string
    prompt: string
    sessionId?: string
    source?: ApprovalSource
    resumeSessionFile?: string
    initialTurns?: number
  }): void {
    const { taskId, title, prompt, sessionId, source, resumeSessionFile, initialTurns } = params
    const controller = new AbortController()
    const onActivity = options.onActivity
    const onSubagentStep = options.onSubagentStep
    let subagentSeq = 0
    let activitySeq = 0
    const sessionDir = options.agentDir ? join(options.agentDir, 'workers', taskId) : undefined
    const taskRequestApproval: ApprovalRequester | undefined = options.requestApproval
      ? (input) => {
          const effectiveSource = input.source ?? source ?? 'desktop'
          if (effectiveSource === 'automation') {
            return Promise.resolve('deny')
          }
          const timeoutMs =
            input.timeoutMs ??
            (effectiveSource !== 'desktop'
              ? (options.getImApprovalTimeoutMs?.() ?? DEFAULT_IM_APPROVAL_TIMEOUT_MS)
              : undefined)
          return options.requestApproval!({
            ...input,
            ...(sessionId ? { sessionId } : {}),
            source: effectiveSource,
            ...(timeoutMs && timeoutMs > 0 ? { timeoutMs } : {}),
          })
        }
      : undefined

    const done = (async () => {
      try {
        const outcome = await runWorker({
          taskId,
          taskTitle: title,
          prompt,
          mode: options.workerMode,
          agentDir: options.agentDir,
          workspaceRoot: options.workspaceRoot,
          getSandboxMode: options.getSandboxMode,
          requestApproval: taskRequestApproval,
          sessionDir,
          resumeSessionFile,
          initialTurns,
          realModelId: options.getWorkerModel?.() ?? options.workerModel,
          streamDelayMs: options.workerStreamDelayMs,
          maxTurns: options.workerMaxTurns,
          resolveSkills: options.resolveSkills,
          signal: controller.signal,
          onNotice: options.onNotice,
          onTurnProgress: ({ turnsUsed, sessionFile }) => {
            updateTask(options.db, taskId, {
              turnsUsed,
              ...(sessionFile ? { sessionFile: basename(sessionFile) } : {}),
            })
          },
          onActivity: onActivity
            ? (activity) => {
                activitySeq += 1
                if (visibleOnDesktop(sessionId))
                  onActivity({ taskId, seq: activitySeq, kind: activity.kind, label: activity.label })
              }
            : undefined,
          onStep: onSubagentStep
            ? (step) => {
                subagentSeq += 1
                if (visibleOnDesktop(sessionId)) onSubagentStep({ taskId, seq: subagentSeq, ...step })
              }
            : undefined,
          onStart: () => {
            if (finalized.has(taskId)) return
            updateTask(options.db, taskId, { status: 'running', finishedAt: null })
            if (visibleOnDesktop(sessionId)) options.onTaskEvent({ taskId, title, status: 'running' })
          },
        })
        finalize(taskId, title, outcome.status, outcome.status === 'aborted' ? undefined : outcome.report)
      } catch (err) {
        finalize(taskId, title, 'failed', `任务执行异常：${errorMessageOf(err)}`)
      } finally {
        workers.delete(taskId)
      }
    })()
    workers.set(taskId, { controller, done, sessionId })
  }

  function handleDispatch(input: DispatchTaskRequest): { taskId: string } {
    const taskId = randomUUID()
    insertTask(options.db, {
      id: taskId,
      title: input.title,
      status: 'queued',
      createdAt: new Date().toISOString(),
      prompt: input.prompt,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    launchWorker({
      taskId,
      title: input.title,
      prompt: input.prompt,
      sessionId: input.sessionId,
      source: input.source,
    })
    return { taskId }
  }

  async function interrupt(taskId?: string): Promise<InterruptResult> {
    let row = taskId !== undefined ? getTask(options.db, taskId) : undefined
    if (!row && taskId === undefined) {
      const active = listTasks(options.db).filter((t) => t.status === 'queued' || t.status === 'running')
      row = active.at(-1)
    }
    if (!row) {
      return {
        ok: false,
        message: taskId !== undefined ? `任务不存在：${taskId}` : '当前没有进行中的任务',
      }
    }
    if (row.status !== 'queued' && row.status !== 'running') {
      return { ok: false, message: `任务「${row.title}」已结束（${row.status}），无法中止` }
    }
    const entry = workers.get(row.id)
    if (entry) {
      entry.controller.abort()
      await entry.done
    } else {
      finalize(row.id, row.title, 'aborted')
    }
    return { ok: true, message: `任务「${row.title}」已中止` }
  }

  async function interruptSessionTasks(sessionId: string): Promise<number> {
    const matching = [...workers.entries()].filter(([, entry]) => entry.sessionId === sessionId)
    for (const [, entry] of matching) {
      entry.controller.abort()
    }
    await Promise.all(matching.map(([, entry]) => entry.done))
    return matching.length
  }

  async function resume(taskId?: string, overrides?: { source?: ApprovalSource }): Promise<InterruptResult> {
    let row = taskId !== undefined ? getTask(options.db, taskId) : undefined
    if (!row && taskId === undefined) {
      const resumable = listTasks(options.db).filter((t) => canResumeTask(t))
      row = resumable.at(-1)
    }
    if (!row) {
      return {
        ok: false,
        message: taskId !== undefined ? `任务不存在：${taskId}` : '当前没有可续跑的暂停或中断任务',
      }
    }
    if (workers.has(row.id) || row.status === 'running' || row.status === 'queued') {
      return { ok: false, message: `任务「${row.title}」正在运行中，无需续跑` }
    }
    if (row.status !== 'aborted' && row.status !== 'interrupted') {
      return { ok: false, message: `任务「${row.title}」状态为 ${row.status}，无法从断点续跑` }
    }
    const sessionFile = resolveWorkerSessionFile(options.agentDir, row.id, row.sessionFile)
    if (!sessionFile) {
      return { ok: false, message: `任务「${row.title}」缺少已落盘的会话存档，无法续跑` }
    }
    let prompt = row.prompt?.trim()
    if (!prompt) {
      try {
        const sm = SessionManager.open(sessionFile)
        prompt = extractFirstUserPrompt(sm) ?? row.title
      } catch {
        prompt = row.title
      }
    }
    finalized.delete(row.id)
    updateTask(options.db, row.id, {
      status: 'running',
      finishedAt: null,
      report: null,
      sessionFile: basename(sessionFile),
    })
    launchWorker({
      taskId: row.id,
      title: row.title,
      prompt,
      sessionId: row.sessionId ?? undefined,
      source: overrides?.source,
      resumeSessionFile: sessionFile,
      initialTurns: row.turnsUsed,
    })
    return { ok: true, message: `任务「${row.title}」已从断点继续执行（id: ${row.id}）` }
  }

  return {
    handleDispatch,
    interrupt,
    interruptSessionTasks,
    resume,
    canResumeTask,
    attachRouter: (target) => {
      router = target
    },
  }
}
