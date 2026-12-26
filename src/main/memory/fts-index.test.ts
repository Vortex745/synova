import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, it } from 'vitest'
import {
  MEMORY_INDEX_FILE_NAME,
  queryMemoryIndex,
  splitTopicMarkdown,
  syncMemoryIndex,
  tokenizeMemoryQuery,
  tokenizeMemoryText,
} from './fts-index.ts'
import { MEMORY_TOPICS_DIR } from './store.ts'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fts-index-test-'))
  dirs.push(dir)
  return dir
}

function line(
  role: 'user' | 'assistant' | 'toolResult',
  content: unknown,
  timestamp = '2026-12-01T10:00:00.000Z'
): string {
  return `${JSON.stringify({ type: 'message', timestamp, message: { role, content } })}\n`
}

describe('fts-index', () => {
  it('支持中文连续无空格短语、二字词与单字查询，并在干扰项中 Top-1 命中目标', () => {
    const dir = newAgentDir()
    writeFileSync(
      join(dir, '2026-12-20T10-00-00Z_s1.jsonl'),
      line('user', '今天先讨论一下前端样式与组件布局问题') +
        line('assistant', '我们可以通过反证法来证明根号2是无理数，假设它可写为最简分数 p/q') +
        line('user', '刚才在 Windows 上清理数据库时报错 EPERM，需要关闭句柄') +
        line('assistant', '记住今天的测试暗语：深蓝海豚42，不要泄露') +
        line('user', '关于数据库连接池配置和日志轮转的普通笔记') +
        line('assistant', '古籍里提到山顶上盘踞着一条龙'),
      'utf8'
    )

    const mathHits = queryMemoryIndex(dir, '根号2无理数证明', 5)
    assert.ok(mathHits.length >= 1)
    assert.ok(mathHits[0]!.excerpt.includes('证明根号2是无理数'))

    const dbErrHits = queryMemoryIndex(dir, '数据库清理报错', 5)
    assert.ok(dbErrHits.length >= 1)
    assert.ok(dbErrHits[0]!.excerpt.includes('清理数据库时报错'))

    const codePhraseHits = queryMemoryIndex(dir, '深蓝海豚42', 5)
    assert.ok(codePhraseHits.length >= 1)
    assert.ok(codePhraseHits[0]!.excerpt.includes('深蓝海豚42'))

    const twoCharHits = queryMemoryIndex(dir, '反证', 5)
    assert.equal(twoCharHits.length, 1)
    assert.ok(twoCharHits[0]!.excerpt.includes('反证法'))

    const singleCharHits = queryMemoryIndex(dir, '龙', 5)
    assert.equal(singleCharHits.length, 1)
    assert.ok(singleCharHits[0]!.excerpt.includes('一条龙'))

    // Stopword-only query must not throw
    assert.deepEqual(queryMemoryIndex(dir, '的 了 是', 5), [])
    assert.ok(tokenizeMemoryQuery('的').length >= 1)
  })

  it('保留连接型 ASCII/代码标识符整体与子段（PI-BASH-OK-42 / slow.js / memory_write / EPERM）', () => {
    const dir = newAgentDir()
    writeFileSync(
      join(dir, '2026-12-21T08-00-00Z_code.jsonl'),
      line('assistant', '探针输出 PI-BASH-OK-42 验证通过') +
        line('user', '排查 slow.js 启动缓慢的问题') +
        line('user', '另一个文件提到 slow 进程但没有扩展名') +
        line('assistant', '调用 memory_write 写入专题文件并检查 EPERM 错误'),
      'utf8'
    )

    const tokens = tokenizeMemoryText('PI-BASH-OK-42 slow.js memory_write')
    assert.ok(tokens.includes('pi_bash_ok_42'))
    assert.ok(tokens.includes('bash'))
    assert.ok(tokens.includes('slow_js'))
    assert.ok(tokens.includes('slow'))
    assert.ok(tokens.includes('memory_write'))

    const bashHits = queryMemoryIndex(dir, 'PI-BASH-OK-42', 5)
    assert.equal(bashHits.length, 1)
    assert.ok(bashHits[0]!.excerpt.includes('PI-BASH-OK-42'))

    const slowFileHits = queryMemoryIndex(dir, 'slow.js', 5)
    assert.ok(slowFileHits.length >= 1)
    assert.ok(slowFileHits[0]!.excerpt.includes('slow.js'))

    const slowPartHits = queryMemoryIndex(dir, 'slow', 5)
    assert.equal(slowPartHits.length, 2)

    const memWriteHits = queryMemoryIndex(dir, 'memory_write', 5)
    assert.equal(memWriteHits.length, 1)
    assert.ok(memWriteHits[0]!.excerpt.includes('memory_write'))

    const epermHits = queryMemoryIndex(dir, 'EPERM', 5)
    assert.equal(epermHits.length, 1)
    assert.ok(epermHits[0]!.excerpt.includes('EPERM'))
  })

  it('增量追加只索引新增尾部字节，重复调用幂等无重复条目', () => {
    const dir = newAgentDir()
    const filePath = join(dir, '2026-12-22T00-00-00Z_inc.jsonl')
    writeFileSync(filePath, line('user', '第一条星辰加密记录'), 'utf8')

    const s1 = syncMemoryIndex(dir)
    assert.equal(s1.transcriptsIndexed, 1)
    assert.equal(s1.transcriptsRebuilt, 0)
    assert.equal(s1.entriesAdded, 1)

    const s2 = syncMemoryIndex(dir)
    assert.equal(s2.transcriptsSkipped, 1)
    assert.equal(s2.transcriptsIndexed, 0)
    assert.equal(s2.entriesAdded, 0)
    assert.equal(queryMemoryIndex(dir, '星辰加密', 10).length, 1)

    appendFileSync(filePath, line('assistant', '第二条星辰加密补充说明'), 'utf8')
    const s3 = syncMemoryIndex(dir)
    assert.equal(s3.transcriptsIndexed, 1)
    assert.equal(s3.transcriptsRebuilt, 0)
    assert.equal(s3.entriesAdded, 1)

    const hits = queryMemoryIndex(dir, '星辰加密', 10)
    assert.equal(hits.length, 2)
    assert.ok(hits.some((h) => h.excerpt.includes('第一条')))
    assert.ok(hits.some((h) => h.excerpt.includes('第二条')))
  })

  it('文件截断缩小时自动重建该文件索引，删除文件时自动清理旧条目', () => {
    const dir = newAgentDir()
    const f1 = join(dir, '2026-12-22T01-00-00Z_shrink.jsonl')
    const f2 = join(dir, '2026-12-22T02-00-00Z_remove.jsonl')
    writeFileSync(f1, line('user', '旧版本凤凰协议配置内容需要很长一段描述来占字节数'.repeat(3)), 'utf8')
    writeFileSync(f2, line('user', '待删除会话里的独有标记：翠绿鲸鱼99'), 'utf8')

    assert.equal(queryMemoryIndex(dir, '凤凰协议', 5).length, 1)
    assert.equal(queryMemoryIndex(dir, '翠绿鲸鱼99', 5).length, 1)

    // Truncate f1 to shorter content
    writeFileSync(f1, line('user', '新版本白虎协议'), 'utf8')
    const sShrink = syncMemoryIndex(dir)
    assert.equal(sShrink.transcriptsRebuilt, 1)
    assert.equal(queryMemoryIndex(dir, '凤凰', 5).length, 0)
    assert.equal(queryMemoryIndex(dir, '白虎协议', 5).length, 1)

    // Delete f2
    unlinkSync(f2)
    const sPrune = syncMemoryIndex(dir)
    assert.equal(sPrune.transcriptsPruned, 1)
    assert.equal(queryMemoryIndex(dir, '翠绿鲸鱼99', 5).length, 0)
  })

  it('索引 memory/*.md 专题文件（含长文按节分块），支持更新与删除同步', () => {
    const dir = newAgentDir()
    const topicsDir = join(dir, MEMORY_TOPICS_DIR)
    mkdirSync(topicsDir, { recursive: true })
    const topicPath = join(topicsDir, 'deploy-guide.md')
    const longBody = [
      '# 发布检查单',
      '',
      '第一段：'.concat('发布前必须执行全量冒烟测试。'.repeat(60)),
      '',
      '## 回滚策略',
      '',
      '如果线上出现零星崩溃，立刻切回上一个稳定镜像并记录回滚原因。',
    ].join('\n')
    writeFileSync(topicPath, longBody, 'utf8')

    const chunks = splitTopicMarkdown(longBody)
    assert.ok(chunks.length >= 2)
    for (const chunk of chunks) assert.ok(chunk.length <= 1500)
    assert.ok(chunks.some((c) => c.startsWith('## 回滚策略')))

    const hits = queryMemoryIndex(dir, '稳定镜像 回滚', 5)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.role, 'topic')
    assert.equal(hits[0]!.source, 'deploy-guide.md')
    assert.ok(hits[0]!.excerpt.includes('回滚策略'))

    // Update topic file (touch mtime to guarantee change detection on coarse FS clocks)
    writeFileSync(topicPath, '# 发布检查单\n\n改用蓝绿部署并取消旧回滚脚本。', 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(topicPath, future, future)

    assert.equal(queryMemoryIndex(dir, '稳定镜像', 5).length, 0)
    const updatedHits = queryMemoryIndex(dir, '蓝绿部署', 5)
    assert.equal(updatedHits.length, 1)
    assert.equal(updatedHits[0]!.role, 'topic')

    // Delete topic file
    unlinkSync(topicPath)
    assert.equal(queryMemoryIndex(dir, '蓝绿部署', 5).length, 0)
  })

  it('memory-index.sqlite 损坏或 schema 版本不匹配时自动删除并重建自愈', () => {
    const dir = newAgentDir()
    writeFileSync(join(dir, '2026-12-23T00-00-00Z_heal.jsonl'), line('user', '自愈测试密文：琥珀飞鹰77'), 'utf8')
    const indexPath = join(dir, MEMORY_INDEX_FILE_NAME)

    // Corrupt with garbage bytes
    writeFileSync(indexPath, 'not a valid sqlite database at all!!!', 'utf8')
    const healed1 = queryMemoryIndex(dir, '琥珀飞鹰77', 5)
    assert.equal(healed1.length, 1)
    assert.ok(healed1[0]!.excerpt.includes('琥珀飞鹰77'))

    // Tamper schema_version in meta table
    const db = new DatabaseSync(indexPath)
    try {
      db.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run()
    } finally {
      db.close()
    }

    const healed2 = queryMemoryIndex(dir, '琥珀飞鹰77', 5)
    assert.equal(healed2.length, 1)
    assert.ok(healed2[0]!.excerpt.includes('琥珀飞鹰77'))
  })

  it('相关性相近时优先返回日期更新的记忆', () => {
    const dir = newAgentDir()
    const oldFile = join(dir, '2024-03-01T00-00-00Z_old.jsonl')
    const newFile = join(dir, '2026-12-23T00-00-00Z_new.jsonl')
    writeFileSync(oldFile, line('assistant', '架构评审确认采用本地缓存索引方案', '2024-03-01T10:00:00.000Z'), 'utf8')
    writeFileSync(newFile, line('assistant', '架构评审确认采用本地缓存索引方案', '2026-12-23T10:00:00.000Z'), 'utf8')

    const hits = queryMemoryIndex(dir, '本地缓存索引方案', 5)
    assert.equal(hits.length, 2)
    assert.equal(hits[0]!.date, '2026-12-23')
    assert.equal(hits[1]!.date, '2024-03-01')
  })

  it('Windows 下查询后不残留 WAL/SHM 文件且可立即无 EPERM 删除目录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fts-index-rm-test-'))
    writeFileSync(join(dir, '2026-12-24T00-00-00Z_clean.jsonl'), line('user', '句柄释放校验消息'), 'utf8')

    const hits = queryMemoryIndex(dir, '句柄释放', 5)
    assert.equal(hits.length, 1)
    const indexPath = join(dir, MEMORY_INDEX_FILE_NAME)
    assert.ok(existsSync(indexPath))
    assert.equal(existsSync(`${indexPath}-wal`), false)
    assert.equal(existsSync(`${indexPath}-shm`), false)

    // Must delete immediately without EPERM
    rmSync(dir, { recursive: true, force: true })
    assert.equal(existsSync(dir), false)
  })
})
