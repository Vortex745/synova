import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatSkillsForPrompt } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, it } from 'vitest'
import { createDb, type AppDb } from '../db/client.ts'
import { ensureSettingsTable } from '../db.ts'
import { createRouter } from '../chat/router.ts'
import {
  deleteImportedSkill,
  expandExplicitSkills,
  importSkill,
  listSkills,
  loadEnabledUserSkills,
  loadWorkerEffectiveSkills,
  loadWorkerEffectiveSkillsWithMap,
  readSkillDetail,
  toggleSkill,
} from './service.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'synova-skills-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeTestDb(): { db: AppDb; close: () => void } {
  const client = new DatabaseSync(':memory:')
  const db = createDb(client)
  ensureSettingsTable(db)
  return { db, close: () => client.close() }
}

function writeSkill(
  dir: string,
  name: string,
  description: string,
  body = 'SECRET-BODY-MARKER-9981',
  filename = 'SKILL.md'
): string {
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, filename)
  writeFileSync(filePath, ['---', `name: ${name}`, `description: ${description}`, '---', '', body].join('\n'), 'utf8')
  return filePath
}

function tryCreateSymlink(target: string, linkPath: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, linkPath, type)
    return true
  } catch {
    return false
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('skills service', () => {
  it('returns empty list with globalDirExists=false and zero diagnostics when global dir is missing', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    const missingGlobal = join(root, 'nonexistent-global')
    const { db, close } = makeTestDb()
    try {
      const res = listSkills(db, agentDir, missingGlobal)
      assert.equal(res.globalDirExists, false)
      assert.equal(res.globalDir, missingGlobal)
      assert.deepEqual(res.skills, [])
      assert.deepEqual(res.diagnostics, [])
    } finally {
      close()
    }
  })

  it('scans global skills read-only defaulting off, hides built-in names, and handles broken symlinks', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    const globalDir = join(root, 'global-skills')
    writeSkill(join(globalDir, 'alpha'), 'alpha', '全局测试技能', 'ALPHA-BODY')
    writeSkill(join(globalDir, 'file-edit'), 'file-edit', '应被隐藏的内置同名技能', 'BUILTIN-BODY')
    writeSkill(join(globalDir, 'nested', 'beta'), 'beta', '嵌套目录技能', 'BETA-BODY')
    writeSkill(globalDir, 'gamma', '根目录直放技能', 'GAMMA-BODY', 'gamma.md')
    const beforeSnapshot = readdirSync(globalDir).sort()
    const brokenCreated = tryCreateSymlink(join(root, 'missing-target'), join(globalDir, 'broken-link'), 'junction')

    const { db, close } = makeTestDb()
    try {
      const res = listSkills(db, agentDir, globalDir)
      assert.equal(res.globalDirExists, true)
      assert.deepEqual(
        res.skills.map((s) => ({ id: s.id, enabled: s.enabled, source: s.source })),
        [
          { id: 'global:alpha', enabled: false, source: 'global' },
          { id: 'global:beta', enabled: false, source: 'global' },
          { id: 'global:gamma', enabled: false, source: 'global' },
        ]
      )
      if (brokenCreated) {
        assert.ok(res.diagnostics.length >= 1, 'broken symlink should emit a diagnostic')
      }
      const afterSnapshot = readdirSync(globalDir)
        .sort()
        .filter((n) => n !== 'broken-link')
      assert.deepEqual(afterSnapshot, beforeSnapshot)
    } finally {
      close()
    }
  })

  it('imports folder (skipping junk) and single .md/.MD files defaulting enabled=true', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    const globalDir = join(root, 'global')

    const folderSrc = join(root, 'src-folder')
    writeSkill(folderSrc, 'my-tool', '文件夹导入技能', 'FOLDER-BODY')
    mkdirSync(join(folderSrc, 'references'), { recursive: true })
    writeFileSync(join(folderSrc, 'references', 'guide.md'), 'guide content', 'utf8')
    mkdirSync(join(folderSrc, '.git'), { recursive: true })
    writeFileSync(join(folderSrc, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8')
    mkdirSync(join(folderSrc, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(folderSrc, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}', 'utf8')
    writeFileSync(join(folderSrc, '.DS_Store'), 'junk', 'utf8')
    writeFileSync(join(folderSrc, 'Thumbs.db'), 'junk', 'utf8')
    writeFileSync(join(folderSrc, 'draft.tmp'), 'junk', 'utf8')

    const singleSrc = writeSkill(join(root, 'single'), 'single-skill', '单文件导入技能', 'SINGLE-BODY', 'custom.MD')

    const { db, close } = makeTestDb()
    try {
      const folderRes = importSkill(db, agentDir, { sourcePath: folderSrc }, globalDir)
      assert.equal(folderRes.status, 'imported')
      assert.equal(folderRes.name, 'my-tool')
      const detail = readSkillDetail(db, agentDir, 'imported:my-tool', globalDir)
      assert.equal(detail.content, 'FOLDER-BODY')
      assert.deepEqual(detail.companionFiles, ['references/guide.md'])

      const singleRes = importSkill(db, agentDir, { sourcePath: singleSrc }, globalDir)
      assert.equal(singleRes.status, 'imported')
      assert.equal(singleRes.name, 'single-skill')
      assert.equal(
        readFileSync(join(agentDir, 'skills', 'single-skill', 'SKILL.md'), 'utf8').includes('SINGLE-BODY'),
        true
      )

      const list = listSkills(db, agentDir, globalDir)
      assert.deepEqual(
        list.skills.map((s) => ({ id: s.id, enabled: s.enabled })),
        [
          { id: 'imported:my-tool', enabled: true },
          { id: 'imported:single-skill', enabled: true },
        ]
      )
    } finally {
      close()
    }
  })

  it('rejects invalid frontmatter, reserved names, bad file types, missing SKILL.md, escaping symlinks, and limits without writing disk', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    const globalDir = join(root, 'global')
    const { db, close } = makeTestDb()
    try {
      const badNames = ['Upper', 'under_score', 'double--hyphen', '-leading', 'trailing-']
      for (const badName of badNames) {
        const f = writeSkill(join(root, `bad-${badName}`), badName, 'desc')
        assert.throws(() => importSkill(db, agentDir, { sourcePath: f }, globalDir))
      }

      const emptyDesc = writeSkill(join(root, 'empty-desc'), 'valid-name', '   ')
      assert.throws(() => importSkill(db, agentDir, { sourcePath: emptyDesc }, globalDir))

      const longDesc = writeSkill(join(root, 'long-desc'), 'valid-long', 'a'.repeat(1025))
      assert.throws(() => importSkill(db, agentDir, { sourcePath: longDesc }, globalDir))

      const badYaml = join(root, 'bad-yaml.md')
      writeFileSync(badYaml, '---\nname: [broken\n---\nbody', 'utf8')
      assert.throws(() => importSkill(db, agentDir, { sourcePath: badYaml }, globalDir))

      const reserved = writeSkill(join(root, 'reserved'), 'file-edit', 'reserved skill')
      assert.throws(() => importSkill(db, agentDir, { sourcePath: reserved }, globalDir))

      const txtFile = join(root, 'note.txt')
      writeFileSync(txtFile, 'not markdown', 'utf8')
      assert.throws(() => importSkill(db, agentDir, { sourcePath: txtFile }, globalDir))

      const missingSkillMd = join(root, 'empty-folder')
      mkdirSync(missingSkillMd, { recursive: true })
      assert.throws(() => importSkill(db, agentDir, { sourcePath: missingSkillMd }, globalDir))

      // 越界符号链接（Windows 下用 junction 验证目录越界）
      const outsideDir = join(root, 'outside')
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret', 'utf8')
      const symlinkFolder = join(root, 'escape-folder')
      writeSkill(symlinkFolder, 'escape-skill', 'contains escaping link')
      if (tryCreateSymlink(outsideDir, join(symlinkFolder, 'link-out'), 'junction')) {
        assert.throws(() => importSkill(db, agentDir, { sourcePath: symlinkFolder }, globalDir))
      }
      const rootLink = join(root, 'root-link')
      if (tryCreateSymlink(symlinkFolder, rootLink, 'junction')) {
        assert.throws(() => importSkill(db, agentDir, { sourcePath: rootLink }, globalDir))
      }

      // 超过 200 个文件限制
      const tooManyDir = join(root, 'too-many')
      writeSkill(tooManyDir, 'too-many-files', 'exceeds file limit')
      for (let i = 0; i < 201; i += 1) {
        writeFileSync(join(tooManyDir, `f-${i}.txt`), 'x', 'utf8')
      }
      assert.throws(() => importSkill(db, agentDir, { sourcePath: tooManyDir }, globalDir))

      // 超过 10 MB 限制
      const tooBigDir = join(root, 'too-big')
      writeSkill(tooBigDir, 'too-big-skill', 'exceeds size limit')
      writeFileSync(join(tooBigDir, 'blob.bin'), Buffer.alloc(10 * 1024 * 1024 + 1))
      assert.throws(() => importSkill(db, agentDir, { sourcePath: tooBigDir }, globalDir))

      assert.deepEqual(listSkills(db, agentDir, globalDir).skills, [])
    } finally {
      close()
    }
  })

  it('deduplicates same-name skills with newer mtime winning (local wins ties) and restores global on local delete', () => {
    const root = makeTempDir()
    const agentDir = join(root, 'pi-agent')
    const globalDir = join(root, 'global')
    const globalFile = writeSkill(join(globalDir, 'foo'), 'foo', '全局版本', 'GLOBAL-FOO-BODY')
    const oldTime = new Date(Date.now() - 60_000)
    utimesSync(globalFile, oldTime, oldTime)

    const localV1 = writeSkill(join(root, 'v1'), 'foo', '本地 v1', 'LOCAL-V1-BODY')
    const localV2 = writeSkill(join(root, 'v2'), 'foo', '本地 v2', 'LOCAL-V2-BODY')
    // 刻意把源文件改成更早的时间戳，验证导入时刷新 SKILL.md mtime 为当前时间
    const staleSourceTime = new Date(Date.now() - 120_000)
    utimesSync(localV1, staleSourceTime, staleSourceTime)

    const { db, close } = makeTestDb()
    try {
      const imp1 = importSkill(db, agentDir, { sourcePath: localV1 }, globalDir)
      assert.equal(imp1.status, 'imported')
      let cards = listSkills(db, agentDir, globalDir).skills
      assert.equal(cards.filter((c) => c.name === 'foo').length, 1)
      assert.equal(cards[0]?.id, 'imported:foo')
      assert.equal(cards[0]?.enabled, true)

      // 同名冲突不覆盖磁盘
      const conflict = importSkill(db, agentDir, { sourcePath: localV2 }, globalDir)
      assert.deepEqual(conflict, { status: 'conflict', name: 'foo' })
      assert.equal(readSkillDetail(db, agentDir, 'imported:foo', globalDir).content, 'LOCAL-V1-BODY')

      // overwrite: true 原子覆盖
      const overwritten = importSkill(db, agentDir, { sourcePath: localV2, overwrite: true }, globalDir)
      assert.equal(overwritten.status, 'imported')
      assert.equal(readSkillDetail(db, agentDir, 'imported:foo', globalDir).content, 'LOCAL-V2-BODY')

      // 同时间戳时本地优先
      const importedFile = join(agentDir, 'skills', 'foo', 'SKILL.md')
      const tiedTime = new Date('2026-06-01T12:00:00.000Z')
      utimesSync(globalFile, tiedTime, tiedTime)
      utimesSync(importedFile, tiedTime, tiedTime)
      cards = listSkills(db, agentDir, globalDir).skills
      assert.equal(cards.filter((c) => c.name === 'foo').length, 1)
      assert.equal(cards[0]?.id, 'imported:foo')

      // 后更新全局时间戳盖掉旧本地
      const newerGlobalTime = new Date('2026-06-01T12:05:00.000Z')
      utimesSync(globalFile, newerGlobalTime, newerGlobalTime)
      cards = listSkills(db, agentDir, globalDir).skills
      assert.equal(cards.filter((c) => c.name === 'foo').length, 1)
      assert.equal(cards[0]?.id, 'global:foo')
      assert.equal(cards[0]?.description, '全局版本')

      // 重新导入本地刷新时间戳，再次覆盖全局
      utimesSync(localV2, staleSourceTime, staleSourceTime)
      const reimported = importSkill(db, agentDir, { sourcePath: localV2, overwrite: true }, globalDir)
      assert.equal(reimported.status, 'imported')
      cards = listSkills(db, agentDir, globalDir).skills
      assert.equal(cards.filter((c) => c.name === 'foo').length, 1)
      assert.equal(cards[0]?.id, 'imported:foo')

      // 切换当前胜出条目
      cards = toggleSkill(db, agentDir, 'imported:foo', false, globalDir)
      assert.equal(cards.find((c) => c.id === 'imported:foo')?.enabled, false)
      cards = toggleSkill(db, agentDir, 'imported:foo', true, globalDir)
      assert.equal(cards.find((c) => c.id === 'imported:foo')?.enabled, true)

      // readSkillDetail 拒绝未知/任意路径 ID
      assert.throws(() => readSkillDetail(db, agentDir, 'imported:does-not-exist', globalDir))
      assert.throws(() => readSkillDetail(db, agentDir, join(root, 'v2', 'SKILL.md'), globalDir))

      // deleteImportedSkill 拒绝全局与内置；删除本地后全局自动恢复
      assert.throws(() => deleteImportedSkill(db, agentDir, 'global:foo', globalDir), /只读/)
      assert.throws(() => deleteImportedSkill(db, agentDir, 'imported:file-edit', globalDir))
      const afterDelete = deleteImportedSkill(db, agentDir, 'imported:foo', globalDir)
      assert.deepEqual(
        afterDelete.filter((c) => c.name === 'foo').map((c) => c.id),
        ['global:foo']
      )
    } finally {
      close()
    }
  })

  it('expands explicit skills (enabled, disabled, multi, deduplicated, overwritten fallback) and rejects missing IDs', () => {
    const root = makeTempDir('synova-skills-expand-')
    const agentDir = join(root, 'pi-agent')
    const globalDir = join(root, 'global')
    const globalAlphaDir = join(globalDir, 'alpha')
    const globalAlphaFile = writeSkill(globalAlphaDir, 'alpha', '全局 alpha', 'GLOBAL-ALPHA-BODY')
    const betaDir = join(globalDir, 'beta')
    const betaFile = writeSkill(betaDir, 'beta', '未启用 beta', 'BETA-BODY')

    const { db, close } = makeTestDb()
    try {
      // 未启用技能与多技能保序去重展开
      assert.equal(expandExplicitSkills(agentDir, [], '原话不变', globalDir), '原话不变')
      const expanded = expandExplicitSkills(
        agentDir,
        ['global:beta', 'global:alpha', 'global:beta'],
        '帮我用 /beta /alpha 分析',
        globalDir
      )
      assert.equal(
        expanded,
        [
          `<skill name="beta" location="${betaFile}">\nReferences are relative to ${betaDir}.\n\nBETA-BODY\n</skill>`,
          `<skill name="alpha" location="${globalAlphaFile}">\nReferences are relative to ${globalAlphaDir}.\n\nGLOBAL-ALPHA-BODY\n</skill>`,
          '帮我用 /beta /alpha 分析',
        ].join('\n\n')
      )

      // 仍不改变设置页开关状态
      const list = listSkills(db, agentDir, globalDir).skills
      assert.equal(list.find((c) => c.id === 'global:beta')?.enabled, false)

      // 旧 id 被本地同名覆盖时按 name 回退到当前胜出条目
      const oldTime = new Date(Date.now() - 60_000)
      utimesSync(globalAlphaFile, oldTime, oldTime)
      const localAlpha = writeSkill(join(root, 'local-alpha'), 'alpha', '本地 alpha', 'LOCAL-ALPHA-BODY')
      importSkill(db, agentDir, { sourcePath: localAlpha }, globalDir)
      const fallbackExpanded = expandExplicitSkills(agentDir, ['global:alpha'], '测试回退', globalDir)
      assert.ok(fallbackExpanded.includes('LOCAL-ALPHA-BODY'))
      assert.ok(!fallbackExpanded.includes('GLOBAL-ALPHA-BODY'))

      // 不存在或非法 ID 抛中文错误
      assert.throws(() => expandExplicitSkills(agentDir, ['global:missing'], 'hi', globalDir), /技能不存在或已被移除/)
      assert.throws(() => expandExplicitSkills(agentDir, ['../../etc/passwd'], 'hi', globalDir), /技能不存在或已被移除/)
    } finally {
      close()
    }
  })

  it('wires progressive disclosure (<available_skills>) into Router and Worker including spaces and Chinese paths', async () => {
    const root = makeTempDir('synova-skills-prog-')
    const agentDir = join(root, 'pi-agent')
    const taskDir = join(root, 'task')
    mkdirSync(taskDir, { recursive: true })
    const globalDir = join(root, '全局 技能 目录')
    const globalBody = 'TOP-SECRET-GLOBAL-BODY-4421'
    const disabledBody = 'DISABLED-BODY-7782'
    writeSkill(join(globalDir, 'zh-skill'), 'zh-skill', '中文路径与空格技能说明', globalBody)
    writeSkill(join(globalDir, 'off-skill'), 'off-skill', '保持关闭的全局技能', disabledBody)

    const { db, close } = makeTestDb()
    try {
      toggleSkill(db, agentDir, 'global:zh-skill', true, globalDir)

      const routerSkills = loadEnabledUserSkills(db, agentDir, globalDir)
      assert.equal(routerSkills.diagnostics.length, 0)
      assert.deepEqual(
        routerSkills.skills.map((s) => s.name),
        ['zh-skill']
      )

      const router = await createRouter({
        mode: 'fake',
        cwd: taskDir,
        agentDir,
        resolveSkills: () => loadEnabledUserSkills(db, agentDir, globalDir),
        onChunk: () => {},
        onNotice: () => {},
      })
      try {
        const systemPrompt = router.getSystemPrompt()
        assert.ok(systemPrompt.includes('<available_skills>'))
        assert.ok(systemPrompt.includes('<name>zh-skill</name>'))
        assert.ok(systemPrompt.includes('中文路径与空格技能说明'))
        assert.ok(systemPrompt.includes('<location>'))
        assert.ok(systemPrompt.includes('全局 技能 目录'))
        assert.ok(!systemPrompt.includes(globalBody), 'Router prompt must not inject skill body')
        assert.ok(!systemPrompt.includes('off-skill'), 'Disabled skill must not appear in Router prompt')
      } finally {
        router.dispose()
      }

      const workerSkills = loadWorkerEffectiveSkills(db, taskDir, agentDir, globalDir)
      assert.equal(workerSkills.diagnostics.length, 0)
      const workerNames = workerSkills.skills.map((s) => s.name).sort()
      assert.deepEqual(workerNames, ['command-run', 'file-edit', 'zh-skill'])

      const workerPrompt = formatSkillsForPrompt(workerSkills.skills)
      assert.ok(workerPrompt.includes('<available_skills>'))
      assert.ok(workerPrompt.includes('<name>file-edit</name>'))
      assert.ok(workerPrompt.includes('<name>command-run</name>'))
      assert.ok(workerPrompt.includes('<name>zh-skill</name>'))
      assert.ok(workerPrompt.includes('<location>'))
      assert.ok(!workerPrompt.includes(globalBody), 'Worker prompt must not inject skill body')
      assert.ok(!workerPrompt.includes('off-skill'), 'Disabled skill must not appear in Worker prompt')
    } finally {
      close()
    }
  })
})

it('loadWorkerEffectiveSkillsWithMap applies enable map without reading SQLite and includes builtins', () => {
  const dir = makeTempDir()
  const agentDir = join(dir, 'pi-agent')
  const globalDir = join(dir, 'global-skills')
  const { db, close } = makeTestDb()
  try {
    const sourceSkillDir = join(dir, 'source-skill')
    writeSkill(sourceSkillDir, 'custom-demo-skill', '测试用户技能')
    importSkill(db, agentDir, { sourcePath: sourceSkillDir }, globalDir)
    const card = listSkills(db, agentDir, globalDir).skills.find((s) => s.name === 'custom-demo-skill')
    assert.ok(card, 'skill imported and listed')
    assert.equal(card.id, `imported:${card.name}`)

    const enabledRes = loadWorkerEffectiveSkillsWithMap({ [card.id]: true }, dir, agentDir, globalDir)
    assert.ok(
      enabledRes.skills.some((s) => s.name === 'custom-demo-skill'),
      'enabled user skill loaded from map'
    )
    assert.ok(
      enabledRes.skills.some((s) => s.name === 'file-edit'),
      'builtin worker skill present'
    )

    const disabledRes = loadWorkerEffectiveSkillsWithMap({ [card.id]: false }, dir, agentDir, globalDir)
    assert.ok(!disabledRes.skills.some((s) => s.name === 'custom-demo-skill'), 'disabled user skill excluded from map')
  } finally {
    close()
  }
})
