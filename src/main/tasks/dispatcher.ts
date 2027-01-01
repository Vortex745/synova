import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { SessionManager, type LoadSkillsResult } from '@earendil-works/pi-coding-agent'
import { createActor, waitFor, type ActorRefFrom } from 'xstate'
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
import { getSharedStateInspector } from '../state/inspector.ts'
import {
  ensureTasksTable,
  getTask,
  insertTask,
  listSessionTasks,
  listTasks,
  updateTask,
  type TaskRow,
} from './store.ts'
import { createTaskMachine, type TaskMachineInput, type TaskWorkerOutcome } from './task-machine.ts'
import { isRateLimitReport, type ConcurrencyController } from './concurrency.ts'
import { runWorker as defaultRunWorker, type RunWorkerOptions } from './worker.ts'

export const DEFAULT_IM_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000
export const DEFAULT_EXTRA_QUEUE_CAPACITY = 8
export const QUEUE_FULL_MESSAGE = '后台任务已满，请稍后重试或取消排队任务'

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
  dependsOn?: string[]
  exclusive?: boolean
}

export type TaskWorkerRunner = (options: RunWorkerOptions) => Promise<TaskWorkerOutcome>

export interface TaskDispatcherOptions {
  db: AppDb
  workspaceRoot: string
  agentDir?: string
  vaultDir?: string
  workerMode: AgentMode
  workerModel?: string
  getWorkerModel?: () => string | undefined
  workerStreamDelayMs?: number
  workerMaxTurns?: number
  /** 顶层 Worker 执行位上限（含初始化与清理），缺省 1；传入 concurrencyController 时由其动态接管 */
  maxConcurrent?: number
  /** 动态并发控制器（基于可用内存与 429 限流自动伸缩）；未传时退回固定 maxConcurrent */
  concurrencyController?: ConcurrencyController
  /** 执行位之外的额外排队受理上限，缺省 8 */
  extraQueueCapacity?: number
  /** 可注入的执行器；测试与同进程执行使用，缺省 runWorker */
  runWorker?: TaskWorkerRunner
  /** 取消运行项前撤销其待审批 */
  abortApprovals?: (taskId: string) => void
  onTaskEvent: (event: ChatTaskEvent) => void
  onNotice: (event: ChatNoticeEvent) => void
  /** 子代理步骤进度（seq 由本层逐任务赋值，单调递增不密集）；缺省不订阅 */
  getDesktopSessionId?: () => string | undefined
  onSubagentStep?: (event: ChatSubagentStepEvent) => void
  onActivity?: (event: ChatTaskActivityEvent) => void
  resolveSkills?: (taskDir: string) => LoadSkillsResult
  getSandboxMode?: () => SandboxMode
  requestApproval?: ApprovalRequester
  getImApprovalTimeoutMs?: () => number
  resolveRouter?: (sessionId: string) => Promise<RouterLike | null> | RouterLike | null
  /** 回报转述交给 SessionHub：由它决定空闲合并、IM 定向或丢弃（禁止向当前桌面兜底） */
  onTaskReport?: (info: { taskId: string; sessionId?: string; text: string }) => void
}

export interface TaskDispatcher {
  /** 落账 queued 并入队；立即返回编号与 queued，不等待模型或初始化 */
  handleDispatch: (input: DispatchTaskRequest) => { taskId: string; status: 'queued' }
  /** 取消排队项或叫停运行项；指定 sessionId 时严格限定在该会话内 */
  interrupt: (taskId?: string, sessionId?: string) => Promise<InterruptResult>
  /** 先移除该会话全部等待项，再停止运行项，返回处理的任务数 */
  interruptSessionTasks: (sessionId: string) => Promise<number>
  /** 从断点续跑：复用原 taskId 排到队尾，满队时保留原状态 */
  resume: (taskId?: string, overrides?: { source?: ApprovalSource; sessionId?: string }) => Promise<InterruptResult>
  canResumeTask: (row: Pick<TaskRow, 'id' | 'status' | 'sessionFile'>) => boolean
  attachRouter: (router: RouterLike | null) => void
  stopAccepting: () => void
  /** 停止接单与补位，撤销待审批并取消在途任务，等待全部执行结束后返回（幂等） */
  shutdown: () => Promise<void>
}

type TaskActorRef = ActorRefFrom<ReturnType<typeof createTaskMachine>>

interface QueueEntry {
  taskId: string
  source?: ApprovalSource
  dependsOn?: string[]
  exclusive?: boolean
  resume?: { sessionFile: string; turnsUsed: number }
}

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
  const inspector = getSharedStateInspector()
  const concurrencyController = options.concurrencyController
  const maxConcurrent = concurrencyController ? concurrencyController.maxCap : Math.max(1, options.maxConcurrent ?? 1)
  const maxUnfinished = maxConcurrent + Math.max(0, options.extraQueueCapacity ?? DEFAULT_EXTRA_QUEUE_CAPACITY)
  const workerRunner = options.runWorker ?? defaultRunWorker
  let router: RouterLike | null = null
  const actors = new Map<string, TaskActorRef>()
  const originSources = new Map<string, ApprovalSource>()
  const slots = new Set<string>()
  const activeExclusiveIds = new Set<string>()
  const waitQueue: QueueEntry[] = []
  let drainScheduled = false
  let accepting = true
  let shutdownPromise: Promise<void> | null = null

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

  function visibleOnDesktop(sessionId?: string | null): boolean {
    return !sessionId || !options.getDesktopSessionId || sessionId === options.getDesktopSessionId()
  }

  function persistFinalizeAndNotify(params: {
    taskId: string
    title: string
    status: 'done' | 'failed' | 'aborted' | 'interrupted'
    report?: string
    sessionId?: string
  }): void {
    const { taskId, title, status, report, sessionId } = params
    const row = getTask(options.db, taskId)
    const sessionFile = resolveWorkerSessionFile(options.agentDir, taskId, row?.sessionFile)
    updateTask(options.db, taskId, {
      status,
      ...(report !== undefined ? { report } : {}),
      ...(sessionFile ? { sessionFile: basename(sessionFile) } : {}),
      finishedAt: new Date().toISOString(),
    })
    const resumable = (status === 'aborted' || status === 'interrupted') && Boolean(sessionFile)
    const originSessionId = sessionId ?? row?.sessionId ?? undefined
    if (visibleOnDesktop(originSessionId)) {
      options.onTaskEvent({
        taskId,
        title,
        status,
        ...(report !== undefined ? { report } : {}),
        ...(resumable ? { resumable: true } : {}),
        ...(originSessionId ? { sessionId: originSessionId } : {}),
      })
    }
    const originSource = originSources.get(taskId)
    originSources.delete(taskId)
    activeExclusiveIds.delete(taskId)
    if (concurrencyController) {
      if (status === 'done') {
        concurrencyController.recordOutcome({ ok: true, rateLimited: false })
      } else if (status === 'failed' && isRateLimitReport(report)) {
        concurrencyController.recordOutcome({ ok: false, rateLimited: true })
      }
    }

    if (status === 'done' || status === 'failed') {
      if (originSource === 'automation') return
      if (options.onTaskReport) {
        options.onTaskReport({
          taskId,
          ...(originSessionId ? { sessionId: originSessionId } : {}),
          text: `${TASK_REPORT_PREFIX} 任务「${title}」${status === 'done' ? '已完成' : '已失败'}：${report}`,
        })
        return
      }
      if (originSessionId && options.resolveRouter) {
        void Promise.resolve(options.resolveRouter(originSessionId))
          .then((target) => {
            if (target) injectTaskReport(target, title, status, report)
          })
          .catch((err) => {
            options.onNotice({ kind: 'router-error', message: `定位任务来源会话失败：${errorMessageOf(err)}` })
          })
      } else if (!originSessionId) {
        injectTaskReport(router, title, status, report)
      }
    }
  }

  function scheduleDrain(): void {
    if (drainScheduled) return
    drainScheduled = true
    setImmediate(() => {
      drainScheduled = false
      drain()
    })
  }

  function releaseSlot(taskId: string): void {
    if (slots.delete(taskId)) scheduleDrain()
  }

  function spawnTaskActor(input: TaskMachineInput): TaskActorRef {
    const actorId = `task-${input.taskId}-${randomUUID().slice(0, 8)}`
    let currentWorkerDone: Promise<void> = Promise.resolve()
    let actorRef: TaskActorRef | null = null

    const releaseActor = (): void => {
      if (actorRef && actors.get(input.taskId) === actorRef) {
        actors.delete(input.taskId)
      }
      inspector.clearActor(actorId)
    }

    const machine = createTaskMachine({
      runWorker: ({ context, signal }) => {
        const onActivity = options.onActivity
        let activitySeq = 0
        let subagentSeq = 0
        const sessionDir = options.agentDir ? join(options.agentDir, 'workers', context.taskId) : undefined
        const taskRequestApproval: ApprovalRequester | undefined = options.requestApproval
          ? (req) => {
              const effectiveSource = req.source ?? context.source ?? 'desktop'
              if (effectiveSource === 'automation') {
                return Promise.resolve('deny')
              }
              const timeoutMs =
                req.timeoutMs ??
                (effectiveSource !== 'desktop'
                  ? (options.getImApprovalTimeoutMs?.() ?? DEFAULT_IM_APPROVAL_TIMEOUT_MS)
                  : undefined)
              return options.requestApproval!({
                ...req,
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                source: effectiveSource,
                ...(timeoutMs && timeoutMs > 0 ? { timeoutMs } : {}),
              })
            }
          : undefined

        let markDone!: () => void
        currentWorkerDone = new Promise<void>((resolveDone) => {
          markDone = resolveDone
        })

        const work = workerRunner({
          taskId: context.taskId,
          taskTitle: context.title,
          prompt: context.prompt,
          mode: options.workerMode,
          agentDir: options.agentDir,
          vaultDir: options.vaultDir,
          workspaceRoot: options.workspaceRoot,
          getSandboxMode: options.getSandboxMode,
          requestApproval: taskRequestApproval,
          sessionDir,
          resumeSessionFile: context.resumeSessionFile,
          initialTurns: context.resumeSessionFile ? context.turnsUsed : undefined,
          realModelId: options.getWorkerModel?.() ?? options.workerModel,
          streamDelayMs: options.workerStreamDelayMs,
          maxTurns: options.workerMaxTurns,
          resolveSkills: options.resolveSkills,
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...(context.source ? { source: context.source } : {}),
          signal,
          onNotice: options.onNotice,
          onTurnProgress: ({ turnsUsed, sessionFile }) => {
            if (actorRef?.getSnapshot().status === 'active') {
              actorRef.send({
                type: 'TURN_PROGRESS',
                turnsUsed,
                sessionFile: sessionFile ? basename(sessionFile) : undefined,
              })
            }
          },
          onActivity: onActivity
            ? (activity) => {
                activitySeq += 1
                if (visibleOnDesktop(context.sessionId))
                  onActivity({
                    taskId: context.taskId,
                    seq: activitySeq,
                    kind: activity.kind,
                    label: activity.label,
                    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                  })
              }
            : undefined,
          onStep: options.onSubagentStep
            ? (step) => {
                subagentSeq += 1
                if (visibleOnDesktop(context.sessionId))
                  options.onSubagentStep!({ taskId: context.taskId, seq: subagentSeq, ...step })
              }
            : undefined,
          onStart: () => {
            if (actorRef?.getSnapshot().status === 'active') {
              actorRef.send({ type: 'WORKER_STARTED' })
            }
          },
        })

        return work.finally(() => {
          markDone()
        })
      },
      awaitWorkerSettled: () => currentWorkerDone,
      onStarted: (context) => {
        updateTask(options.db, context.taskId, {
          status: 'running',
          finishedAt: null,
          report: null,
          ...(context.resumeSessionFile ? { sessionFile: basename(context.resumeSessionFile) } : {}),
        })
        if (visibleOnDesktop(context.sessionId))
          options.onTaskEvent({
            taskId: context.taskId,
            title: context.title,
            status: 'running',
            ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          })
      },
      onTurnProgress: ({ taskId, turnsUsed, sessionFile }) => {
        updateTask(options.db, taskId, {
          turnsUsed,
          ...(sessionFile ? { sessionFile } : {}),
        })
      },
      onFinalize: (params) => {
        persistFinalizeAndNotify(params)
        releaseActor()
        releaseSlot(params.taskId)
      },
    })

    actorRef = createActor(machine, { id: actorId, input, inspect: inspector.inspect })
    actors.set(input.taskId, actorRef)
    actorRef.subscribe({
      complete: () => {
        releaseActor()
        releaseSlot(input.taskId)
      },
    })
    actorRef.start()
    return actorRef
  }

  function resolvePromptForRow(row: TaskRow, sessionFile?: string): string {
    const fromRow = row.prompt?.trim()
    if (fromRow) return fromRow
    if (sessionFile) {
      try {
        const sm = SessionManager.open(sessionFile)
        const extracted = extractFirstUserPrompt(sm)
        if (extracted) return extracted
      } catch {}
    }
    return row.title
  }

  function canStartAnother(): boolean {
    return concurrencyController ? concurrencyController.canStartNext(slots.size) : slots.size < maxConcurrent
  }

  function sweepBlockedDependents(): void {
    let changed = true
    while (changed) {
      changed = false
      for (let i = waitQueue.length - 1; i >= 0; i -= 1) {
        const entry = waitQueue[i]!
        if (!entry.dependsOn || entry.dependsOn.length === 0) continue
        let blockerReason: string | undefined
        for (const depId of entry.dependsOn) {
          const dep = getTask(options.db, depId)
          if (!dep) {
            blockerReason = `前置任务 ${depId} 不存在，已跳过执行`
            break
          }
          if (dep.status === 'failed' || dep.status === 'aborted' || dep.status === 'interrupted') {
            blockerReason = `前置任务「${dep.title}」未完成（${dep.status}），已跳过执行`
            break
          }
        }
        if (!blockerReason) continue
        waitQueue.splice(i, 1)
        const row = getTask(options.db, entry.taskId)
        if (row && row.status === 'queued') {
          persistFinalizeAndNotify({
            taskId: row.id,
            title: row.title,
            status: 'failed',
            report: blockerReason,
            sessionId: row.sessionId ?? undefined,
          })
          changed = true
        }
      }
    }
  }

  function areDependenciesDone(entry: QueueEntry): boolean {
    if (!entry.dependsOn || entry.dependsOn.length === 0) return true
    return entry.dependsOn.every((depId) => getTask(options.db, depId)?.status === 'done')
  }

  function drain(): void {
    if (!accepting) return
    sweepBlockedDependents()
    if (activeExclusiveIds.size > 0) return

    let i = 0
    while (canStartAnother() && i < waitQueue.length) {
      const entry = waitQueue[i]!
      const row = getTask(options.db, entry.taskId)
      if (!row || row.status !== 'queued') {
        waitQueue.splice(i, 1)
        continue
      }
      if (!areDependenciesDone(entry)) {
        i += 1
        continue
      }
      if (entry.exclusive && slots.size > 0) {
        // 独占任务就绪后暂停后续非独占任务越队，等当前运行项清空后立即单独启动
        break
      }
      waitQueue.splice(i, 1)
      slots.add(entry.taskId)
      if (entry.exclusive) activeExclusiveIds.add(entry.taskId)
      if (entry.resume && !existsSync(entry.resume.sessionFile)) {
        persistFinalizeAndNotify({
          taskId: row.id,
          title: row.title,
          status: 'failed',
          report: `缺少已落盘的会话存档，无法续跑（${basename(entry.resume.sessionFile)} 已不存在）`,
          sessionId: row.sessionId ?? undefined,
        })
        releaseSlot(row.id)
        if (entry.exclusive) break
        continue
      }
      try {
        spawnTaskActor({
          taskId: row.id,
          title: row.title,
          prompt: resolvePromptForRow(row, entry.resume?.sessionFile),
          sessionId: row.sessionId ?? undefined,
          source: entry.source,
          ...(entry.resume
            ? { resumeSessionFile: entry.resume.sessionFile, initialTurns: entry.resume.turnsUsed }
            : {}),
        })
      } catch (err) {
        actors.delete(row.id)
        persistFinalizeAndNotify({
          taskId: row.id,
          title: row.title,
          status: 'failed',
          report: `任务初始化异常：${errorMessageOf(err)}`,
          sessionId: row.sessionId ?? undefined,
        })
        releaseSlot(row.id)
      }
      if (entry.exclusive) break
    }
  }

  function findScopedRow(
    taskId: string | undefined,
    sessionId: string | undefined,
    predicate: (row: TaskRow) => boolean
  ): TaskRow | undefined {
    if (taskId !== undefined) {
      const row = getTask(options.db, taskId)
      if (!row) return undefined
      if (sessionId !== undefined && row.sessionId !== sessionId) return undefined
      return row
    }
    const pool = sessionId !== undefined ? listSessionTasks(options.db, sessionId) : listTasks(options.db)
    return pool.filter(predicate).at(-1)
  }

  function handleDispatch(input: DispatchTaskRequest): { taskId: string; status: 'queued' } {
    if (!accepting) throw new Error('应用正在退出，后台任务已停止接单')
    if (slots.size + waitQueue.length >= maxUnfinished) {
      throw new Error(QUEUE_FULL_MESSAGE)
    }
    const deps = input.dependsOn ? [...new Set(input.dependsOn.map((id) => id.trim()).filter(Boolean))] : []
    for (const depId of deps) {
      if (!getTask(options.db, depId)) {
        throw new Error(`前置依赖任务不存在：${depId}`)
      }
    }
    const taskId = randomUUID()
    insertTask(options.db, {
      id: taskId,
      title: input.title,
      status: 'queued',
      createdAt: new Date().toISOString(),
      prompt: input.prompt,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    if (input.source) originSources.set(taskId, input.source)
    waitQueue.push({
      taskId,
      ...(input.source ? { source: input.source } : {}),
      ...(deps.length > 0 ? { dependsOn: deps } : {}),
      ...(input.exclusive ? { exclusive: true } : {}),
    })
    if (visibleOnDesktop(input.sessionId))
      options.onTaskEvent({
        taskId,
        title: input.title,
        status: 'queued',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      })
    scheduleDrain()
    return { taskId, status: 'queued' }
  }

  async function interrupt(taskId?: string, sessionId?: string): Promise<InterruptResult> {
    const row = findScopedRow(taskId, sessionId, (t) => t.status === 'queued' || t.status === 'running')
    if (!row) {
      return {
        ok: false,
        message: taskId !== undefined ? `任务不存在：${taskId}` : '当前没有进行中的任务',
      }
    }
    if (row.status !== 'queued' && row.status !== 'running') {
      return { ok: false, message: `任务「${row.title}」已结束（${row.status}），无法中止` }
    }

    const queueIndex = waitQueue.findIndex((q) => q.taskId === row.id)
    if (queueIndex >= 0) {
      waitQueue.splice(queueIndex, 1)
      persistFinalizeAndNotify({
        taskId: row.id,
        title: row.title,
        status: 'aborted',
        sessionId: row.sessionId ?? undefined,
      })
      scheduleDrain()
      return { ok: true, message: `任务「${row.title}」已中止` }
    }

    options.abortApprovals?.(row.id)
    const actor = actors.get(row.id)
    if (actor) {
      actor.send({ type: 'INTERRUPT' })
      await waitFor(actor, (snapshot) => !snapshot.matches('executing') && !snapshot.matches('aborting'))
    } else {
      persistFinalizeAndNotify({
        taskId: row.id,
        title: row.title,
        status: 'aborted',
        sessionId: row.sessionId ?? undefined,
      })
    }
    return { ok: true, message: `任务「${row.title}」已中止` }
  }

  async function interruptSessionTasks(sessionId: string): Promise<number> {
    let cancelledQueued = 0
    for (let i = waitQueue.length - 1; i >= 0; i -= 1) {
      const queuedRow = getTask(options.db, waitQueue[i]!.taskId)
      if (queuedRow?.sessionId !== sessionId) continue
      waitQueue.splice(i, 1)
      persistFinalizeAndNotify({
        taskId: queuedRow.id,
        title: queuedRow.title,
        status: 'aborted',
        sessionId,
      })
      cancelledQueued += 1
    }

    const matching = [...actors.entries()].filter(([, actor]) => {
      const snap = actor.getSnapshot()
      return snap.context.sessionId === sessionId && (snap.matches('executing') || snap.matches('aborting'))
    })
    for (const [taskId, actor] of matching) {
      options.abortApprovals?.(taskId)
      if (actor.getSnapshot().matches('executing')) {
        actor.send({ type: 'INTERRUPT' })
      }
    }
    await Promise.all(
      matching.map(([, actor]) =>
        waitFor(actor, (snapshot) => !snapshot.matches('executing') && !snapshot.matches('aborting'))
      )
    )
    if (cancelledQueued > 0) scheduleDrain()
    return cancelledQueued + matching.length
  }

  async function resume(
    taskId?: string,
    overrides?: { source?: ApprovalSource; sessionId?: string }
  ): Promise<InterruptResult> {
    if (!accepting) return { ok: false, message: '应用正在退出，后台任务已停止接单' }
    const sessionId = overrides?.sessionId
    const row =
      taskId !== undefined
        ? getTask(options.db, taskId)
        : (sessionId !== undefined ? listSessionTasks(options.db, sessionId) : listTasks(options.db))
            .filter((t) => canResumeTask(t))
            .at(-1)
    if (!row || (taskId !== undefined && sessionId !== undefined && row.sessionId !== sessionId)) {
      return {
        ok: false,
        message: taskId !== undefined ? `任务不存在：${taskId}` : '当前没有可续跑的暂停或中断任务',
      }
    }
    if (actors.has(row.id) || row.status === 'running' || row.status === 'queued') {
      return { ok: false, message: `任务「${row.title}」正在排队或运行中，无需续跑` }
    }
    if (row.status !== 'aborted' && row.status !== 'interrupted') {
      return { ok: false, message: `任务「${row.title}」状态为 ${row.status}，无法从断点续跑` }
    }
    if (slots.size + waitQueue.length >= maxUnfinished) {
      return { ok: false, message: QUEUE_FULL_MESSAGE }
    }
    const sessionFile = resolveWorkerSessionFile(options.agentDir, row.id, row.sessionFile)
    if (!sessionFile) {
      return { ok: false, message: `任务「${row.title}」缺少已落盘的会话存档，无法续跑` }
    }
    updateTask(options.db, row.id, {
      status: 'queued',
      report: null,
      finishedAt: null,
      sessionFile: basename(sessionFile),
    })
    if (overrides?.source) originSources.set(row.id, overrides.source)
    waitQueue.push({
      taskId: row.id,
      ...(overrides?.source ? { source: overrides.source } : {}),
      resume: { sessionFile, turnsUsed: row.turnsUsed },
    })
    if (visibleOnDesktop(row.sessionId))
      options.onTaskEvent({
        taskId: row.id,
        title: row.title,
        status: 'queued',
        ...(row.sessionId ? { sessionId: row.sessionId } : {}),
      })
    scheduleDrain()
    return { ok: true, message: `任务「${row.title}」已排队续跑（id: ${row.id}）` }
  }

  function stopAccepting(): void {
    accepting = false
    waitQueue.length = 0
  }

  async function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise
    stopAccepting()
    shutdownPromise = (async () => {
      const refs = [...actors.entries()]
      for (const [taskId, actor] of refs) {
        options.abortApprovals?.(taskId)
        if (actor.getSnapshot().matches('executing')) {
          actor.send({ type: 'INTERRUPT' })
        }
      }
      await Promise.all(
        refs.map(([, actor]) =>
          waitFor(actor, (s) => !s.matches('executing') && !s.matches('aborting')).catch(() => undefined)
        )
      )
    })()
    return shutdownPromise
  }

  return {
    handleDispatch,
    interrupt,
    interruptSessionTasks,
    resume,
    canResumeTask,
    stopAccepting,
    shutdown,
    attachRouter: (target) => {
      router = target
    },
  }
}
