import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const scenario = process.env.FIXTURE_SCENARIO || 'normal'

const post = (msg) => {
  if (typeof process.send === 'function') process.send(msg)
}

const keepAlive = () => {
  const t = setInterval(() => {}, 500)
  t.ref()
}

if (scenario !== 'silent-hang') {
  post({ type: 'ready' })
} else {
  keepAlive()
}

let started = false
process.on('message', (raw) => {
  if (!raw || typeof raw !== 'object') return
  if (raw.type === 'cancel') {
    if (scenario === 'cancel-clean') {
      setTimeout(() => process.exit(0), 20)
    }
    return
  }
  if (raw.type === 'approval-decision') {
    if (scenario === 'exit-after-final-gate') {
      if (raw.requestId === 'req-send-final') {
        post({
          type: 'final',
          outcome: { status: 'done', report: 'normal done report' },
        })
        post({
          type: 'approval-request',
          requestId: 'req-allow-exit',
          toolName: 'bash',
          risk: 'high',
          summary: 'exit gate',
          commandOrPath: 'rm -rf ../outside.txt',
          reason: 'hold exit until test releases',
          input: { command: 'rm -rf ../outside.txt' },
        })
      } else if (raw.requestId === 'req-allow-exit') {
        process.exit(0)
      }
      return
    }
    if (scenario === 'approval-flow') {
      post({
        type: 'final',
        outcome: { status: raw.decision === 'allow' ? 'done' : 'failed', report: `decision=${raw.decision}` },
      })
      setTimeout(() => process.exit(0), 10)
      return
    }
    if (scenario === 'approval-dynamic') {
      if (raw.requestId === 'req-1') {
        globalThis.__d1 = raw.decision
        post({
          type: 'approval-request',
          requestId: 'req-2',
          toolName: 'bash',
          risk: 'high',
          summary: '第二次越界',
          commandOrPath: 'rm -rf ../outside.txt',
          reason: '动态权限测试',
          input: { command: 'rm -rf ../outside.txt' },
        })
      } else if (raw.requestId === 'req-2') {
        post({
          type: 'final',
          outcome: {
            status: 'done',
            report: `d1=${globalThis.__d1},d2=${raw.decision}`,
          },
        })
        setTimeout(() => process.exit(0), 10)
      }
    }
    return
  }
  if (raw.type !== 'start' || started) return
  started = true
  const payload = raw.payload

  if (scenario === 'init-crash') {
    process.exit(2)
    return
  }
  if (scenario === 'init-timeout') {
    keepAlive()
    return
  }
  if (scenario === 'malformed-then-normal') {
    post(null)
    post(42)
    post('garbage')
    post({ type: 'progress', turnsUsed: 'not-a-number' })
    post({ type: 'unknown-type' })
  }

  post({ type: 'started' })

  if (scenario === 'exit-after-final-gate') {
    post({ type: 'progress', turnsUsed: 3, sessionFile: 'session.jsonl' })
    post({ type: 'activity', kind: 'tool', label: 'write a.js' })
    post({ type: 'notice', kind: 'extension-warning', message: '技能警告示例' })
    keepAlive()
    post({
      type: 'approval-request',
      requestId: 'req-send-final',
      toolName: 'bash',
      risk: 'high',
      summary: 'send final gate',
      commandOrPath: 'rm -rf ../outside.txt',
      reason: 'send final after main acks',
      input: { command: 'rm -rf ../outside.txt' },
    })
    return
  }

  if (scenario === 'malformed-then-normal') {
    post({ type: 'progress', turnsUsed: 3, sessionFile: 'session.jsonl' })
    setTimeout(() => {
      post({ type: 'final', outcome: { status: 'done', report: 'normal done report' } })
      setTimeout(() => process.exit(0), 20)
    }, 20)
    return
  }

  if (scenario === 'crash-after-start') {
    const dir = join(payload.workspaceRoot, payload.taskId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'partial.txt'), 'already written before crash')
    setTimeout(() => process.exit(5), 20)
    return
  }

  if (scenario === 'approval-flow') {
    post({
      type: 'approval-request',
      requestId: 'req-1',
      toolName: 'bash',
      risk: 'high',
      summary: '越界删除',
      commandOrPath: 'rm -rf ../outside.txt',
      reason: '测试审批',
      input: { command: 'rm -rf ../outside.txt' },
    })
    return
  }

  if (scenario === 'approval-dynamic') {
    post({
      type: 'approval-request',
      requestId: 'req-1',
      toolName: 'bash',
      risk: 'high',
      summary: '第一次越界',
      commandOrPath: 'rm -rf ../outside.txt',
      reason: '动态权限测试',
      input: { command: 'rm -rf ../outside.txt' },
    })
    return
  }

  if (scenario === 'crash-during-approval') {
    post({
      type: 'approval-request',
      requestId: 'req-crash',
      toolName: 'bash',
      risk: 'high',
      summary: '审批中崩溃',
      commandOrPath: 'rm -rf ../outside.txt',
      reason: '测试崩溃审批撤销',
      input: { command: 'rm -rf ../outside.txt' },
    })
    setTimeout(() => process.exit(7), 60)
    return
  }

  if (scenario === 'cancel-clean' || scenario === 'cancel-ignore' || scenario === 'shutdown-active') {
    keepAlive()
  }
})
