import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const ROOT = process.cwd()
const OUT_DIR = path.join(ROOT, '.tmp', 'real-eval')
const GROUPS = Number(process.env.REAL_BENCH_GROUPS ?? 10)
const LEVELS = (process.env.REAL_BENCH_LEVELS ?? '1,2')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n >= 1)
const MAX_TURNS = Number(process.env.REAL_BENCH_MAX_TURNS ?? 6)
const TASK_TIMEOUT_MS = Number(process.env.REAL_BENCH_TASK_TIMEOUT_MS ?? 120_000)

function loadEnvKey() {
  if (process.env.SILICONFLOW_API_KEY?.trim()) return process.env.SILICONFLOW_API_KEY.trim()
  const envPath = path.join(ROOT, '.env')
  if (!fs.existsSync(envPath)) return ''
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^\s*SILICONFLOW_API_KEY\s*=\s*(.*)\s*$/.exec(line)
    if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2').trim()
  }
  return ''
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const percentile = (arr, p) => {
  if (arr.length === 0) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
const round1 = (n) => Math.round(n * 10) / 10

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => resolve(a.port))
    })
    s.on('error', reject)
  })
}

async function until(fn, what, timeoutMs = 45000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      lastErr = e
    }
    await sleep(intervalMs)
  }
  const detail =
    lastErr instanceof Error
      ? lastErr.message
      : typeof lastErr === 'string'
        ? lastErr
        : lastErr !== undefined
          ? JSON.stringify(lastErr)
          : 'falsy'
  throw new Error(`timeout waiting for ${what}: ${detail}`)
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    })
  }
  static connect(url) {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url)
      ws.addEventListener('open', () => res(new Cdp(ws)))
      ws.addEventListener('error', rej)
    })
  }
  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.id
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.pending.delete(id)
        rej(new Error(`CDP timeout: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t)
          res(v)
        },
        reject: (e) => {
          clearTimeout(t)
          rej(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expr, timeoutMs = 60000) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs)
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  close() {
    this.ws.close()
  }
}

function collectWorkerUsage(agentDir, taskId) {
  const dir = path.join(agentDir, 'workers', taskId)
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, assistantTurns: 0 }
  if (!fs.existsSync(dir)) return usage
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const msg = entry.message ?? entry
        if (msg?.role === 'assistant' && msg.usage) {
          usage.assistantTurns += 1
          usage.input += Number(msg.usage.input ?? 0)
          usage.output += Number(msg.usage.output ?? 0)
          usage.cacheRead += Number(msg.usage.cacheRead ?? 0)
          usage.cacheWrite += Number(msg.usage.cacheWrite ?? 0)
          usage.totalTokens += Number(msg.usage.totalTokens ?? (msg.usage.input ?? 0) + (msg.usage.output ?? 0))
          usage.cost += Number(msg.usage.cost?.total ?? 0)
        }
      } catch {}
    }
  }
  return usage
}

function verifySecretIsolation(userData, apiKey) {
  const agentDir = path.join(userData, 'pi-agent')
  const checks = {
    modelsJsonAbsent: !fs.existsSync(path.join(agentDir, 'models.json')),
    authJsonAbsent: !fs.existsSync(path.join(agentDir, 'auth.json')),
    mcpJsonAbsent: !fs.existsSync(path.join(agentDir, 'mcp.json')),
    appDbContainsApiKey: false,
    vaultDirPresent: fs.existsSync(path.join(userData, '.vault')),
    agentDirContainsApiKey: false,
  }
  if (apiKey.length >= 6) {
    for (const suffix of ['', '-wal', '-shm']) {
      const p = path.join(userData, `app.db${suffix}`)
      if (fs.existsSync(p) && fs.readFileSync(p).includes(apiKey)) {
        checks.appDbContainsApiKey = true
      }
    }
    const scanDir = (d) => {
      if (!fs.existsSync(d)) return
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) scanDir(full)
        else if (e.isFile() && fs.statSync(full).size < 5_000_000) {
          if (fs.readFileSync(full).includes(apiKey)) checks.agentDirContainsApiKey = true
        }
      }
    }
    scanDir(agentDir)
  }
  return checks
}

function isRateLimitText(text) {
  return /\b429\b|rate.?limit|too many requests|quota|tpm|rpm/i.test(text || '')
}

async function runConcurrencyLevel(maxConcurrent, apiKey) {
  const electronBin = require('electron')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), `synova-real-c${maxConcurrent}-`))
  const cdpPort = await freePort()
  const adminPort = await freePort()
  const extraPath = fs.existsSync('E:\\Git\\bin') ? `E:\\Git\\bin;${process.env.PATH}` : process.env.PATH
  const logPath = path.join(OUT_DIR, `real-c${maxConcurrent}-${Date.now()}.log`)
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const logStream = fs.createWriteStream(logPath)

  const child = spawn(
    electronBin,
    [
      ROOT,
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${cdpPort}`,
      '--disable-gpu',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: extraPath,
        SUPER_AGENT_MODE: 'real',
        SYNOVA_BENCH: '1',
        SYNOVA_BENCH_MAX_CONCURRENT: String(maxConcurrent),
        SYNOVA_BENCH_EXTRA_QUEUE: String(Math.max(8, GROUPS)),
        SYNOVA_BENCH_WORKER_MAX_TURNS: String(MAX_TURNS),
        SYNOVA_ADMIN_PORT: String(adminPort),
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  child.stdout?.on('data', (d) => logStream.write(d))
  child.stderr?.on('data', (d) => logStream.write(d))
  let exited = false
  child.on('exit', () => {
    exited = true
    logStream.end()
  })

  let cdp
  try {
    cdp = await until(async () => {
      if (exited) throw new Error(`Electron exited early: ${logPath}`)
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
      const page = list.find((t) => t.type === 'page' && !String(t.url).includes('admin.html'))
      return page?.webSocketDebuggerUrl ? Cdp.connect(page.webSocketDebuggerUrl) : null
    }, 'cdp page')
    await until(() => cdp.eval(`Boolean(window.api && window.synovaBench && document.querySelector('[data-test="chat-send"]'))`), 'ui ready')
    const status = await until(() => cdp.eval(`window.api.getChatStatus().then(s => s?.sessionId ? s : null)`), 'router ready')
    const sid = status.sessionId
    const bench = (op, payload) =>
      cdp.eval(`window.synovaBench.invoke(${JSON.stringify(op)}, ${JSON.stringify(payload ?? {})})`, 90000)

    await bench('reset-memory', {})
    await bench('drain-task-events', {})

    const batchStart = Date.now()
    const dispatched = []
    for (let i = 0; i < GROUPS; i++) {
      const fileName = `sample-${i}.txt`
      const expectedToken = `SYNOVA_REAL_C${maxConcurrent}_${i}_OK`
      const prompt = `在当前任务目录创建文件 ${fileName}，文件内容仅包含一行精确文本：${expectedToken}。然后立刻调用 report_result，status 设为 ok，artifacts 设为 ["${fileName}"]，summary 写一句话。`
      const r = await bench('start-tasks', { count: 1, prompt, sessionId: sid })
      assert.equal(r.accepted, 1, `task ${i} must be accepted`)
      dispatched.push({ idx: i, taskId: r.taskIds[0], fileName, expectedToken })
    }

    const ids = dispatched.map((x) => x.taskId)
    await until(
      async () => {
        const snap = await bench('tasks-snapshot', {})
        const mine = snap.tasks.filter((t) => ids.includes(t.id))
        return mine.length === GROUPS && mine.every((t) => t.status === 'done' || t.status === 'failed' || t.status === 'aborted')
      },
      `all ${GROUPS} real tasks terminal (c=${maxConcurrent})`,
      Math.max(TASK_TIMEOUT_MS * 4, Math.ceil(GROUPS / maxConcurrent) * 90_000),
      500
    )
    const batchMs = Date.now() - batchStart
    const mem = await bench('stop-memory', {})
    const events = await bench('drain-task-events', {})
    const snap = await bench('tasks-snapshot', {})
    const agentDir = path.join(userData, 'pi-agent')

    const rows = dispatched.map((d) => {
      const t = snap.tasks.find((x) => x.id === d.taskId)
      const qEv = events.find((e) => e.taskId === d.taskId && e.status === 'queued')
      const rEv = events.find((e) => e.taskId === d.taskId && e.status === 'running')
      const endEv = events.find((e) => e.taskId === d.taskId && (e.status === 'done' || e.status === 'failed' || e.status === 'aborted'))
      const filePath = path.join(userData, 'workspace', d.taskId, d.fileName)
      const artifactOk = fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').includes(d.expectedToken)
      const usage = collectWorkerUsage(agentDir, d.taskId)
      return {
        idx: d.idx,
        taskId: d.taskId,
        status: t?.status,
        artifactOk,
        turnsUsed: t?.turnsUsed ?? 0,
        queueWaitMs: qEv && rEv ? rEv.t - qEv.t : null,
        execMs: rEv && endEv ? endEv.t - rEv.t : null,
        totalMs: qEv && endEv ? endEv.t - qEv.t : null,
        rateLimited: isRateLimitText(t?.report),
        reportSnippet: String(t?.report ?? '').slice(0, 180),
        usage,
      }
    })

    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
    const security = verifySecretIsolation(userData, apiKey)
    const doneCount = rows.filter((r) => r.status === 'done' && r.artifactOk).length
    const failCount = rows.filter((r) => r.status !== 'done' || !r.artifactOk).length
    const rateLimitCount = rows.filter((r) => r.rateLimited).length
    const execTimes = rows.map((r) => r.execMs).filter((x) => typeof x === 'number')
    const queueTimes = rows.map((r) => r.queueWaitMs).filter((x) => typeof x === 'number')
    const totalUsage = rows.reduce(
      (acc, r) => ({
        input: acc.input + r.usage.input,
        output: acc.output + r.usage.output,
        totalTokens: acc.totalTokens + r.usage.totalTokens,
        cost: acc.cost + r.usage.cost,
      }),
      { input: 0, output: 0, totalTokens: 0, cost: 0 }
    )

    await bench('shutdown-workers', {})
    return {
      maxConcurrent,
      groups: GROUPS,
      batchMs,
      tasksPerMin: round1((doneCount / (batchMs / 60000))),
      doneCount,
      failCount,
      rateLimitCount,
      rateLimitInLogs: isRateLimitText(logText),
      execP50Ms: percentile(execTimes, 50),
      execP95Ms: percentile(execTimes, 95),
      queueP50Ms: percentile(queueTimes, 50),
      queueP95Ms: percentile(queueTimes, 95),
      peakMem: mem,
      totalUsage,
      security,
      rows,
      logPath,
    }
  } finally {
    cdp?.close()
    try {
      if (!exited) child.kill()
    } catch {}
    await sleep(1000)
    try {
      fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
  }
}

async function main() {
  const apiKey = loadEnvKey()
  assert.ok(apiKey, 'SILICONFLOW_API_KEY not found in env or .env')
  assert.ok(LEVELS.length > 0, 'REAL_BENCH_LEVELS must contain positive integers')
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const results = []
  for (const level of LEVELS) {
    const res = await runConcurrencyLevel(level, apiKey)
    results.push(res)
    console.log(
      `[real-bench] c=${level}: done=${res.doneCount}/${GROUPS} fail=${res.failCount} rateLimit=${res.rateLimitCount} batchMs=${res.batchMs} tasks/min=${res.tasksPerMin} execP50=${res.execP50Ms}ms peakTotalMB=${round1(res.peakMem.peakTotalMB)} peakWorkerMB=${round1(res.peakMem.peakWorkerMB)} tokens=${res.totalUsage.totalTokens}`
    )
  }

  const base = results.find((r) => r.maxConcurrent === 1) ?? results[0]
  const c2 = results.find((r) => r.maxConcurrent === 2)
  const curve = results.map((r, i) => {
    const prev = i > 0 ? results[i - 1] : null
    const sortedExec = r.rows.map((x) => x.execMs).filter((x) => typeof x === 'number').sort((a, b) => a - b)
    const medianExecMs = percentile(sortedExec, 50)
    const estWaveMs = Math.ceil(GROUPS / r.maxConcurrent) * (medianExecMs + 1200)
    return {
      maxConcurrent: r.maxConcurrent,
      done: `${r.doneCount}/${GROUPS}`,
      failCount: r.failCount,
      rateLimitCount: r.rateLimitCount,
      rateLimitInLogs: r.rateLimitInLogs,
      batchMs: r.batchMs,
      tasksPerMin: r.tasksPerMin,
      execP50Ms: r.execP50Ms,
      execP95Ms: r.execP95Ms,
      queueP95Ms: r.queueP95Ms,
      peakTotalMB: round1(r.peakMem.peakTotalMB),
      peakWorkerMB: round1(r.peakMem.peakWorkerMB),
      marginalWorkerMB: prev ? round1(r.peakMem.peakWorkerMB - prev.peakMem.peakWorkerMB) : round1(r.peakMem.peakWorkerMB),
      speedupVsBase: base.tasksPerMin > 0 ? round1(r.tasksPerMin / base.tasksPerMin) : 0,
      estTasksPerMinFromMedian: round1(GROUPS / (estWaveMs / 60000)),
      totalTokens: r.totalUsage.totalTokens,
      cleanSecrets:
        r.security.modelsJsonAbsent &&
        r.security.authJsonAbsent &&
        !r.security.appDbContainsApiKey &&
        !r.security.agentDirContainsApiKey,
    }
  })

  const gainPct =
    base && c2 && base.tasksPerMin > 0 ? round1(((c2.tasksPerMin - base.tasksPerMin) / base.tasksPerMin) * 100) : 0
  const memRatio =
    base && c2 && base.peakMem.peakTotalMB > 0 ? round1(c2.peakMem.peakTotalMB / base.peakMem.peakTotalMB) : 0
  const passDual = Boolean(
    c2 &&
      c2.failCount === 0 &&
      c2.rateLimitCount === 0 &&
      !c2.rateLimitInLogs &&
      c2.security.modelsJsonAbsent &&
      c2.security.authJsonAbsent &&
      !c2.security.appDbContainsApiKey &&
      !c2.security.agentDirContainsApiKey
  )

  const report = {
    timestamp: new Date().toISOString(),
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    groups: GROUPS,
    levels: LEVELS,
    curve,
    results,
    comparison: {
      throughputGainPct: gainPct,
      peakMemRatio: memRatio,
      passDualConcurrencyGate: passDual,
      recommendedProductionMaxConcurrent: passDual && gainPct >= 20 && memRatio <= 1.5 ? 2 : 1,
    },
  }
  const outFile = path.join(OUT_DIR, `concurrency-real-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
  console.log('[real-bench] curve:', JSON.stringify(curve))
  console.log(`[real-bench] report: ${outFile}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
