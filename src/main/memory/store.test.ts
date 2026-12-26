import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert as fcAssert, property, stringMatching } from 'fast-check'
import { afterAll, describe, it } from 'vitest'
import { runConsolidation, type MemoryChatClient } from './consolidator.ts'
import {
  MEMORY_BACKUP_NAME,
  MEMORY_FILE_NAME,
  TOPIC_MAX_BYTES,
  listTopics,
  normalizeTopicName,
  readTopic,
  writeTopic,
} from './store.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-store-test-'))
  dirs.push(dir)
  return dir
}

describe('memory store', () => {
  it('规范化并严格校验专题文件名，拒绝路径穿越与非法字符', () => {
    assert.equal(normalizeTopicName('project-alpha'), 'project-alpha.md')
    assert.equal(normalizeTopicName('memory/project-alpha'), 'project-alpha.md')
    assert.equal(normalizeTopicName('memory/project-alpha.md'), 'project-alpha.md')
    assert.equal(normalizeTopicName('Alpha_1'), 'Alpha_1.md')
    for (const bad of [
      '',
      '   ',
      'memory/',
      '.md',
      'memory/.md',
      '../secret',
      'memory/../secret.md',
      'sub/topic.md',
      'memory/sub/topic.md',
      'a\\b.md',
      '-leading-dash',
      '_leading-under',
      'has space',
      '中文专题',
      'foo.txt',
      'a'.repeat(65),
      'null\0byte',
    ]) {
      assert.throws(() => normalizeTopicName(bad), /非法记忆专题名/, `should reject ${JSON.stringify(bad)}`)
    }
  })

  it('合法 slug 属性测试：带或不带前缀与后缀均幂等规范化', () => {
    fcAssert(
      property(stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/), (slug) => {
        const expected = `${slug}.md`
        assert.equal(normalizeTopicName(slug), expected)
        assert.equal(normalizeTopicName(`${slug}.md`), expected)
        assert.equal(normalizeTopicName(`memory/${slug}`), expected)
        assert.equal(normalizeTopicName(`memory/${slug}.md`), expected)
      }),
      { numRuns: 50 }
    )
  })

  it('拒绝空内容与超过 16 KB 的专题写入', async () => {
    const dir = newAgentDir()
    await assert.rejects(writeTopic(dir, 'empty', '   \n\t '), /不能为空/)
    const oversized = '字'.repeat(Math.ceil(TOPIC_MAX_BYTES / 3) + 1)
    await assert.rejects(writeTopic(dir, 'big', oversized), /16384 字节上限/)
    assert.deepEqual(listTopics(dir), [])
  })

  it('读写专题同步更新 MEMORY.md 索引、就地更新摘要并写入 .bak 备份', async () => {
    const dir = newAgentDir()
    const initial = '## 核心\n- 偏好中文'
    writeFileSync(join(dir, MEMORY_FILE_NAME), initial, 'utf8')

    const first = await writeTopic(dir, 'memory/project-a', `# ${'长标题'.repeat(40)}\n详情`)
    assert.equal(first.name, 'project-a.md')
    assert.equal(first.summary.length, 80)
    assert.equal(readFileSync(join(dir, MEMORY_BACKUP_NAME), 'utf8'), initial)
    assert.equal(readTopic(dir, 'project-a'), `# ${'长标题'.repeat(40)}\n详情`)
    assert.ok(readFileSync(join(dir, MEMORY_FILE_NAME), 'utf8').includes(`- memory/project-a.md：${first.summary}`))

    const beforeUpdate = readFileSync(join(dir, MEMORY_FILE_NAME), 'utf8')
    const updated = await writeTopic(dir, 'project-a.md', '无标题首行正文\n更多内容')
    assert.equal(updated.summary, '无标题首行正文')
    assert.equal(readFileSync(join(dir, MEMORY_BACKUP_NAME), 'utf8'), beforeUpdate)
    const memory = readFileSync(join(dir, MEMORY_FILE_NAME), 'utf8')
    assert.equal(memory.match(/memory\/project-a\.md/g)?.length, 1, 'should update in place without duplicate line')
    assert.ok(memory.includes('- memory/project-a.md：无标题首行正文'))
    assert.throws(() => readTopic(dir, 'missing-topic'), /记忆专题不存在/)
  })

  it('listTopics 按文件名排序且忽略非专题文件', async () => {
    const dir = newAgentDir()
    await writeTopic(dir, 'zeta', '# Zeta 摘要')
    await writeTopic(dir, 'alpha', '# Alpha 摘要')
    writeFileSync(join(dir, 'memory', 'ignored.txt'), 'nope', 'utf8')
    assert.deepEqual(listTopics(dir), [
      { name: 'alpha.md', summary: 'Alpha 摘要' },
      { name: 'zeta.md', summary: 'Zeta 摘要' },
    ])
  })

  it('30 次并发 memory_write 与整理提交零索引丢失且无临时文件残留', async () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, MEMORY_FILE_NAME), '## 核心\n- 初始内容', 'utf8')
    writeFileSync(
      join(dir, 's1.jsonl'),
      `${JSON.stringify({ type: 'message', message: { role: 'user', content: '触发一次整理' } })}\n`,
      'utf8'
    )
    const slowClient: MemoryChatClient = {
      async chatComplete() {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return '## 核心\n- 整理后的最新核心摘要'
      },
    }
    const writes = Array.from({ length: 30 }, (_, i) =>
      writeTopic(dir, `topic-${String(i).padStart(2, '0')}`, `# 专题 ${i}\n内容 ${i}`)
    )
    const [result] = await Promise.all([
      runConsolidation({ agentDir: dir, client: slowClient, model: 'test-model' }),
      ...writes,
    ])
    assert.equal(result.kind, 'ok')
    const finalMemory = readFileSync(join(dir, MEMORY_FILE_NAME), 'utf8')
    for (let i = 0; i < 30; i++) {
      const name = `topic-${String(i).padStart(2, '0')}.md`
      assert.ok(finalMemory.includes(`memory/${name}`), `missing index for ${name}`)
      assert.equal(readTopic(dir, name), `# 专题 ${i}\n内容 ${i}`)
    }
    assert.equal(listTopics(dir).length, 30)
    assert.ok(!readdirSync(dir).some((entry) => entry.endsWith('.tmp')))
    assert.ok(!readdirSync(join(dir, 'memory')).some((entry) => entry.endsWith('.tmp')))
    assert.ok(existsSync(join(dir, MEMORY_BACKUP_NAME)))
  })
})
