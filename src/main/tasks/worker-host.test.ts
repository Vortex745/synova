import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, vi } from 'vitest'
import type { SandboxMode } from '../../shared/protocol.ts'
import type { ApprovalRequester } from '../sandbox/approval-broker.ts'
import { createApprovalBroker } from '../sandbox/approval-broker.ts'
import { createModelProxy } from '../secrets/model-proxy.ts'
import {
  createWorkerHost,
  resolveWorkerApprovalDecision,
  type WorkerChildHandle,
  type WorkerForker,
} from './worker-host.ts'
import type { RunWorkerOptions } from './worker.ts'

const FIXTURE = join(import.meta.dirname, '__fixtures__', 'worker-host-fixture.mjs')

const tempDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'worker-host-test-'))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

function nodeForker(scenario: string, onSpawn?: (pid: number) => void): WorkerForker {
  return () => {
    const child = fork(FIXTURE, [], {
      env: { ...process.env, FIXTURE_SCENARIO: scenario },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    if (child.pid) onSpawn?.(child.pid)
    return {
      postMessage: (msg) => {
        if (child.connected) child.send(msg)
      },
      onMessage: (handler) => {
        child.on('message', (msg) => handler(msg))
      },
      onExit: (handler) => {
        child.on('exit', (code) => handler(code))
      },
      kill: () => {
        child.kill('SIGKILL')
      },
    } satisfies WorkerChildHandle
  }
}

function baseRunOptions(dir: string, overrides?: Partial<RunWorkerOptions>): RunWorkerOptions {
  return {
    taskId: 'task-host-1',
    taskTitle: 'Host 测试任务',
    prompt: '写一个 probe.js',
    mode: 'fake',
    workspaceRoot: join(dir, 'workspace'),
    agentDir: join(dir, 'pi-agent'),
    sessionId: 'sess-host',
    source: 'desktop',
    ...overrides,
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('worker-host process isolation and lifecycle', () => {
  it('resolves only after child exit (not merely on final message), with progress, activity and notices', async () => {
    const dir = makeTempDir()
    let spawned = 0
    const events: string[] = []
    const turns: number[] = []
    let releaseExit: (() => void) | undefined
    let brokerCallCount = 0
    const host = createWorkerHost({
      forkProcess: nodeForker('exit-after-final-gate', () => {
        spawned += 1
      }),
      requestApproval: async () => {
        if (brokerCallCount === 0) {
          brokerCallCount += 1
          return 'allow'
        }
        return new Promise<'allow'>((resolve) => {
          releaseExit = () => resolve('allow')
        })
      },
      readyTimeoutMs: 3000,
      cleanupTimeoutMs: 3000,
    })
    const run = host.runWorker(
      baseRunOptions(dir, {
        onStart: () => events.push('started'),
        onTurnProgress: ({ turnsUsed, sessionFile }) => {
          events.push(`progress:${sessionFile}`)
          turns.push(turnsUsed)
        },
        onActivity: (a) => events.push(`activity:${a.label}`),
        onNotice: (n) => events.push(`notice:${n.kind}`),
      })
    )
    let settledEarly = false
    void run.then(() => {
      settledEarly = true
    })
    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const tick = (): void => {
        if (releaseExit && host.activeProcessCount() === 1) resolve()
        else if (Date.now() - start > 10000) reject(new Error('timeout waiting for exit gate approval request'))
        else setTimeout(tick, 10)
      }
      tick()
    })
    assert.equal(settledEarly, false, 'promise must not settle while final already sent but child still alive')
    assert.equal(host.activeProcessCount(), 1)
    assert.deepEqual(
      events,
      ['started', 'progress:session.jsonl', 'activity:write a.js', 'notice:extension-warning'],
      'progress/activity/notice all delivered before final gate'
    )
    releaseExit!()
    const outcome = await run
    assert.equal(outcome.status, 'done')
    assert.equal(outcome.report, 'normal done report')
    assert.equal(spawned, 1)
    assert.deepEqual(turns, [3])
    assert.equal(host.activeProcessCount(), 0, 'no active process left after exit')
  })

  it('fails cleanly without running when ready handshake times out or process exits before start', async () => {
    const dir = makeTempDir()
    for (const scenario of ['silent-hang', 'init-crash', 'init-timeout']) {
      const onStart = vi.fn<() => void>()
      const host = createWorkerHost({
        forkProcess: nodeForker(scenario),
        readyTimeoutMs: 200,
        startTimeoutMs: 200,
        cleanupTimeoutMs: 300,
      })
      const outcome = await host.runWorker(baseRunOptions(dir, { taskId: `pre-${scenario}`, onStart }))
      assert.equal(outcome.status, 'failed', `${scenario} must fail`)
      assert.equal(onStart.mock.calls.length, 0, `${scenario} must never emit running`)
      assert.equal(host.activeProcessCount(), 0)
    }
  })

  it('marks interrupted after start crash without final, keeps written file, and never retries automatically', async () => {
    const dir = makeTempDir()
    let spawns = 0
    const host = createWorkerHost({
      forkProcess: nodeForker('crash-after-start', () => {
        spawns += 1
      }),
      readyTimeoutMs: 3000,
      cleanupTimeoutMs: 1000,
    })
    const starts: number[] = []
    const outcome = await host.runWorker(
      baseRunOptions(dir, {
        taskId: 'task-crash-mid',
        onStart: () => starts.push(Date.now()),
      })
    )
    assert.equal(outcome.status, 'interrupted')
    assert.match(outcome.report ?? '', /未收到最终结果/)
    assert.equal(spawns, 1, 'must not auto-retry after partial file writes')
    assert.equal(starts.length, 1)
    const partial = join(dir, 'workspace', 'task-crash-mid', 'partial.txt')
    assert.equal(existsSync(partial), true)
    assert.equal(readFileSync(partial, 'utf8'), 'already written before crash')
    assert.equal(host.activeProcessCount(), 0)
  })

  it('routes approvals to main: live sandbox mode changes apply within one child, IM timeout applied, automation denied', async () => {
    const dir = makeTempDir()
    let mode: SandboxMode = 'full-access'
    const brokerCalls: Array<{ sessionId?: string; source?: string; timeoutMs?: number }> = []
    const broker: ApprovalRequester = async (req) => {
      brokerCalls.push({ sessionId: req.sessionId, source: req.source, timeoutMs: req.timeoutMs })
      if (req.taskId === 'ap-2') mode = 'full-access'
      return 'deny'
    }
    const host = createWorkerHost({
      forkProcess: nodeForker('approval-dynamic'),
      getSandboxMode: () => mode,
      requestApproval: broker,
      getImApprovalTimeoutMs: () => 12_345,
      readyTimeoutMs: 3000,
      cleanupTimeoutMs: 1000,
    })
    const first = await host.runWorker(baseRunOptions(dir, { taskId: 'ap-1', source: 'wechat' }))
    assert.equal(first.status, 'done')
    assert.equal(first.report, 'd1=allow,d2=allow')

    const host2 = createWorkerHost({
      forkProcess: nodeForker('approval-dynamic'),
      getSandboxMode: () => mode,
      requestApproval: broker,
      getImApprovalTimeoutMs: () => 12_345,
      readyTimeoutMs: 3000,
      cleanupTimeoutMs: 1000,
    })
    mode = 'review'
    const p2 = host2.runWorker(baseRunOptions(dir, { taskId: 'ap-2', source: 'wechat', sessionId: 'sess-im' }))
    const second = await p2
    assert.equal(second.report, 'd1=deny,d2=allow', 'mode read live per request rather than fixed at spawn')
    assert.deepEqual(brokerCalls[0], { sessionId: 'sess-im', source: 'wechat', timeoutMs: 12_345 })
  })

  it('automation ask under review is denied without broker; desktop ask calls broker without IM timeout', async () => {
    const dir = makeTempDir()
    const broker = vi.fn<ApprovalRequester>(async () => 'allow')
    const host = createWorkerHost({
      forkProcess: nodeForker('approval-flow'),
      getSandboxMode: () => 'review',
      requestApproval: broker,
      getImApprovalTimeoutMs: () => 5000,
    })
    const autoOutcome = await host.runWorker(baseRunOptions(dir, { taskId: 'auto-deny', source: 'automation' }))
    assert.equal(autoOutcome.report, 'decision=deny')
    assert.equal(broker.mock.calls.length, 0, 'automation never reaches interactive approval box')

    const deskOutcome = await host.runWorker(
      baseRunOptions(dir, { taskId: 'desk-ask', source: 'desktop', sessionId: 'sess-d' })
    )
    assert.equal(deskOutcome.report, 'decision=allow')
    assert.equal(broker.mock.calls.length, 1)
    expectCallFields(broker.mock.calls[0]![0], 'sess-d', 'desktop', undefined)
  })

  it('aborts pending broker approvals when child exits during approval (no orphan pending approvals)', async () => {
    const dir = makeTempDir()
    const broker = createApprovalBroker()
    const host = createWorkerHost({
      forkProcess: nodeForker('crash-during-approval'),
      getSandboxMode: () => 'review',
      requestApproval: broker.requestApproval,
      getImApprovalTimeoutMs: () => 60_000,
    })
    const outcome = await host.runWorker(baseRunOptions(dir, { taskId: 'crash-approval', sessionId: 'sess-x' }))
    assert.equal(outcome.status, 'interrupted')
    assert.equal(broker.listPending('sess-x').length, 0, 'child exit must abort pending approvals')
    assert.equal(host.activeProcessCount(), 0)
  })

  it('cancel aborts child cleanly or force-kills non-responsive child after cleanup timeout on exit', async () => {
    const dir = makeTempDir()
    const cleanController = new AbortController()
    const hostClean = createWorkerHost({
      forkProcess: nodeForker('cancel-clean'),
      cleanupTimeoutMs: 1000,
    })
    const p1 = hostClean.runWorker(baseRunOptions(dir, { signal: cleanController.signal }))
    await new Promise((r) => setTimeout(r, 100))
    cleanController.abort()
    const o1 = await p1
    assert.equal(o1.status, 'aborted')
    assert.equal(hostClean.activeProcessCount(), 0)

    const pids: number[] = []
    const ignoreController = new AbortController()
    const hostIgnore = createWorkerHost({
      forkProcess: nodeForker('cancel-ignore', (pid) => pids.push(pid)),
      cleanupTimeoutMs: 150,
    })
    const p2 = hostIgnore.runWorker(baseRunOptions(dir, { signal: ignoreController.signal }))
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(hostIgnore.activeProcessCount(), 1)
    ignoreController.abort()
    const o2 = await p2
    assert.equal(o2.status, 'aborted')
    assert.equal(hostIgnore.activeProcessCount(), 0, 'slot released only on exit event')
    if (pids[0]) assert.equal(isPidAlive(pids[0]), false, 'force-killed child process is really gone')
  })

  it('shutdown cancels and waits for all active processes to exit and refuses new runs', async () => {
    const dir = makeTempDir()
    const host = createWorkerHost({
      forkProcess: nodeForker('shutdown-active'),
      cleanupTimeoutMs: 120,
    })
    const p1 = host.runWorker(baseRunOptions(dir, { taskId: 'sd-1' }))
    const p2 = host.runWorker(baseRunOptions(dir, { taskId: 'sd-2' }))
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(host.activeProcessCount(), 2)
    await host.shutdown()
    await Promise.all([p1, p2])
    assert.equal(host.activeProcessCount(), 0, 'all worker processes exited before shutdown resolved')
    const late = await host.runWorker(baseRunOptions(dir, { taskId: 'sd-late' }))
    assert.equal(late.status, 'failed')
    assert.equal(host.activeProcessCount(), 0)
  })

  it('survives malformed child messages without crashing or producing bogus events', async () => {
    const dir = makeTempDir()
    const turns: number[] = []
    const host = createWorkerHost({
      forkProcess: nodeForker('malformed-then-normal'),
    })
    const outcome = await host.runWorker(baseRunOptions(dir, { onTurnProgress: (p) => turns.push(p.turnsUsed) }))
    assert.equal(outcome.status, 'done')
    assert.deepEqual(turns, [3], 'only valid progress message processed')
  })
})

function expectCallFields(
  req: { sessionId?: string; source?: string; timeoutMs?: number },
  sessionId: string,
  source: string,
  timeoutMs: number | undefined
): void {
  assert.equal(req.sessionId, sessionId)
  assert.equal(req.source, source)
  assert.equal(req.timeoutMs, timeoutMs)
}

describe('resolveWorkerApprovalDecision priority', () => {
  const baseReq = {
    taskId: 't1',
    taskTitle: 'T',
    toolName: 'bash',
    risk: 'high' as const,
    summary: 's',
    commandOrPath: 'c',
    reason: 'r',
  }

  it('hard deny wins even in full-access and never calls broker', async () => {
    const broker = vi.fn<ApprovalRequester>(async () => 'allow')
    const d = await resolveWorkerApprovalDecision({
      policy: { verdict: 'deny', reason: 'hard' },
      sandboxMode: 'full-access',
      source: 'desktop',
      imTimeoutMs: 1000,
      broker,
      request: baseReq,
    })
    assert.equal(d, 'deny')
    assert.equal(broker.mock.calls.length, 0)
  })

  it('automation deny applies only in review mode; full-access auto-allows', async () => {
    const broker = vi.fn<ApprovalRequester>(async () => 'allow')
    assert.equal(
      await resolveWorkerApprovalDecision({
        policy: {
          verdict: 'ask',
          risk: 'high',
          category: 'write-outside-workspace',
          summary: 's',
          commandOrPath: 'c',
          reason: 'r',
        },
        sandboxMode: 'review',
        source: 'automation',
        imTimeoutMs: 1000,
        broker,
        request: baseReq,
      }),
      'deny'
    )
    assert.equal(
      await resolveWorkerApprovalDecision({
        policy: {
          verdict: 'ask',
          risk: 'high',
          category: 'write-outside-workspace',
          summary: 's',
          commandOrPath: 'c',
          reason: 'r',
        },
        sandboxMode: 'full-access',
        source: 'automation',
        imTimeoutMs: 1000,
        broker,
        request: baseReq,
      }),
      'allow'
    )
    assert.equal(broker.mock.calls.length, 0)
  })

  it('issues an ephemeral proxy token instead of real apiKey, revokes it on exit, and hard-denies vaultDir even in full-access', async () => {
    const dir = makeTempDir()
    const vaultDir = join(dir, '.vault')
    const proxy = createModelProxy()
    await proxy.start()
    try {
      let capturedStart: { proxyModel?: { apiKey: string; baseUrl: string }; vaultDir?: string } | undefined
      let exitCb: ((code: number | null) => void) | undefined
      let msgCb: ((raw: unknown) => void) | undefined
      const fakeFork: WorkerForker = () => ({
        postMessage: (msg) => {
          if (msg.type === 'start') {
            capturedStart = msg.payload
            msgCb?.({ type: 'started' })
            msgCb?.({
              type: 'approval-request',
              requestId: 'vault-req',
              toolName: 'read',
              risk: 'high',
              summary: 'read vault',
              commandOrPath: join(vaultDir, 'secrets.enc.json'),
              reason: 'vault',
              input: { path: join(vaultDir, 'secrets.enc.json') },
            })
            return
          }
          if (msg.type === 'approval-decision' && msg.requestId === 'vault-req') {
            assert.equal(msg.decision, 'deny', 'vaultDir must stay denied even in full-access mode')
            msgCb?.({ type: 'final', outcome: { status: 'done', report: 'ok' } })
            exitCb?.(0)
          }
        },
        onMessage: (handler) => {
          msgCb = handler
          queueMicrotask(() => handler({ type: 'ready' }))
        },
        onExit: (handler) => {
          exitCb = handler
        },
        kill: () => {
          exitCb?.(1)
        },
      })

      const host = createWorkerHost({
        forkProcess: fakeFork,
        vaultDir,
        modelProxy: proxy,
        getSandboxMode: () => 'full-access',
        getWorkerModelConfig: () => ({
          providerId: 'synova-worker',
          providerName: 'Synova Worker',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-never-send-to-worker',
          modelId: 'm-1',
          modelName: 'm-1',
          supportsVision: false,
          contextWindow: 131072,
          maxTokens: 4096,
        }),
      })

      const outcome = await host.runWorker(baseRunOptions(dir, { taskId: 'sec-1', mode: 'real' }))
      assert.equal(outcome.status, 'done')
      assert.ok(capturedStart?.proxyModel)
      assert.equal(capturedStart?.vaultDir, vaultDir)
      assert.notEqual(capturedStart?.proxyModel.apiKey, 'sk-never-send-to-worker')
      assert.ok(capturedStart?.proxyModel.baseUrl.startsWith('http://127.0.0.1:'))
      assert.equal(proxy.activeLeaseCount(), 0, 'lease must be revoked on child exit')
    } finally {
      await proxy.close()
    }
  })
})
