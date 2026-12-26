import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { SessionManager, type LoadSkillsResult } from '@earendil-works/pi-coding-agent'
import type { AppDb } from '../db/client.ts'
import type {
  ChatSubagentStepEvent,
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

// Router 需要暴露的最小面（避免与 chat 模块产生类型耦合）
export interface RouterLike {
  send: (text: string) => Promise<string>
}

export interface InterruptResult {
  ok: boolean
  message: string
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
}

export interface TaskDispatcher {
  /** 同步落账（queued）并异步启动 Worker，立即返回 taskId 给 dispatch_task 工具 */
  handleDispatch: (input: { title: string; prompt: string }) => { taskId: string }
  /** 叫停任务：taskId 缺省时取最近一个进行中的任务；等 Worker 完全停下后返回 */
  interrupt: (taskId?: string) => Promise<InterruptResult>
  /** 从断点续跑已中止或重启中断的任务：taskId 缺省时取最近一个可续跑任务 */
  resume: (taskId?: string) => Promise<InterruptResult>
  /** 判断某任务行在磁盘上是否存在可恢复的 Worker 会话文件 */
  canResumeTask: (row: Pick<TaskRow, 'id' | 'status' | 'sessionFile'>) => boolean
  /** Router 创建完成后挂接（任务结果要注回 Router 会话）；传 null 解除挂接 */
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
  // 进行中的 Worker：叫停句柄（AbortController）+ 完成承诺（interrupt 要等 Worker 完全停下）
  const workers = new Map<string, { controller: AbortController; done: Promise<void> }>()

  function canResumeTask(row: Pick<TaskRow, 'id' | 'status' | 'sessionFile'>): boolean {
    if (row.status !== 'aborted' && row.status !== 'interrupted') return false
    return Boolean(resolveWorkerSessionFile(options.agentDir, row.id, row.sessionFile))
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
    options.onTaskEvent({
      taskId,
      title,
      status,
      ...(report !== undefined ? { report } : {}),
      ...(resumable ? { resumable: true } : {}),
    })
    // aborted 不注回 Router（Worker 不再有任何产出或汇报）；done/failed 汇报统一注入 Router 的攒批通道
    //（速查表第 4 节）：空闲直接 prompt，忙碌/压缩期间进入 RouterLoop 缓冲，agent_settled 后合并为一次注入
    //（T3 遗留的 followUp FIFO 顺序假设已删除——缓冲顺序即注入顺序）
    if (status === 'done' || status === 'failed') {
      const target = router
      if (target) {
        const text = `${TASK_REPORT_PREFIX} 任务「${title}」${status === 'done' ? '已完成' : '已失败'}：${report}`
        void target.send(text).catch((err) => {
          options.onNotice({ kind: 'router-error', message: `任务结果注入失败：${errorMessageOf(err)}` })
        })
      }
    }
  }

  function launchWorker(params: {
    taskId: string
    title: string
    prompt: string
    resumeSessionFile?: string
    initialTurns?: number
  }): void {
    const { taskId, title, prompt, resumeSessionFile, initialTurns } = params
    const controller = new AbortController()
    // seq 逐任务赋值：每任务单调递增（不密集），并行 Worker 各自独立计数
    const onActivity = options.onActivity
    const onSubagentStep = options.onSubagentStep
    let subagentSeq = 0
    let activitySeq = 0
    const sessionDir = options.agentDir ? join(options.agentDir, 'workers', taskId) : undefined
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
          requestApproval: options.requestApproval,
          // 会话落盘 agentDir/workers/<taskId>/（fake 模式也落盘：会话文件小，排查有价值）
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
                onActivity({ taskId, seq: activitySeq, kind: activity.kind, label: activity.label })
              }
            : undefined,
          onStep: onSubagentStep
            ? (step) => {
                subagentSeq += 1
                onSubagentStep({ taskId, seq: subagentSeq, ...step })
              }
            : undefined,
          onStart: () => {
            // 叫停可能先于 Worker 启动到达：已终态的任务不再翻回 running
            if (finalized.has(taskId)) return
            updateTask(options.db, taskId, { status: 'running', finishedAt: null })
            options.onTaskEvent({ taskId, title, status: 'running' })
          },
        })
        finalize(taskId, title, outcome.status, outcome.status === 'aborted' ? undefined : outcome.report)
      } catch (err) {
        finalize(taskId, title, 'failed', `任务执行异常：${errorMessageOf(err)}`)
      } finally {
        workers.delete(taskId)
      }
    })()
    workers.set(taskId, { controller, done })
  }

  function handleDispatch(input: { title: string; prompt: string }): { taskId: string } {
    const taskId = randomUUID()
    insertTask(options.db, {
      id: taskId,
      title: input.title,
      status: 'queued',
      createdAt: new Date().toISOString(),
      prompt: input.prompt,
    })
    launchWorker({ taskId, title: input.title, prompt: input.prompt })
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
      await entry.done // 等 Worker 完全停下（含落账），再向 Router 确认
    } else {
      // 无 Worker 可叫停（如上一进程遗留的任务，恢复属票 06）：直接落账
      finalize(row.id, row.title, 'aborted')
    }
    return { ok: true, message: `任务「${row.title}」已中止` }
  }

  async function resume(taskId?: string): Promise<InterruptResult> {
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
      resumeSessionFile: sessionFile,
      initialTurns: row.turnsUsed,
    })
    return { ok: true, message: `任务「${row.title}」已从断点继续执行（id: ${row.id}）` }
  }

  return {
    handleDispatch,
    interrupt,
    resume,
    canResumeTask,
    attachRouter: (target) => {
      router = target
    },
  }
}
