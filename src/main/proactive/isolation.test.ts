import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, test } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')

function listTsFilesRecursive(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listTsFilesRecursive(full))
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      out.push(full)
    }
  }
  return out
}

describe('proactive architectural isolation', () => {
  test('policy.ts has zero domain holiday/category words and zero Electron/DB/IM imports', () => {
    const content = readFileSync(join(ROOT, 'src/main/proactive/policy.ts'), 'utf8')
    assert.doesNotMatch(
      content,
      /(?:春节|清明|节气|生日|周末|补班|holiday|festival|birthday|weekend|qingming|solar-term|lunar)/i
    )
    assert.doesNotMatch(content, /from\s+['"](?:electron|drizzle-orm|[^'"]*\/im\/|[^'"]*\/db\/|[^'"]*\/store\.ts)/)
  })

  test('generator.ts has zero IM or Electron imports', () => {
    const content = readFileSync(join(ROOT, 'src/main/proactive/generator.ts'), 'utf8')
    assert.doesNotMatch(content, /from\s+['"](?:electron|[^'"]*\/im\/)/)
  })

  test('delivery.ts has zero LLM or SiliconFlow imports', () => {
    const content = readFileSync(join(ROOT, 'src/main/proactive/delivery.ts'), 'utf8')
    assert.doesNotMatch(content, /(?:siliconflow|generator|chatComplete|openai|anthropic)/i)
  })

  test('existing modules have zero reverse imports from proactive/', () => {
    const modules = ['chat', 'im', 'memory', 'rag', 'db', 'automations']
    const offenders: string[] = []
    for (const mod of modules) {
      const files = listTsFilesRecursive(join(ROOT, 'src/main', mod))
      for (const file of files) {
        const text = readFileSync(file, 'utf8')
        if (/from\s+['"][^'"]*proactive\//.test(text)) {
          offenders.push(file)
        }
      }
    }
    assert.deepEqual(offenders, [])
  })
})
