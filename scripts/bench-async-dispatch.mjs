#!/usr/bin/env node
/**
 * 离线异步调度基准与过载验收驱动（方案 F / G）。
 *
 * 读取 npm run build 产物，在干净的临时 userData 目录与磁盘 SQLite 上启动 Electron，
 * 使用 fake 模型驱动真实 Router、真实 Worker pi 会话与真实写盘（无网络推理）。
 *
 * 默认执行方案 F 完整协议：
 *   预热 5 次、正式 3 轮、每轮 100 次纯文本插话、每 500 ms 一条；双并发 10 轮 100 项突发过载。
 * 可选参数：
 *   --quick            快速自检预设（仅用于校验驱动本身，不作并发决策）
 *   --only=a,b         只跑指定条件子集（默认全部 5 档）
 *   --real-samples     仅在明确授权计费账号时使用（另需 BENCH_ALLOW_REAL_MODEL=1 环境变量）
 *
 * 输出目录：.tmp/async-dispatch/（原始时序、构建版本、机器信息、汇总与判定）。
 */
import { execFileSync, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = path.join(ROOT, '.tmp', 'async-dispatch')
fs.mkdirSync(path.join(OUT_DIR, 'logs'), { recursive: true })

const argv = process.argv.slice(2)
const QUICK = argv.includes('--quick') || process.env.BENCH_QUICK === '1'
const onlyArg = argv.find((a) => a.startsWith('--only='))
const ONLY = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',')) : null
const RUN_REAL_SAMPLES = argv.includes('--real-samples') && process.env.BENCH_ALLOW_REAL_MODEL === '1'

const CONFIG = {
  warmupSends: Number(process.env.BENCH_WARMUP ?? (QUICK ? 2 : 5)),
  rounds: Number(process.env.BENCH_ROUNDS ?? (QUICK ? 1 : 3)),
  interjectionsPerRound: Number(process.env.BENCH_INTERJECTIONS ?? (QUICK ? 20 : 100)),
  intervalMs: Number(process.env.BENCH_INTERVAL_MS ?? (QUICK ? 100 : 500)),
  tailTimeoutMs: Number(process.env.BENCH_TAIL_TIMEOUT_MS ?? 60000),
  batchTasks: Number(process.env.BENCH_BATCH_TASKS ?? 8),
  batchRepeats: Number(process.env.BENCH_BATCH_REPEATS ?? (QUICK ? 1 : 2)),
  overloadCount: 100,
  overloadRounds: Number(process.env.BENCH_OVERLOAD_ROUNDS ?? (QUICK ? 2 : 10)),
  routerFakeDelayMs: Number(process.env.BENCH_ROUTER_DELAY ?? 20),
  workerFakeDelayMs: Number(process.env.BENCH_WORKER_DELAY ?? 120),
  specialSamples: QUICK ? 2 : 5,
}

const QUEUE_FULL_TEXT = '后台任务已满，请稍后重试或取消排队任务'

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

function percentileOf(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function stats(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (clean.length === 0) return { n: 0, p50: 0, p95: 0, max: 0, mean: 0 }
  const mean = clean.reduce((a, b) => a + b, 0) / clean.length
  return {
    n: clean.length,
    p50: round2(percentileOf(clean, 50)),
    p95: round2(percentileOf(clean, 95)),
    max: round2(clean[clean.length - 1]),
    mean: round2(mean),
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function untilAsync(fn, what, timeoutMs = 30000, intervalMs = 100) {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`)
    await sleep(intervalMs)
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data)
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(timer)
        if (msg.error) reject(new Error(`CDP error: ${JSON.stringify(msg.error)}`))
        else resolve(msg.result)
      }
    })
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP ws open timeout')), 15000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (e) => {
        clearTimeout(timer)
        reject(new Error(`CDP ws error: ${String(e.message || e)}`))
      })
    })
    return new Cdp(ws)
  }

  send(method, params = {}, timeoutMs = 120000) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timeout: ${method} after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(fnOrExpr, arg, timeoutMs = 120000) {
    const expression =
      typeof fnOrExpr === 'function' ? `(${fnOrExpr.toString()})(${JSON.stringify(arg ?? null)})` : String(fnOrExpr)
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (r.exceptionDetails) {
      throw new Error(`page eval exception: ${JSON.stringify(r.exceptionDetails).slice(0, 1500)}`)
    }
    return r.result?.value
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

async function launchConditionApp(condition) {
  for (const required of ['out/main/index.mjs', 'out/main/worker.mjs', 'out/main/child-guard.mjs']) {
    assert.ok(fs.existsSync(path.join(ROOT, required)), `缺少构建产物 ${required}，请先运行 npm run build`)
  }
  const electronBin = require('electron')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'synova-bench-ud-'))
  const cdpPort = await freePort()
  const adminPort = await freePort()
  const extraQueue = condition.extraQueue ?? 8
  const logPath = path.join(OUT_DIR, 'logs', `bench-${condition.id}-${Date.now()}.log`)
  const logStream = fs.createWriteStream(logPath)
  const env = {
    ...process.env,
    SUPER_AGENT_MODE: 'fake',
    SUPER_AGENT_FAKE_DELAY: String(CONFIG.routerFakeDelayMs),
    SUPER_AGENT_WORKER_DELAY: String(CONFIG.workerFakeDelayMs),
    SYNOVA_BENCH: '1',
    SYNOVA_ADMIN_PORT: String(adminPort),
    SYNOVA_BENCH_MAX_CONCURRENT: String(condition.maxConcurrent),
    SYNOVA_BENCH_EXTRA_QUEUE: String(extraQueue),
    SYNOVA_BENCH_WORKER_MAX_TURNS: String(process.env.BENCH_WORKER_MAX_TURNS ?? 50000),
    SYNOVA_BENCH_IN_PROCESS: condition.inProcess ? '1' : '0',
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  }
  const child = spawn(
    electronBin,
    [
      ROOT,
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${cdpPort}`,
      '--disable-gpu',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  child.stdout?.on('data', (d) => logStream.write(d))
  child.stderr?.on('data', (d) => logStream.write(d))

  let exited = false
  child.on('exit', () => {
    exited = true
    logStream.end()
  })

  const cdp = await untilAsync(
    async () => {
      if (exited) throw new Error(`Electron exited early, see log ${logPath}`)
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
        const list = await res.json()
        const page = list.find((t) => t.type === 'page' && !String(t.url).includes('admin.html'))
        return page?.webSocketDebuggerUrl ? Cdp.connect(page.webSocketDebuggerUrl) : null
      } catch {
        return null
      }
    },
    `CDP page target for ${condition.id}`,
    45000,
    250
  )

  await untilAsync(
    async () =>
      cdp.eval(
        `Boolean(window.api && window.synovaBench && typeof window.synovaBench.invoke === 'function' && document.querySelector('[data-test="chat-send"]'))`
      ),
    `preload + UI ready for ${condition.id}`,
    45000,
    250
  )
  await untilAsync(
    async () => {
      const s = await cdp.eval(`window.api.getChatStatus()`)
      return Boolean(s && s.sessionId)
    },
    `initial Router ready for ${condition.id}`,
    45000,
    200
  )

  assert.ok(
    fs.existsSync(path.join(userData, 'app.db')) || fs.existsSync(path.join(userData, 'app.db-wal')),
    `disk SQLite app.db not found under ${userData}`
  )

  await cdp.eval(
    `(() => {
      const track = {
        byId: new Map(),
        expectedIds: new Set(),
        unexpectedIds: new Set(),
        historyEvents: [],
        unsubChunk: null,
        unsubHistory: null,
      }
      track.unsubChunk = window.api.onChatChunk((ev) => {
        let s = track.byId.get(ev.messageId)
        if (!s) {
          s = { text: '', doneCount: 0, firstDeltaAt: null, doneAt: null, firstEventAt: null }
          track.byId.set(ev.messageId, s)
        }
        const now = Date.now()
        if (s.firstEventAt === null) s.firstEventAt = now
        if (ev.delta) {
          s.text += ev.delta
          if (s.firstDeltaAt === null) s.firstDeltaAt = now
        }
        if (ev.done) {
          s.doneCount += 1
          s.doneAt = now
        }
        if (!track.expectedIds.has(ev.messageId)) track.unexpectedIds.add(ev.messageId)
      })
      track.unsubHistory = window.api.onChatHistory((ev) => {
        track.historyEvents.push({
          sessionId: ev.sessionId ?? null,
          reset: ev.reset === true,
          at: Date.now(),
          taskCount: Array.isArray(ev.tasks) ? ev.tasks.length : -1,
          foreignTasks: Array.isArray(ev.tasks) ? ev.tasks.filter((t) => t.sessionId !== ev.sessionId).length : 0,
          userTexts: (ev.messages || []).filter((m) => m.role === 'user').map((m) => m.content),
        })
      })
      window.__benchTrack = track
      track.longTasks = []
      window.__benchAcks = {}
      window.__benchSendOne = (text, clientId, sessionId) => {
        track.expectedIds.add(clientId)
        const tCall = Date.now()
        window.api.sendChatMessage(text, undefined, undefined, { clientMessageId: clientId, targetSessionId: sessionId }).then(
          (res) => {
            window.__benchAcks[clientId] = { ackWall: Date.now(), serverAckWall: res.serverAckWall ?? null, returnedId: res.messageId, ok: true }
          },
          (err) => {
            window.__benchAcks[clientId] = { ackWall: Date.now(), serverAckWall: null, returnedId: null, ok: false, error: String(err) }
          }
        )
        return tCall
      }
      if (window.PerformanceObserver && PerformanceObserver.supportedEntryTypes && PerformanceObserver.supportedEntryTypes.includes('longtask')) {
        try {
          track.longTaskObs = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) track.longTasks.push({ start: entry.startTime, dur: entry.duration })
          })
          track.longTaskObs.observe({ type: 'longtask', buffered: false })
        } catch {}
      }
      return true
    })()`
  )

  const bench = (op, payload) =>
    cdp.eval(`window.synovaBench.invoke(${JSON.stringify(op)}, ${JSON.stringify(payload ?? {})})`, undefined, 90000)

  const dispose = async () => {
    cdp.close()
    try {
      if (!exited) child.kill()
    } catch {}
    if (!exited) {
      await new Promise((r) => {
        const t = setTimeout(r, 5000)
        child.once('exit', () => {
          clearTimeout(t)
          r()
        })
      })
    }
    try {
      fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // Windows 句柄释放延迟：保留临时目录路径供排查
    }
  }

  return { cdp, bench, userData, logPath, condition, dispose }
}

async function runScheduledInterjections(ctx, cfg) {
  const longBefore = await ctx.cdp.eval(`window.__benchTrack.longTasks.length`)
  const unexpectedBefore = await ctx.cdp.eval(`[...window.__benchTrack.unexpectedIds]`)
  const items = []
  const tStartWall = Date.now() + 100
  for (let i = 0; i < cfg.count; i += 1) {
    const targetWall = tStartWall + i * cfg.intervalMs
    const waitMs = targetWall - Date.now()
    if (waitMs > 0) await sleep(waitMs)
    const clientId = crypto.randomUUID()
    const marker = `BENCH-${cfg.tag}-M${i}`
    const text = `回复编号 ${marker} 确认收到`
    const p = ctx.cdp
      .eval(
        `window.__benchSendOne(${JSON.stringify(text)}, ${JSON.stringify(clientId)}, ${JSON.stringify(cfg.sessionId)})`,
        undefined,
        30000
      )
      .then((tCallPage) => ({ i, scheduledWall: targetWall, clientId, marker, tCallPage }))
      .catch((err) => ({ i, scheduledWall: targetWall, clientId, marker, tCallPage: null, sendError: String(err) }))
    items.push(p)
  }
  const sentInfos = await Promise.all(items)
  const ids = cfg.rowsOnlyIds ?? sentInfos.map((x) => x.clientId)
  try {
    await untilAsync(
      async () =>
        ctx.cdp.eval(
          `(() => { const ids = ${JSON.stringify(ids)}; const acks = window.__benchAcks; const byId = window.__benchTrack.byId; return ids.every((id) => window.__benchAcks[id] && (byId.get(id)?.doneCount ?? 0) >= 1) })()`,
          undefined,
          20000
        ),
      'all interjection sends acked and done',
      cfg.tailTimeoutMs,
      80
    )
  } catch {}
  const rows = await ctx.cdp.eval(
    `(() => {
      const ids = ${JSON.stringify(ids)};
      const acks = window.__benchAcks;
      const byId = window.__benchTrack.byId;
      return ids.map((id) => {
        const a = acks[id] || {};
        const st = byId.get(id) || {};
        return {
          clientId: id,
          ackOk: a.ok === true,
          ackWall: a.ackWall ?? null,
          serverAckWall: a.serverAckWall ?? null,
          returnedId: a.returnedId ?? null,
          doneCount: st.doneCount || 0,
          firstDeltaAt: st.firstDeltaAt ?? null,
          doneAt: st.doneAt ?? null,
          text: st.text || '',
        }
      })
    })()`,
    undefined,
    20000
  )
  const unexpectedAfter = await ctx.cdp.eval(`[...window.__benchTrack.unexpectedIds]`)
  const beforeSet = new Set(unexpectedBefore)
  const unexpectedDelta = unexpectedAfter.filter((id) => !beforeSet.has(id)).length
  const longTasksNow = await ctx.cdp.eval(`window.__benchTrack.longTasks.slice(${longBefore})`)
  return {
    rows: rows.map((r, idx) => {
      const info = sentInfos[idx]
      const serverAckFromScheduledMs = r.serverAckWall !== null ? r.serverAckWall - info.scheduledWall : null
      const serverAckFromActualInvokeMs =
        r.serverAckWall !== null && info.tCallPage !== null ? r.serverAckWall - info.tCallPage : null
      return {
        i: info.i,
        scheduledWall: info.scheduledWall,
        clientId: info.clientId,
        tCallPage: info.tCallPage,
        timerSlipMs: info.tCallPage !== null ? info.tCallPage - info.scheduledWall : null,
        ackOk: r.ackOk,
        idMatch: r.returnedId === info.clientId,
        serverAckFromScheduledMs,
        serverAckFromActualInvokeMs,
        ackMs: r.ackWall !== null && info.tCallPage !== null ? r.ackWall - info.tCallPage : null,
        firstChunkMs: r.firstDeltaAt !== null && info.tCallPage !== null ? r.firstDeltaAt - info.tCallPage : null,
        doneMs: r.doneAt !== null && info.tCallPage !== null ? r.doneAt - info.tCallPage : null,
        doneCount: r.doneCount,
        textOk: r.text.includes(info.marker),
      }
    }),
    unexpectedInWindow: unexpectedDelta,
    longTasksCount: longTasksNow.length,
    longTasksTotalMs: round2(longTasksNow.reduce((a, e) => a + e.dur, 0)),
    longTasksMaxMs: round2(longTasksNow.reduce((m, e) => Math.max(m, e.dur), 0)),
  }
}

function summarizeRound(roundIndex, res, loop, mem) {
  const schedAck = res.rows.filter((r) => r.serverAckFromScheduledMs !== null).map((r) => r.serverAckFromScheduledMs)
  const actualAck = res.rows
    .filter((r) => r.serverAckFromActualInvokeMs !== null)
    .map((r) => r.serverAckFromActualInvokeMs)
  const clientAckValues = res.rows.filter((r) => r.ackMs !== null).map((r) => r.ackMs)
  const slipValues = res.rows.filter((r) => r.timerSlipMs !== null).map((r) => r.timerSlipMs)
  const firstValues = res.rows.filter((r) => r.firstChunkMs !== null).map((r) => r.firstChunkMs)
  const doneValues = res.rows.filter((r) => r.doneMs !== null).map((r) => r.doneMs)
  const lost = res.rows.filter((r) => !r.ackOk || r.doneMs === null || r.doneCount === 0).length
  const duplicates = res.rows.reduce((acc, r) => acc + Math.max(0, r.doneCount - 1), 0)
  const idMismatch = res.rows.filter((r) => !r.idMatch || !r.textOk).length
  return {
    round: roundIndex,
    ack: stats(schedAck),
    ackFromActualInvoke: stats(actualAck),
    clientInvokeResolve: stats(clientAckValues),
    timerSlip: stats(slipValues),
    firstChunk: stats(firstValues),
    done: stats(doneValues),
    loopDelay: loop,
    mem,
    lost,
    duplicates,
    idOrTextMismatch: idMismatch,
    unexpectedIds: res.unexpectedInWindow ?? 0,
    rendererLongTasks: {
      count: res.longTasksCount,
      totalMs: res.longTasksTotalMs,
      maxMs: res.longTasksMaxMs,
    },
  }
}

async function startBackgroundLoad(ctx, count, sessionId) {
  if (count === 0) {
    await ctx.bench('drain-task-events', {})
    return { taskIds: [], coldStartEvents: [] }
  }
  await ctx.bench('drain-task-events', {})
  const started = await ctx.bench('start-tasks', {
    count,
    prompt: '长任务 bench-background-load',
    sessionId,
  })
  assert.equal(started.accepted, count, `expected ${count} background tasks accepted`)
  try {
    await untilAsync(
      async () => {
        const snap = await ctx.bench('tasks-snapshot', {})
        const mine = snap.tasks.filter((t) => started.taskIds.includes(t.id))
        return mine.filter((t) => t.status === 'running').length === count
      },
      'all background long workers running',
      30000
    )
  } catch (err) {
    const snap = await ctx.bench('tasks-snapshot', {})
    const detail = snap.tasks
      .filter((t) => started.taskIds.includes(t.id))
      .map((t) => `${t.status}:${(t.report || '').slice(0, 300)}`)
      .join(' | ')
    throw new Error(`${err.message}; task details: ${detail}`)
  }
  const events = await ctx.bench('drain-task-events', {})
  const coldStartMs = []
  for (const id of started.taskIds) {
    const q = events.find((e) => e.taskId === id && e.status === 'queued')
    const r = events.find((e) => e.taskId === id && e.status === 'running')
    if (q && r) coldStartMs.push(r.t - q.t)
  }
  return { taskIds: started.taskIds, coldStartMs: stats(coldStartMs) }
}

async function stopSessionTasks(ctx, sessionId) {
  await ctx.bench('interrupt-tasks', { sessionId })
  await untilAsync(
    async () => {
      const snap = await ctx.bench('tasks-snapshot', {})
      const activeDb = snap.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length
      return activeDb === 0 && snap.activeWorkerProcesses === 0 && snap.workerMetricsCount === 0
    },
    'session tasks and worker processes all stopped',
    45000
  )
}

async function runThroughputBatch(ctx, sessionId, batchIndex, taskCount, expectAllAccepted = true) {
  await stopSessionTasks(ctx, sessionId)
  await ctx.bench('drain-task-events', {})
  await ctx.bench('reset-memory', {})
  const start = await ctx.bench('start-tasks', {
    count: taskCount,
    prompt: '写一个 bench-batch.js',
    sessionId,
  })
  if (expectAllAccepted) assert.equal(startedOk(start, taskCount), true)
  const dispatchWallStart = Date.now()
  await untilAsync(
    async () => {
      const snap = await ctx.bench('tasks-snapshot', {})
      const done = snap.tasks.filter((t) => start.taskIds.includes(t.id) && t.status === 'done').length
      return done === start.taskIds.length
    },
    `throughput batch ${batchIndex} all accepted tasks done`,
    180000
  )
  const doneWallEnd = Date.now()
  const mem = await ctx.bench('stop-memory', {})
  const events = await ctx.bench('drain-task-events', {})
  const snapAfter = await ctx.bench('tasks-snapshot', {})

  const perTask = []
  for (const id of start.taskIds) {
    const q = events.find((e) => e.taskId === id && e.status === 'queued')
    const r = events.find((e) => e.taskId === id && e.status === 'running')
    const d = events.find((e) => e.taskId === id && e.status === 'done')
    if (q && r && d) {
      perTask.push({ id, queueWaitMs: r.t - q.t, execMs: d.t - r.t, totalMs: d.t - q.t })
    }
  }
  const lastDoneEventT = Math.max(...events.filter((e) => e.status === 'done').map((e) => e.t))
  const durationMs = lastDoneEventT - dispatchWallStart
  await untilAsync(
    async () => (await ctx.bench('tasks-snapshot', {})).activeWorkerProcesses === 0,
    'workers exited after batch',
    10000
  )
  return {
    batchIndex,
    taskCount,
    accepted: start.accepted,
    rejected: start.rejected,
    completed: perTask.length,
    durationMs,
    tasksPerMinute: round2(taskCount / (durationMs / 60000)),
    acceptSyncMs: stats(start.acceptedDurationsMs),
    queueWaitMs: stats(perTask.map((p) => p.queueWaitMs)),
    execMs: stats(perTask.map((p) => p.execMs)),
    rawQueueWaitMs: perTask.map((p) => p.queueWaitMs),
    rawExecMs: perTask.map((p) => p.execMs),
    mem,
    residualActiveWorkerProcesses: snapAfter.activeWorkerProcesses,
    dispatchStartToEndWallMs: doneWallEnd - dispatchWallStart,
  }
}

function startedOk(start, count) {
  return start.accepted === count && start.rejected === 0
}

async function measureThroughput(ctx, sessionId, taskCount, repeats, expectAllAccepted = true) {
  const batches = []
  for (let i = 0; i < repeats; i += 1) {
    batches.push(await runThroughputBatch(ctx, sessionId, i, taskCount, expectAllAccepted))
  }
  const rates = batches.map((b) => b.tasksPerMinute).sort((a, b) => a - b)
  return {
    medianTasksPerMinute: percentileOf(rates, 50),
    minTasksPerMinute: rates[0],
    maxTasksPerMinute: rates[rates.length - 1],
    batches,
  }
}

async function runOverload10Rounds(ctx, sessionId, rounds, count, maxConcurrent, extraQueue) {
  const expectedAccepted = maxConcurrent + extraQueue
  const expectedRejected = count - expectedAccepted
  const results = []
  for (let r = 0; r < rounds; r += 1) {
    await stopSessionTasks(ctx, sessionId)
    await ctx.bench('reset-memory', {})
    const start = await ctx.bench('start-tasks', {
      count,
      prompt: '长任务 bench-overload-block',
      sessionId,
    })
    const acceptedOk = start.accepted === expectedAccepted
    const rejectedOk = start.rejected === expectedRejected
    const msgOk = start.rejectedMessages.every((m) => m === QUEUE_FULL_TEXT)

    await untilAsync(
      async () => {
        const snap = await ctx.bench('tasks-snapshot', {})
        const mine = snap.tasks.filter((t) => start.taskIds.includes(t.id))
        const running = mine.filter((t) => t.status === 'running').length
        const queued = mine.filter((t) => t.status === 'queued').length
        return running === maxConcurrent && queued === expectedAccepted - maxConcurrent
      },
      `overload round ${r} slots full (${maxConcurrent} running + ${expectedAccepted - maxConcurrent} queued)`,
      30000
    )
    const snapFull = await ctx.bench('tasks-snapshot', {})
    const mineFull = snapFull.tasks.filter((t) => start.taskIds.includes(t.id))

    const chatRes = await ctx.cdp.eval(
      `(async (sid) => {
        const id = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(id)
        const t0 = Date.now()
        const res = await window.api.sendChatMessage('队满时纯文本插话测试', undefined, undefined, { clientMessageId: id, targetSessionId: sid })
        return { id, ackMs: Date.now() - t0, idMatch: res.messageId === id }
      })(${JSON.stringify(sessionId)})`,
      undefined,
      30000
    )
    assert.ok(chatRes.ackMs >= 0, 'chat send acked while queue full')

    const queuedRow = mineFull.find((t) => t.status === 'queued')
    const cancelRes = await ctx.bench('interrupt-tasks', { taskId: queuedRow.id, sessionId })
    assert.equal(cancelRes.ok, true, 'queued task cancel succeeds while queue full')
    await untilAsync(
      async () => {
        const snap = await ctx.bench('tasks-snapshot', {})
        const row = snap.tasks.find((t) => t.id === queuedRow.id)
        return row && row.status === 'aborted'
      },
      'cancelled queued row becomes aborted',
      10000
    )

    const mem = await ctx.bench('stop-memory', {})
    await stopSessionTasks(ctx, sessionId)
    const snapEnd = await ctx.bench('tasks-snapshot', {})
    results.push({
      round: r,
      accepted: start.accepted,
      rejected: start.rejected,
      acceptedOk,
      rejectedOk,
      msgOk,
      occupied: mineFull.filter((t) => t.status === 'running').length,
      waitingBeforeCancel: mineFull.filter((t) => t.status === 'queued').length,
      chatAckMsWhileFull: chatRes.ackMs,
      cancelWhileFullOk: cancelRes.ok,
      peakWorkerCount: mem.peakWorkerCount,
      residualActiveWorkerProcesses: snapEnd.activeWorkerProcesses,
      residualWorkerMetrics: snapEnd.workerMetricsCount,
      pendingApprovals: snapEnd.pendingApprovals,
      nonTerminalTasks: snapEnd.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length,
      mainListeners: snapEnd.mainListeners,
    })
  }
  const first = results[0]
  const last = results[results.length - 1]
  const pass = results.every(
    (x) =>
      x.acceptedOk &&
      x.rejectedOk &&
      x.msgOk &&
      x.occupied === maxConcurrent &&
      x.waitingBeforeCancel === expectedAccepted - maxConcurrent &&
      x.cancelWhileFullOk &&
      x.peakWorkerCount <= maxConcurrent &&
      x.residualActiveWorkerProcesses === 0 &&
      x.residualWorkerMetrics === 0 &&
      x.pendingApprovals === 0 &&
      x.nonTerminalTasks === 0
  )
  return {
    pass,
    listenerDelta: last.mainListeners - first.mainListeners,
    rounds: results,
  }
}

async function runSpecialScenarios(ctx, sessionId) {
  const out = {}

  out.switchSession = await ctx.cdp.eval(
    async (count) => {
      const samples = []
      const currentStatus = await window.api.getChatStatus()
      const originId = currentStatus.sessionId
      const sid = crypto.randomUUID()
      window.__benchTrack.expectedIds.add(sid)
      await window.api.sendChatMessage('切换基线消息 origin', undefined, undefined, { clientMessageId: sid })
      await new Promise((r) => setTimeout(r, 350))
      const created = []
      for (let i = 0; i < 2; i++) {
        const r = await window.api.newChatSession()
        if (r && r.switched === false) await window.api.newChatSession(true)
        const s = await window.api.getChatStatus()
        const mid = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(mid)
        await window.api.sendChatMessage('目标会话标记 T' + i, undefined, undefined, { clientMessageId: mid })
        await new Promise((r) => setTimeout(r, 350))
        created.push(s.sessionId)
      }
      const startHistoryIdx = window.__benchTrack.historyEvents.length
      for (let i = 0; i < count; i++) {
        const target = i % 2 === 0 ? originId : created[0]
        const t0 = Date.now()
        await window.api.switchChatSession(target)
        samples.push(Date.now() - t0)
      }
      const evs = window.__benchTrack.historyEvents.slice(startHistoryIdx)
      const foreignTasks = evs.reduce((a, e) => a + (e.foreignTasks > 0 ? e.foreignTasks : 0), 0)
      await window.api.switchChatSession(originId)
      await new Promise((r) => setTimeout(r, 150))
      return { samples, foreignTasks }
    },
    CONFIG.specialSamples,
    60000
  )
  out.switchSession.summary = stats(out.switchSession.samples)

  out.longReplyInterjection = await ctx.cdp.eval(
    async () => {
      const longText = '长回复探针 ' + 'abcdefgh'.repeat(100)
      const longId = crypto.randomUUID()
      window.__benchTrack.expectedIds.add(longId)
      const t0 = Date.now()
      window.api.sendChatMessage(longText, undefined, undefined, { clientMessageId: longId })
      const acks = []
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 150))
        const id = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(id)
        const s0 = Date.now()
        window.__benchTrack.expectedIds.add(id)
        await window.api.sendChatMessage('回复编号 LONG-INT-' + i + ' 确认收到', undefined, undefined, {
          clientMessageId: id,
        })
        acks.push(Date.now() - s0)
      }
      const deadline = Date.now() + 45000
      while (Date.now() < deadline) {
        const st = window.__benchTrack.byId.get(longId)
        if (st && st.doneCount >= 1) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const st = window.__benchTrack.byId.get(longId)
      return { ackSamples: acks, ackSummary: null, longReplyDoneMs: st?.doneAt ? st.doneAt - t0 : null }
    },
    undefined,
    60000
  )
  out.longReplyInterjection.ackSummary = stats(out.longReplyInterjection.ackSamples)

  out.richTextAttachment = await ctx.cdp.eval(
    async (count) => {
      const acks = []
      for (let i = 0; i < count; i++) {
        const id = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(id)
        const content = 'export const value = ' + i + '\n'.repeat(20) + '// tail\n'
        const t0 = Date.now()
        await window.api.sendChatMessage('读取附件说明并简短回复 ' + i, undefined, undefined, {
          clientMessageId: id,
          textFiles: [
            { id: 'tf-' + id, fileName: 'sample-' + i + '.ts', byteSize: content.length, lineCount: 25, content },
          ],
        })
        acks.push(Date.now() - t0)
      }
      return { ackSamples: acks, ackSummary: null }
    },
    CONFIG.specialSamples,
    60000
  )
  out.richTextAttachment.ackSummary = stats(out.richTextAttachment.ackSamples)

  await ctx.bench('drain-task-events', {})
  await ctx.bench('start-tasks', {
    count: 1,
    prompt: '高危删除测试',
    sessionId,
  })
  await untilAsync(
    async () => (await ctx.bench('tasks-snapshot', {})).pendingApprovals > 0,
    'worker approval pending while chatting',
    30000
  )
  const duringApprovalAcks = await ctx.cdp.eval(
    async (n) => {
      const acks = []
      for (let i = 0; i < n; i++) {
        const id = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(id)
        const t0 = Date.now()
        await window.api.sendChatMessage('回复编号 APPR-' + i + ' 确认收到', undefined, undefined, {
          clientMessageId: id,
        })
        acks.push(Date.now() - t0)
      }
      return acks
    },
    3,
    30000
  )
  await stopSessionTasks(ctx, sessionId)
  await untilAsync(
    async () => (await ctx.bench('tasks-snapshot', {})).pendingApprovals === 0,
    'pending approvals cleared after stopping tasks',
    15000
  )
  out.waitingApproval = {
    chatAckWhileApprovalPendingMs: stats(duringApprovalAcks),
    pendingApprovalsAfterCancel: 0,
  }

  await ctx.cdp.eval(`window.__benchReportProbe = { doneBubbles: new Set(), texts: new Map() }`)
  await ctx.cdp.eval(`window.__benchReportOff = window.api.onChatChunk((ev) => {
    if (ev.messageId && !window.__benchTrack.expectedIds.has(ev.messageId)) {
      const cur = window.__benchReportProbe.texts.get(ev.messageId) || ''
      window.__benchReportProbe.texts.set(ev.messageId, cur + ev.delta)
      if (ev.done) window.__benchReportProbe.doneBubbles.add(ev.messageId)
    }
  })`)
  const repBatch = await ctx.bench('start-tasks', {
    count: 4,
    prompt: '写一个 rep-bench.js',
    sessionId,
  })
  assert.equal(repBatch.accepted, 4)
  const priorityAcks = await ctx.cdp.eval(
    async () => {
      const acks = []
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 80))
        const id = crypto.randomUUID()
        window.__benchTrack.expectedIds.add(id)
        const t0 = Date.now()
        await window.api.sendChatMessage('回复编号 REPORT-PRI-' + i + ' 确认收到', undefined, undefined, {
          clientMessageId: id,
        })
        acks.push(Date.now() - t0)
      }
      return acks
    },
    undefined,
    30000
  )
  await untilAsync(
    async () => {
      const snap = await ctx.bench('tasks-snapshot', {})
      return repBatch.taskIds.every((id) => snap.tasks.find((t) => t.id === id)?.status === 'done')
    },
    'report batch tasks all done',
    60000
  )
  await sleep(2500)
  const reportInfo = await ctx.cdp.eval(`(() => {
    if (window.__benchReportOff) window.__benchReportOff()
    const ids = [...window.__benchReportProbe.doneBubbles]
    const texts = ids.map((id) => window.__benchReportProbe.texts.get(id) || '')
    return { completedReportBubbles: ids.length, sampleSummaries: texts.map((t) => t.slice(0, 80)) }
  })()`)
  await untilAsync(
    async () => (await ctx.bench('tasks-snapshot', {})).activeWorkerProcesses === 0,
    'report batch workers all exited',
    20000
  )
  out.burstReports = {
    tasksCompleted: 4,
    userInterjectionAckMs: stats(priorityAcks),
    ...reportInfo,
  }
  return out
}

async function main() {
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const gitHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  const gitDirty =
    execFileSync('git', ['status', '--porcelain', '--', 'src', 'scripts', 'electron.vite.config.ts', 'package.json'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim().length > 0
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

  const allConditions = [
    { id: 'idle', label: '空载', maxConcurrent: 1, inProcess: false, bgWorkers: 0 },
    { id: 'in-process-1', label: '同进程单任务', maxConcurrent: 1, inProcess: true, bgWorkers: 1 },
    { id: 'isolated-1', label: '隔离 1 并发', maxConcurrent: 1, inProcess: false, bgWorkers: 1 },
    { id: 'isolated-2', label: '隔离 2 并发（实验）', maxConcurrent: 2, inProcess: false, bgWorkers: 2, extraQueue: 8 },
    { id: 'isolated-4', label: '隔离 4 并发（实验）', maxConcurrent: 4, inProcess: false, bgWorkers: 4 },
  ]
  const conditionsToRun = allConditions.filter((c) => !ONLY || ONLY.has(c.id))

  console.log(`[bench] runId=${runId} commit=${gitHash.slice(0, 8)} dirty=${gitDirty} quick=${QUICK}`)
  console.log('[bench] config:', JSON.stringify(CONFIG))

  const report = {
    runId,
    timestamp: new Date().toISOString(),
    mode: QUICK ? 'quick-harness-check' : 'full-plan-protocol',
    build: {
      gitCommit: gitHash,
      gitDirty,
      packageVersion: pkg.version,
      electronVersionRange: pkg.devDependencies?.electron,
    },
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      totalMemMB: Math.round(os.totalmem() / 1024 / 1024),
      loadavgAtStart: os.loadavg(),
      driverNode: process.version,
    },
    settings: {
      routerFakeDelayMs: CONFIG.routerFakeDelayMs,
      workerFakeDelayMs: CONFIG.workerFakeDelayMs,
      config: CONFIG,
      throughputDefinition:
        'batch task count / ((last task done event timestamp - batch dispatch start timestamp in main) / 60000)',
      ackLatencyDefinition:
        'ack = main process serverAckWall minus scheduled arrival wall (Node driver schedule); ackFromActualInvoke = serverAckWall minus page invoke time; slip = page invoke time minus scheduled arrival',
      workerColdStartDefinition:
        'main task-event running timestamp minus queued event timestamp for first background workers',
    },
    conditions: {},
  }

  for (const cond of conditionsToRun) {
    console.log(`\n[bench] === condition ${cond.id} (${cond.label}) starting ===`)
    const tCond = Date.now()
    const ctx = await launchConditionApp(cond)
    try {
      const status = await ctx.cdp.eval(`window.api.getChatStatus()`)
      const sessionId = status.sessionId
      assert.ok(sessionId, 'current sessionId available')

      await ctx.cdp.eval(
        `(async (sid) => {
          const id = crypto.randomUUID()
          window.__benchTrack.expectedIds.add(id)
          await window.api.sendChatMessage('热会话预热消息', undefined, undefined, { clientMessageId: id, targetSessionId: sid })
        })(${JSON.stringify(sessionId)})`,
        undefined,
        30000
      )
      await sleep(400)

      const bg = await startBackgroundLoad(ctx, cond.bgWorkers, sessionId)
      if (CONFIG.warmupSends > 0) {
        const warmRes = await runScheduledInterjections(ctx, {
          count: CONFIG.warmupSends,
          intervalMs: CONFIG.intervalMs,
          sessionId,
          tag: 'WARM',
          tailTimeoutMs: CONFIG.tailTimeoutMs,
        })
        assert.equal(
          warmRes.rows.every((r) => r.doneCount >= 1),
          true,
          'warmup sends all answered'
        )
      }

      const rounds = []
      for (let r = 0; r < CONFIG.rounds; r += 1) {
        await ctx.bench('reset-loop', {})
        await ctx.bench('reset-memory', {})
        const res = await runScheduledInterjections(ctx, {
          count: CONFIG.interjectionsPerRound,
          intervalMs: CONFIG.intervalMs,
          sessionId,
          tag: `R${r}`,
          tailTimeoutMs: CONFIG.tailTimeoutMs,
        })
        const loop = await ctx.bench('stop-loop', {})
        const mem = await ctx.bench('stop-memory', {})
        const summary = summarizeRound(r, res, loop, mem)
        summary.peakWorkerCountObserved = mem.peakWorkerCount
        rounds.push({ summary, rows: res.rows })
        console.log(
          `  round ${r}: schedAckP95=${summary.ack.p95}ms, actualAckP95=${summary.ackFromActualInvoke.p95}ms, slipP95=${summary.timerSlip.p95}ms, loopP95=${loop.p95Ms.toFixed(2)}ms (max=${loop.maxMs.toFixed(2)}ms), longTaskTotal=${summary.rendererLongTasks.totalMs}ms, lost=${summary.lost}, dup=${summary.duplicates}, peakWorkers=${mem.peakWorkerCount}`
        )
      }

      await stopSessionTasks(ctx, sessionId)

      const condResult = {
        id: cond.id,
        label: cond.label,
        maxConcurrent: cond.maxConcurrent,
        inProcess: cond.inProcess,
        workerColdStartMs: bg.coldStartMs,
        interjectionRounds: rounds,
        interjectionUnexpectedIdsSum: rounds.reduce((a, r) => a + r.summary.unexpectedIds, 0),
        interjectionPeakWorkerCountMax: Math.max(0, ...rounds.map((r) => r.summary.peakWorkerCountObserved ?? 0)),
        throughput: null,
        overload: null,
        special: null,
        durationMs: 0,
      }

      if (cond.id === 'isolated-1' || cond.id === 'isolated-2') {
        condResult.throughput = await measureThroughput(ctx, sessionId, CONFIG.batchTasks, CONFIG.batchRepeats)
        console.log(
          `  throughput: median ${condResult.throughput.medianTasksPerMinute} tasks/min (range ${condResult.throughput.minTasksPerMinute}-${condResult.throughput.maxTasksPerMinute}), queueWait P95=${condResult.throughput.batches[0].queueWaitMs.p95}ms, exec P95=${condResult.throughput.batches[0].execMs.p95}ms`
        )
      }
      if (cond.id === 'isolated-2') {
        condResult.special = await runSpecialScenarios(ctx, sessionId)
        await stopSessionTasks(ctx, sessionId)
        condResult.overload = await runOverload10Rounds(
          ctx,
          sessionId,
          CONFIG.overloadRounds,
          CONFIG.overloadCount,
          2,
          8
        )
        console.log(
          `  overload 10 rounds: pass=${condResult.overload.pass}, listenerDelta=${condResult.overload.listenerDelta}`
        )
      }
      await ctx.bench('shutdown-workers', {})
      await untilAsync(
        async () => {
          const s = await ctx.bench('tasks-snapshot', {})
          return s.activeWorkerProcesses === 0 && s.workerMetricsCount === 0
        },
        'zero residual worker processes at condition end',
        15000
      )
      condResult.residualWorkersAtEnd = 0
      condResult.durationMs = Date.now() - tCond
      report.conditions[cond.id] = condResult
    } finally {
      await ctx.dispose()
    }
  }

  const iso2 = report.conditions['isolated-2']

  const queueBudgetTrials = []
  if (iso2 && iso2.throughput && (!ONLY || ONLY.has('isolated-2'))) {
    const execPool = iso2.throughput.batches.flatMap((b) => b.rawExecMs).sort((a, b) => a - b)
    const queuePool = iso2.throughput.batches.flatMap((b) => b.rawQueueWaitMs).sort((a, b) => a - b)
    const execP95 = percentileOf(execPool, 95)
    let budgetMs = round2(execP95 * 4)
    let queueP95 = percentileOf(queuePool, 95)
    queueBudgetTrials.push({
      extraQueue: 8,
      queueP95Ms: round2(queueP95),
      execP95Ms: round2(execP95),
      budgetMs,
      pass: queueP95 <= budgetMs,
    })
    let extra = 8
    while (queueP95 > budgetMs && extra >= 2) {
      extra -= 2
      console.log(
        `[bench] queue wait P95 ${round2(queueP95)}ms > budget ${budgetMs}ms -> retry with extraQueue=${extra}`
      )
      const trialCtx = await launchConditionApp({
        id: `isolated-2-q${extra}`,
        label: `隔离 2 extraQueue=${extra}`,
        maxConcurrent: 2,
        inProcess: false,
        bgWorkers: 0,
        extraQueue: extra,
      })
      try {
        const st = await trialCtx.cdp.eval(`window.api.getChatStatus()`)
        const m = await measureThroughput(trialCtx, st.sessionId, CONFIG.batchTasks, CONFIG.batchRepeats, false)
        const qp = m.batches.flatMap((b) => b.rawQueueWaitMs).sort((a, b) => a - b)
        const ep = m.batches.flatMap((b) => b.rawExecMs).sort((a, b) => a - b)
        queueP95 = percentileOf(qp, 95)
        budgetMs = round2(percentileOf(ep, 95) * 4)
        queueBudgetTrials.push({
          extraQueue: extra,
          queueP95Ms: round2(queueP95),
          execP95Ms: round2(percentileOf(ep, 95)),
          budgetMs,
          pass: queueP95 <= budgetMs,
        })
      } finally {
        await trialCtx.dispose()
      }
    }
    report.queueBudget = {
      execP95Ms: round2(execP95),
      budgetRule: '排队 P95 ≤ 双并发任务执行 P95 × 4',
      budgetMs,
      finalQueueP95Ms: round2(queueP95),
      finalExtraQueue: extra,
      pass: queueP95 <= budgetMs,
      trials: queueBudgetTrials,
    }
  }

  const decision = buildDecision(report, RUN_REAL_SAMPLES)
  report.decision = decision

  const jsonPath = path.join(OUT_DIR, `bench-${runId}.json`)
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8')
  fs.writeFileSync(path.join(OUT_DIR, 'bench-latest.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log('\n[bench] decision:', JSON.stringify(decision, null, 2))
  console.log(`[bench] report written: ${jsonPath}`)
}

function buildDecision(report, realSamplesAuthorized) {
  const iso1 = report.conditions['isolated-1']
  const iso2 = report.conditions['isolated-2']
  const checks = []
  if (iso2) {
    const ackRoundsOk = iso2.interjectionRounds.every((r) => r.summary.ack.p95 <= 100)
    checks.push({
      metric: '热会话纯文本发送到主进程确认 P95 ≤ 100 ms（每轮，按预定到达时刻）',
      pass: ackRoundsOk,
      values: iso2.interjectionRounds.map((r) => r.summary.ack.p95),
    })
    const loopRoundsOk = iso2.interjectionRounds.every((r) => r.summary.loopDelay.p95Ms <= 50)
    checks.push({
      metric: '主进程事件循环延迟 P95 ≤ 50 ms（每轮）',
      pass: loopRoundsOk,
      values: iso2.interjectionRounds.map((r) => ({
        p95: round2(r.summary.loopDelay.p95Ms),
        max: round2(r.summary.loopDelay.maxMs),
      })),
    })
    const lost = iso2.interjectionRounds.reduce((a, r) => a + r.summary.lost, 0)
    const dup = iso2.interjectionRounds.reduce((a, r) => a + r.summary.duplicates, 0)
    const mismatch = iso2.interjectionRounds.reduce((a, r) => a + r.summary.idOrTextMismatch, 0)
    const crossTalk = iso2.interjectionUnexpectedIdsSum
    const overLimit =
      iso2.interjectionPeakWorkerCountMax > 2 || iso2.overload?.rounds.some((x) => x.peakWorkerCount > 2) ? 1 : 0
    checks.push({
      metric: '前台可用性：0 丢失、0 重复、0 串会话、0 超额启动',
      pass: lost === 0 && dup === 0 && mismatch === 0 && crossTalk === 0 && overLimit === 0,
      values: { lost, duplicates: dup, idOrTextMismatch: mismatch, unexpectedIds: crossTalk, overLimit },
    })
  }
  if (iso1 && iso2 && iso1.throughput && iso2.throughput) {
    const t1 = iso1.throughput.medianTasksPerMinute
    const t2 = iso2.throughput.medianTasksPerMinute
    const gain = (t2 - t1) / t1
    checks.push({
      metric: '吞吐：双并发固定批次每分钟完成数较隔离单并发提高 ≥ 20%',
      pass: gain >= 0.2,
      values: { iso1TasksPerMin: t1, iso2TasksPerMin: t2, gainPct: round2(gain * 100) },
    })

    const memPeakIso1 = Math.max(
      ...iso1.throughput.batches.map((b) => b.mem.peakTotalMB),
      ...iso1.interjectionRounds.map((r) => r.summary.mem.peakTotalMB)
    )
    const memPeakIso2 = Math.max(
      ...iso2.throughput.batches.map((b) => b.mem.peakTotalMB),
      ...iso2.interjectionRounds.map((r) => r.summary.mem.peakTotalMB)
    )
    checks.push({
      metric: '内存与退出：合计峰值比 ≤ 1.5 且结束后无残留 Worker 进程',
      pass: memPeakIso2 <= memPeakIso1 * 1.5 && iso1.residualWorkersAtEnd === 0 && iso2.residualWorkersAtEnd === 0,
      values: {
        iso1PeakMB: round2(memPeakIso1),
        iso2PeakMB: round2(memPeakIso2),
        ratio: round2(memPeakIso2 / memPeakIso1),
      },
    })
  }
  if (report.queueBudget) {
    checks.push({
      metric: '等待预算：排队 P95 ≤ 双并发任务执行 P95 × 4（超预算按 -2 槽位重测）',
      pass: report.queueBudget.pass,
      values: report.queueBudget,
    })
  }
  if (iso2 && iso2.overload) {
    checks.push({
      metric: `双并发突发 100 项：2 占位 + 8 等待 + 90 拒绝、队满可聊天与取消、重复 ${CONFIG.overloadRounds} 轮无残留`,
      pass: Boolean(iso2.overload.pass),
      values: { listenerDelta: iso2.overload.listenerDelta, pass: iso2.overload.pass },
    })
  }

  checks.push({
    metric: '模型与限流：双并发真实样本无新增限流或失败（需明确计费授权）',
    pass: false,
    values: {
      realSamplesRun: false,
      reason: realSamplesAuthorized ? '本离线驱动未启用真实计费样本' : '未获计费授权，按方案只报告离线结果',
    },
  })

  const offlineChecksAllPass = Boolean(iso1 && iso2) && checks.slice(0, -1).every((c) => c.pass)
  const allPass = offlineChecksAllPass && checks[checks.length - 1].pass
  return {
    offlineChecksAllPass,
    allConditionsPass: allPass,
    recommendedProductionMaxConcurrent: allPass ? 2 : 1,
    reason: allPass
      ? '全部条件（含真实样本）通过，可将生产默认并发改为 2'
      : '按方案边界保持生产默认并发 1（等待队列与取消能力保留）；未通过或未执行的条件见 checks',
    checks,
  }
}

main().catch((err) => {
  console.error('[bench] fatal error:', err)
  process.exit(1)
})
