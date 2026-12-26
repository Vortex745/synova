import type { SkillCardView } from '../../../../shared/protocol.ts'

export type ComposerSegment = { kind: 'text'; text: string } | { kind: 'skill'; id: string; name: string }

export interface SlashTrigger {
  startOffset: number
  query: string
}

/**
 * Detect whether text before caret ends with an active slash command trigger.
 * Triggers only when `/` is at text start or immediately after whitespace,
 * and contains no whitespace or second `/` before the caret.
 */
export function detectSlashTrigger(textBeforeCaret: string): SlashTrigger | null {
  const slashIndex = textBeforeCaret.lastIndexOf('/')
  if (slashIndex === -1) return null
  if (slashIndex > 0 && !/\s/.test(textBeforeCaret[slashIndex - 1]!)) return null
  const query = textBeforeCaret.slice(slashIndex + 1)
  if (/\s/.test(query) || query.includes('/')) return null
  return { startOffset: slashIndex, query }
}

/**
 * Rank slash-menu skills: name prefix first, name substring second,
 * description substring third; ties sort deterministically by name.
 */
export function filterSkillsForSlash(skills: readonly SkillCardView[], query: string): SkillCardView[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return [...skills].sort((a, b) => a.name.localeCompare(b.name))
  }
  const ranked: Array<{ skill: SkillCardView; rank: number }> = []
  for (const skill of skills) {
    const nameLower = skill.name.toLowerCase()
    if (nameLower.startsWith(normalized)) {
      ranked.push({ skill, rank: 0 })
    } else if (nameLower.includes(normalized)) {
      ranked.push({ skill, rank: 1 })
    } else if (skill.description.toLowerCase().includes(normalized)) {
      ranked.push({ skill, rank: 2 })
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name))
  return ranked.map((item) => item.skill)
}

/**
 * Serialize inline composer segments into clean prompt text (`/<name>` tokens)
 * and deduplicated skill IDs in order of first appearance.
 */
export function serializeComposerSegments(segments: readonly ComposerSegment[]): {
  text: string
  skillIds: string[]
} {
  let out = ''
  let prevWasSkill = false
  const seen = new Set<string>()
  const skillIds: string[] = []

  for (const segment of segments) {
    if (segment.kind === 'text') {
      if (!segment.text) continue
      if (prevWasSkill && out.length > 0 && !/\s$/.test(out) && !/^\s/.test(segment.text)) {
        out += ' '
      }
      out += segment.text
      prevWasSkill = false
      continue
    }
    if (out.length > 0 && !/\s$/.test(out)) {
      out += ' '
    }
    out += `/${segment.name}`
    if (!seen.has(segment.id)) {
      seen.add(segment.id)
      skillIds.push(segment.id)
    }
    prevWasSkill = true
  }

  return { text: out.trim(), skillIds }
}

export function slashItemElementId(menuId: string, skillName: string): string {
  return `${menuId}-item-${skillName}`
}
