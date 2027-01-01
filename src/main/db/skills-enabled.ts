import { eq } from 'drizzle-orm'
import type { AppDb } from './client.ts'
import { settings } from './schema.ts'

export const SKILLS_ENABLED_MAP_KEY = 'skills.enabledMap'

export function getSkillsEnabledMap(db: AppDb): Record<string, boolean> {
  const raw = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, SKILLS_ENABLED_MAP_KEY))
    .get()?.value
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function setSkillsEnabledMap(db: AppDb, map: Record<string, boolean>): void {
  db.insert(settings)
    .values({ key: SKILLS_ENABLED_MAP_KEY, value: JSON.stringify(map) })
    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(map) } })
    .run()
}
