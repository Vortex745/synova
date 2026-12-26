import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { SkillCardView } from '../../../../shared/protocol.ts'
import { detectSlashTrigger, filterSkillsForSlash, serializeComposerSegments } from './skill-slash.ts'

function makeSkill(name: string, description: string, source: 'global' | 'imported' = 'global'): SkillCardView {
  return {
    id: `${source}:${name}`,
    name,
    description,
    source,
    enabled: source === 'imported',
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
  }
}

describe('skill-slash helpers', () => {
  it('detects slash triggers only at start or after whitespace', () => {
    assert.deepEqual(detectSlashTrigger('/'), { startOffset: 0, query: '' })
    assert.deepEqual(detectSlashTrigger('/alp'), { startOffset: 0, query: 'alp' })
    assert.deepEqual(detectSlashTrigger('帮我用 /'), { startOffset: 4, query: '' })
    assert.deepEqual(detectSlashTrigger('帮我用 /my-sk'), { startOffset: 4, query: 'my-sk' })
    assert.deepEqual(detectSlashTrigger('第一行\n/foo'), { startOffset: 4, query: 'foo' })
    assert.deepEqual(detectSlashTrigger('制表\t/bar'), { startOffset: 3, query: 'bar' })

    // URL 与路径绝不触发
    assert.equal(detectSlashTrigger('https://'), null)
    assert.equal(detectSlashTrigger('https://example.com/a'), null)
    assert.equal(detectSlashTrigger('foo/bar'), null)
    assert.equal(detectSlashTrigger('src/main'), null)
    assert.equal(detectSlashTrigger('帮我用 /foo bar'), null)
    assert.equal(detectSlashTrigger('帮我用 /foo/bar'), null)
  })

  it('sorts slash suggestions by name prefix, then name substring, then description substring', () => {
    const skills = [
      makeSkill('zeta', '包含 chart 图表说明'),
      makeSkill('my-chart', '名字子串命中'),
      makeSkill('chart-pro', '前缀命中较晚'),
      makeSkill('chart-alpha', '前缀命中较早'),
      makeSkill('unrelated', '完全不匹配'),
    ]
    assert.deepEqual(
      filterSkillsForSlash(skills, 'chart').map((s) => s.name),
      ['chart-alpha', 'chart-pro', 'my-chart', 'zeta']
    )
    assert.deepEqual(
      filterSkillsForSlash(skills, '').map((s) => s.name),
      ['chart-alpha', 'chart-pro', 'my-chart', 'unrelated', 'zeta']
    )
  })

  it('serializes segments cleanly with automatic spacing and deduplicated skillIds', () => {
    assert.deepEqual(serializeComposerSegments([{ kind: 'skill', id: 'global:alpha', name: 'alpha' }]), {
      text: '/alpha',
      skillIds: ['global:alpha'],
    })

    assert.deepEqual(
      serializeComposerSegments([
        { kind: 'text', text: '帮我用' },
        { kind: 'skill', id: 'global:alpha', name: 'alpha' },
        { kind: 'text', text: '和' },
        { kind: 'skill', id: 'imported:beta', name: 'beta' },
        { kind: 'skill', id: 'global:alpha', name: 'alpha' },
        { kind: 'text', text: '分析' },
      ]),
      {
        text: '帮我用 /alpha 和 /beta /alpha 分析',
        skillIds: ['global:alpha', 'imported:beta'],
      }
    )

    assert.deepEqual(
      serializeComposerSegments([
        { kind: 'skill', id: 'global:alpha', name: 'alpha' },
        { kind: 'text', text: '\n继续解释' },
      ]),
      { text: '/alpha\n继续解释', skillIds: ['global:alpha'] }
    )

    assert.deepEqual(serializeComposerSegments([{ kind: 'text', text: '   ' }]), { text: '', skillIds: [] })
  })
})
