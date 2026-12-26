import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import {
  createFakeMemoryClient,
  hasNewContent,
  readMemoryForContext,
  readMemoryMeta,
  runConsolidation,
  type MemoryChatClient,
} from './consolidator.ts'
import { MEMORY_BACKUP_NAME, writeTopic } from './store.ts'
import {
  MANUAL_COMPRESS_PREFIX,
  TASK_EVENT_ENVELOPE_MARKER,
  TASK_REPORT_PREFIX,
  USER_ENVELOPE_MARKER,
} from '../chat/pi-shared.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-test-'))
  dirs.push(dir)
  return dir
}

// 计数假客户端：记录调用次数与收到的全部 prompt 内容，固定返回 text
function fakeClient(text: string): {
  client: MemoryChatClient
  calls: () => number
  prompts: () => string[]
} {
  const seen: string[] = []
  return {
    client: {
      async chatComplete(req) {
        seen.push(
          req.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
        )
        return text
      },
    },
    calls: () => seen.length,
    prompts: () => seen,
  }
}

// 写一条 pi 会话 jsonl 消息条目
function messageLine(id: string, role: 'user' | 'assistant', content: unknown): string {
  return `${JSON.stringify({ type: 'message', id, parentId: null, timestamp: new Date().toISOString(), message: { role, content } })}\n`
}

describe('runConsolidation', () => {
  it('无会话文件：no-change，不调用模型', async () => {
    const dir = newAgentDir()
    const fake = fakeClient('# 记忆')
    const result = await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    assert.equal(result.kind, 'no-change')
    assert.equal(result.content, '')
    assert.equal(fake.calls(), 0)
  })

  it('hasNewContent：无文件 false，写入会话后 true', () => {
    const dir = newAgentDir()
    assert.equal(hasNewContent(dir), false)
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '你好'))
    assert.equal(hasNewContent(dir), true)
  })

  it('有新增：调一次模型，XML 边界包裹输入，写入 MEMORY.md 与 meta', async () => {
    const dir = newAgentDir()
    writeFileSync(
      join(dir, 's1.jsonl'),
      messageLine('a', 'user', '你好') + messageLine('b', 'assistant', [{ type: 'text', text: '回复' }])
    )
    const fake = fakeClient('## 核心背景\n- 测试用户')
    const result = await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    assert.equal(result.kind, 'ok')
    assert.equal(result.content, '## 核心背景\n- 测试用户')
    assert.equal(fake.calls(), 1)
    const prompt = fake.prompts()[0]
    assert.ok(prompt.includes('用户：你好'))
    assert.ok(prompt.includes('助手：回复'))
    assert.ok(prompt.includes('<existing_memory>'))
    assert.ok(prompt.includes('<topic_files>'))
    assert.ok(prompt.includes('<new_transcript>'))
    assert.ok(!prompt.includes('# 既有记忆'))
    const memory = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
    assert.equal(memory, '## 核心背景\n- 测试用户')
    const meta = readMemoryMeta(dir)
    assert.ok(meta.updatedAt)
    assert.equal(meta.offsets['s1.jsonl'], statSync(join(dir, 's1.jsonl')).size)
  })

  it('增量续读：第二次整理只带新增尾部，不带首段', async () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '首段标记'))
    await runConsolidation({ agentDir: dir, client: fakeClient('# 记忆 v1').client, model: 'test-model' })
    // 续读边界由字节偏移保证，与 mtime 无关
    appendFileSync(join(dir, 's1.jsonl'), messageLine('b', 'user', '新增标记'))
    const fake = fakeClient('# 记忆 v2')
    await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    assert.ok(fake.prompts()[0].includes('新增标记'))
    assert.ok(!fake.prompts()[0].includes('首段标记'))
    assert.ok(fake.prompts()[0].includes('# 记忆 v1'))
  })

  it('过滤内部前缀、拆壳合并信封用户原话，并纳入 toolResult 简短摘录', async () => {
    const dir = newAgentDir()
    const longTool = '工具'.repeat(150)
    const okToolLine = `${JSON.stringify({ type: 'message', id: 'x1', parentId: null, timestamp: '', message: { role: 'toolResult', content: longTool } })}\n`
    const errToolLine = `${JSON.stringify({ type: 'message', id: 'x2', parentId: null, timestamp: '', message: { role: 'toolResult', isError: true, content: 'ENOENT missing file' } })}\n`
    const envelope = [
      TASK_EVENT_ENVELOPE_MARKER,
      `${TASK_REPORT_PREFIX} 后台任务输出`,
      USER_ENVELOPE_MARKER,
      '信封内用户原话一',
      USER_ENVELOPE_MARKER,
      '信封内用户原话二',
    ].join('\n')
    writeFileSync(
      join(dir, 's1.jsonl'),
      messageLine('a', 'user', envelope) +
        messageLine('c', 'user', `${MANUAL_COMPRESS_PREFIX}\n内部压缩指令`) +
        messageLine('d', 'user', `${TASK_REPORT_PREFIX} 任务汇报正文`) +
        okToolLine +
        errToolLine +
        messageLine('b', 'user', '普通真话')
    )
    const fake = fakeClient('## 核心事实\n- ok')
    await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    const prompt = fake.prompts()[0]
    assert.ok(prompt.includes('用户：信封内用户原话一'))
    assert.ok(prompt.includes('用户：信封内用户原话二'))
    assert.ok(prompt.includes('用户：普通真话'))
    assert.ok(!prompt.includes('内部压缩指令'))
    assert.ok(!prompt.includes('后台任务输出'))
    assert.ok(!prompt.includes('任务汇报正文'))
    assert.ok(prompt.includes(`工具结果：${'工具'.repeat(100)}`))
    assert.ok(!prompt.includes('工具'.repeat(101)))
    assert.ok(prompt.includes('工具报错：ENOENT missing file'))
  })

  it('防腰斩守卫与回滚备份：旧记忆>=200字符且新结果不足30%时拒写且不推进偏移', async () => {
    const dir = newAgentDir()
    const longPrior = `## 核心记录\n${'已验证的长期决定与约定内容。\n'.repeat(20)}`
    writeFileSync(join(dir, 'MEMORY.md'), longPrior, 'utf8')
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '新增消息'))
    const truncated = fakeClient('## 太短了')
    await assert.rejects(runConsolidation({ agentDir: dir, client: truncated.client, model: 'test-model' }), /异常截断/)
    assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), longPrior)
    assert.equal(readMemoryMeta(dir).offsets['s1.jsonl'], undefined)

    const validReply = `## 更新后的核心记录\n${'保留的长期决定与新增验证结论。\n'.repeat(10)}`
    const result = await runConsolidation({ agentDir: dir, client: fakeClient(validReply).client, model: 'test-model' })
    assert.equal(result.kind, 'ok')
    assert.equal(readFileSync(join(dir, MEMORY_BACKUP_NAME), 'utf8'), longPrior)
    assert.equal(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), validReply.trim())
  })

  it('整理期间新建专题在提交前自动补齐到文末索引', async () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '聊聊部署规则'))
    const client: MemoryChatClient = {
      async chatComplete() {
        await writeTopic(dir, 'deploy-rules', '# 部署规则\n生产环境构建后必须跑冒烟')
        return '## 核心背景\n- 使用 Synova'
      },
    }
    const result = await runConsolidation({ agentDir: dir, client, model: 'test-model' })
    assert.equal(result.kind, 'ok')
    assert.ok(result.content.includes('- memory/deploy-rules.md：部署规则'))
    assert.ok(readFileSync(join(dir, 'MEMORY.md'), 'utf8').includes('- memory/deploy-rules.md：部署规则'))
  })

  it('createFakeMemoryClient 返回自由格式且不含固定四节或包装头', async () => {
    const fake = createFakeMemoryClient(0)
    const reply = await fake.chatComplete({ model: 'fake', messages: [] })
    assert.ok(reply.length > 0)
    for (const legacy of ['# 既有记忆', '## 用户画像', '## 偏好', '## 项目与决策', '## 经验教训']) {
      assert.ok(!reply.includes(legacy), `fake reply should not contain ${legacy}`)
    }
  })

  it('模型失败：MEMORY.md 与 meta 不动，错误传播', async () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '你好'))
    const failing: MemoryChatClient = {
      async chatComplete() {
        throw new Error('429 TPM limit')
      },
    }
    await assert.rejects(runConsolidation({ agentDir: dir, client: failing, model: 'test-model' }), /429/)
    assert.ok(!existsSync(join(dir, 'MEMORY.md')))
    assert.equal(readMemoryMeta(dir).updatedAt, null)
    assert.equal(hasNewContent(dir), true)
  })

  it('单文件尾部预算：只保留末尾 12000 字符', async () => {
    const dir = newAgentDir()
    const head = '头'.repeat(9000)
    const tail = '尾'.repeat(13000)
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', head + tail))
    const fake = fakeClient('# 记忆')
    await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    assert.ok(fake.prompts()[0].includes('尾'.repeat(100)))
    assert.ok(!fake.prompts()[0].includes('头'.repeat(100)))
  })

  it('MEMORY.md 被删：偏移归零全量重读', async () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, 's1.jsonl'), messageLine('a', 'user', '首段标记'))
    await runConsolidation({ agentDir: dir, client: fakeClient('# 记忆 v1').client, model: 'test-model' })
    assert.equal(hasNewContent(dir), false)
    rmSync(join(dir, 'MEMORY.md'))
    assert.equal(hasNewContent(dir), true)
    const fake = fakeClient('# 重建')
    await runConsolidation({ agentDir: dir, client: fake.client, model: 'test-model' })
    assert.ok(fake.prompts()[0].includes('首段标记'))
  })
})

describe('readMemoryForContext', () => {
  it('缺失或空白返回 undefined，超 200 行截断', () => {
    const dir = newAgentDir()
    assert.equal(readMemoryForContext(dir), undefined)
    writeFileSync(join(dir, 'MEMORY.md'), '   \n  ')
    assert.equal(readMemoryForContext(dir), undefined)
    const lines = Array.from({ length: 250 }, (_, i) => `- 条目 ${i}`)
    writeFileSync(join(dir, 'MEMORY.md'), lines.join('\n'))
    const context = readMemoryForContext(dir)
    assert.ok(context)
    assert.equal(context.content.split('\n').length, 200)
    assert.ok(context.path.endsWith('MEMORY.md'))
  })
})
