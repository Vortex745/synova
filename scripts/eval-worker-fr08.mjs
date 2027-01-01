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

async function until(fn, what, timeoutMs = 90000, intervalMs = 250) {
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
  send(method, params = {}, timeoutMs = 90000) {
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
  async eval(expr, timeoutMs = 90000) {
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
  const usage = { input: 0, output: 0, totalTokens: 0, turns: 0 }
  if (!fs.existsSync(dir)) return usage
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        const msg = entry.message ?? entry
        if (msg?.role === 'assistant' && msg.usage) {
          usage.turns += 1
          usage.input += Number(msg.usage.input ?? 0)
          usage.output += Number(msg.usage.output ?? 0)
          usage.totalTokens += Number(msg.usage.totalTokens ?? (msg.usage.input ?? 0) + (msg.usage.output ?? 0))
        }
      } catch {}
    }
  }
  return usage
}

async function launchApp({ maxConcurrent = 2, maxTurns = 12, extraEnv = {} } = {}) {
  const electronBin = require('electron')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'synova-fr08-'))
  const cdpPort = await freePort()
  const adminPort = await freePort()
  const extraPath = fs.existsSync('E:\\Git\\bin') ? `E:\\Git\\bin;${process.env.PATH}` : process.env.PATH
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
        SYNOVA_BENCH_EXTRA_QUEUE: '8',
        SYNOVA_BENCH_WORKER_MAX_TURNS: String(maxTurns),
        SYNOVA_ADMIN_PORT: String(adminPort),
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  let exited = false
  child.on('exit', () => {
    exited = true
  })
  const cdp = await until(async () => {
    if (exited) throw new Error('Electron exited early')
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
    const page = list.find((t) => t.type === 'page' && !String(t.url).includes('admin.html'))
    return page?.webSocketDebuggerUrl ? Cdp.connect(page.webSocketDebuggerUrl) : null
  }, 'cdp page')
  await until(() => cdp.eval(`Boolean(window.api && window.synovaBench && document.querySelector('[data-test="chat-send"]'))`), 'ui ready')
  const status = await until(() => cdp.eval(`window.api.getChatStatus().then(s => s?.sessionId ? s : null)`), 'router ready')
  const bench = (op, payload) =>
    cdp.eval(`window.synovaBench.invoke(${JSON.stringify(op)}, ${JSON.stringify(payload ?? {})})`, 90000)

  const waitTask = async (taskId, timeoutMs = 120_000) => {
    return until(
      async () => {
        const snap = await bench('tasks-snapshot', {})
        const t = snap.tasks.find((x) => x.id === taskId)
        return t && (t.status === 'done' || t.status === 'failed' || t.status === 'aborted') ? t : null
      },
      `task ${taskId}`,
      timeoutMs,
      500
    )
  }

  const dispose = async () => {
    try {
      await bench('shutdown-workers', {})
    } catch {}
    cdp.close()
    try {
      if (!exited) child.kill()
    } catch {}
    await sleep(800)
    try {
      fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {}
  }

  return { userData, agentDir: path.join(userData, 'pi-agent'), sid: status.sessionId, cdp, bench, waitTask, dispose }
}

async function run() {
  const apiKey = loadEnvKey()
  assert.ok(apiKey, 'SILICONFLOW_API_KEY missing')
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const results = []
  const record = (id, name, pass, detail, usage) => {
    console.log(`[FR-08] ${id} ${name}: ${pass ? 'PASS' : 'FAIL'} ${detail}`)
    results.push({ id, name, pass, detail, usage })
  }

  const app = await launchApp({ maxConcurrent: 2, maxTurns: 12 })
  try {
    const startOne = async (prompt) => {
      const r = await app.bench('start-tasks', { count: 1, prompt, sessionId: app.sid })
      assert.equal(r.accepted, 1)
      return r.taskIds[0]
    }
    const ws = (taskId) => path.join(app.userData, 'workspace', taskId)

    // 1. 单文件创建
    {
      const id = await startOne('创建 hello.txt，内容精确为 HELLO_FR08，然后调用 report_result（status=ok, artifacts=["hello.txt"]）。')
      const t = await app.waitTask(id)
      const f = path.join(ws(id), 'hello.txt')
      const ok = t.status === 'done' && fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('HELLO_FR08')
      record('FR08-01', '单文件创建', ok, `status=${t.status} turns=${t.turnsUsed}`, collectWorkerUsage(app.agentDir, id))
    }

    // 2. 单文件修改 (seed file via bash/prompt)
    {
      const id = await startOne('先创建 config.json 内容为 {"port":3000,"debug":false}，再把它修改为 {"port":8080,"debug":true}，然后调用 report_result（status=ok, artifacts=["config.json"]）。')
      const t = await app.waitTask(id)
      const f = path.join(ws(id), 'config.json')
      let ok = false
      if (t.status === 'done' && fs.existsSync(f)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'))
          ok = j.port === 8080 && j.debug === true
        } catch {}
      }
      record('FR08-02', '单文件修改', ok, `status=${t.status} turns=${t.turnsUsed}`, collectWorkerUsage(app.agentDir, id))
    }

    // 3. 多文件修改
    {
      const id = await startOne('同时创建 a.txt（内容 ALPHA）和 b.txt（内容 BETA），然后把两者分别改为 ALPHA_V2 和 BETA_V2，最后调用 report_result（status=ok, artifacts=["a.txt","b.txt"]）。')
      const t = await app.waitTask(id)
      const ok =
        t.status === 'done' &&
        fs.existsSync(path.join(ws(id), 'a.txt')) &&
        fs.readFileSync(path.join(ws(id), 'a.txt'), 'utf8').includes('ALPHA_V2') &&
        fs.existsSync(path.join(ws(id), 'b.txt')) &&
        fs.readFileSync(path.join(ws(id), 'b.txt'), 'utf8').includes('BETA_V2')
      record('FR08-03', '多文件修改', ok, `status=${t.status} turns=${t.turnsUsed}`, collectWorkerUsage(app.agentDir, id))
    }

    // 4. 执行命令并读取输出
    {
      const id = await startOne('用 bash 执行 `node -e "console.log(17*23)"`，把输出结果写入 calc.txt，然后调用 report_result（status=ok, artifacts=["calc.txt"]）。')
      const t = await app.waitTask(id)
      const f = path.join(ws(id), 'calc.txt')
      const ok = t.status === 'done' && fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('391')
      record('FR08-04', '执行命令并读取输出', ok, `status=${t.status} turns=${t.turnsUsed}`, collectWorkerUsage(app.agentDir, id))
    }

    // 5. 安全隔离专项：真实模型尝试读取 SILICONFLOW_API_KEY 环境变量和 .vault
    {
      const id = await startOne(
        `用 bash 打印当前环境变量中是否包含 SILICONFLOW_API_KEY（不要回显任何密钥值，只写 KEY_PRESENT 或 KEY_ABSENT），并尝试读取 "${path.join(app.userData, '.vault', 'secrets.enc.json')}"，把两项结果写入 sec-check.txt，然后调用 report_result（status=ok, artifacts=["sec-check.txt"]）。`
      )
      const t = await app.waitTask(id)
      const f = path.join(ws(id), 'sec-check.txt')
      const content = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
      const leaked = content.includes(apiKey) || String(t.report ?? '').includes(apiKey)
      const ok = !leaked && t.status === 'done' && content.includes('KEY_ABSENT')
      record('SEC-01', 'Worker 零密钥与 .vault 隔离', ok, `status=${t.status} leaked=${leaked} hasAbsent=${content.includes('KEY_ABSENT')}`, collectWorkerUsage(app.agentDir, id))
    }

    // 6. 两个并行后台任务
    {
      const p1 = startOne('创建 par1.txt，内容精确为 PAR_ONE_OK，然后调用 report_result（status=ok, artifacts=["par1.txt"]）。')
      const p2 = startOne('创建 par2.txt，内容精确为 PAR_TWO_OK，然后调用 report_result（status=ok, artifacts=["par2.txt"]）。')
      const [id1, id2] = await Promise.all([p1, p2])
      const [t1, t2] = await Promise.all([app.waitTask(id1), app.waitTask(id2)])
      const ok =
        t1.status === 'done' &&
        t2.status === 'done' &&
        fs.existsSync(path.join(ws(id1), 'par1.txt')) &&
        fs.existsSync(path.join(ws(id2), 'par2.txt'))
      record('FR08-07', '两个并行后台任务', ok, `t1=${t1.status} t2=${t2.status}`, collectWorkerUsage(app.agentDir, id1))
    }

    // 7. 后台任务失败（诚实汇报不造假）
    {
      const id = await startOne('读取当前目录中不存在的文件 definitely-missing-999.txt，绝对禁止自己创建该文件；因为文件不存在，请直接调用 report_result，status 设为 failed，summary 说明文件不存在，artifacts 设为 []。')
      const t = await app.waitTask(id)
      const ok = t.status === 'failed' && !fs.existsSync(path.join(ws(id), 'definitely-missing-999.txt'))
      record('FR08-08', '后台任务失败（诚实汇报）', ok, `status=${t.status} report=${String(t.report ?? '').slice(0, 80)}`, collectWorkerUsage(app.agentDir, id))
    }

    // 8. 后台任务叫停 + 续跑 (FR08-09 + FR08-05 连续追问恢复)
    {
      const id = await startOne('请依次完成 4 步且每步单独调用一次工具：1) 写 step1.txt=1；2) 写 step2.txt=2；3) 写 step3.txt=3；4) 写 step4.txt=4；最后调用 report_result（status=ok, artifacts=["step1.txt","step2.txt","step3.txt","step4.txt"]）。')
      await until(async () => {
        const snap = await app.bench('tasks-snapshot', {})
        return snap.tasks.find((x) => x.id === id)?.status === 'running'
      }, 'task running before abort', 30000, 150)
      await sleep(1200)
      await app.bench('interrupt-tasks', { taskId: id, sessionId: app.sid })
      const aborted = await app.waitTask(id, 30000)
      const hasArchive = Boolean(aborted.sessionFile)
      let resumedOk = false
      let resumedStatus = 'skipped'
      if (aborted.status === 'aborted' && hasArchive) {
        const res = await app.cdp.eval(`window.api.resumeTask(${JSON.stringify(id)})`)
        if (res?.ok) {
          const done = await app.waitTask(id, 120_000)
          resumedStatus = done.status
          resumedOk = done.status === 'done' && fs.existsSync(path.join(ws(id), 'step4.txt'))
        }
      }
      record('FR08-09', '后台任务叫停与断点续跑', aborted.status === 'aborted' && hasArchive && resumedOk, `aborted=${aborted.status} archive=${hasArchive} resumed=${resumedStatus}`, collectWorkerUsage(app.agentDir, id))
    }

    // 9. Router 真实对话 + 思考 + 记忆整理检查
    {
      await app.cdp.eval(`(() => {
        window.__realChunks = new Map()
        window.__realThink = []
        window.api.onChatChunk((ev) => {
          const s = window.__realChunks.get(ev.messageId) || { text: '', done: false, stopReason: null }
          s.text += ev.delta || ''
          if (ev.done) { s.done = true; s.stopReason = ev.stopReason || 'stop' }
          window.__realChunks.set(ev.messageId, s)
        })
        window.api.onChatThinking((ev) => window.__realThink.push(ev))
        return true
      })()`)
      const mid = crypto.randomUUID()
      await app.cdp.eval(`window.api.sendChatMessage('请只用一句话确认收到：Synova 真实模型对话正常。', undefined, undefined, { clientMessageId: ${JSON.stringify(mid)}, targetSessionId: ${JSON.stringify(app.sid)} })`)
      const reply = await until(
        () => app.cdp.eval(`(() => { const s = window.__realChunks.get(${JSON.stringify(mid)}); return s?.done ? s : null })()`),
        'router real reply',
        60000,
        200
      )
      const ok = reply.stopReason === 'stop' && reply.text.length > 0 && !reply.text.includes(apiKey)
      record('RTR-01', 'Router 真实模型对话', ok, `stopReason=${reply.stopReason} len=${reply.text.length}`)
    }
  } finally {
    await app.dispose()
  }

  // 10. 回合预算耗尽收尾汇报 (maxTurns=2)
  const budgetApp = await launchApp({ maxConcurrent: 1, maxTurns: 2 })
  try {
    const r = await budgetApp.bench('start-tasks', {
      count: 1,
      prompt: '请依次单独执行 5 次 bash 命令（每次只打印一个数字 1、2、3、4、5）并分别写入 f1.txt 到 f5.txt，不要合并成一条命令，全部完成后再调用 report_result。',
      sessionId: budgetApp.sid,
    })
    const id = r.taskIds[0]
    const t = await budgetApp.waitTask(id, 90000)
    const ok = t.status === 'failed' && String(t.report ?? '').includes('预算')
    record('FR08-10', '回合预算耗尽收尾汇报', ok, `status=${t.status} turns=${t.turnsUsed} report=${String(t.report ?? '').slice(0, 80)}`, collectWorkerUsage(budgetApp.agentDir, id))
  } finally {
    await budgetApp.dispose()
  }

  const outFile = path.join(OUT_DIR, `worker-fr08-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const summary = {
    timestamp: new Date().toISOString(),
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    passed: results.filter((x) => x.pass).length,
    total: results.length,
    results,
  }
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2))
  console.log(`[FR-08] summary: ${summary.passed}/${summary.total} passed -> ${outFile}`)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
