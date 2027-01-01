import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import { writeFileIfAbsentAtomic } from './fs-atomic.ts'

test('writeFileIfAbsentAtomic never overwrites existing file and cleans temp files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-atomic-'))
  try {
    const target = join(dir, 'nested', 'SKILL.md')
    assert.equal(writeFileIfAbsentAtomic(target, 'first-writer'), true)
    assert.equal(writeFileIfAbsentAtomic(target, 'second-writer'), false)
    assert.equal(readFileSync(target, 'utf8'), 'first-writer')
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['SKILL.md'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('4 concurrent OS processes publishing the same seed file never throw EPERM or expose partial content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-atomic-mp-'))
  const target = join(dir, 'agent', 'skills', 'shared.md')
  const moduleUrl = pathToFileURL(join(import.meta.dirname, 'fs-atomic.ts')).href
  try {
    const payloads = Array.from({ length: 4 }, (_, idx) => `WRITER-${idx}:` + `${idx}-`.repeat(20_000))
    const results = await Promise.all(
      payloads.map(
        (content) =>
          new Promise<string>((resolve, reject) => {
            const script = `const { writeFileIfAbsentAtomic } = await import(process.env.ATOMIC_MOD_URL);
try {
  for (let k = 0; k < 15; k++) writeFileIfAbsentAtomic(process.env.ATOMIC_TARGET, process.env.ATOMIC_PAYLOAD);
  process.exit(0);
} catch (err) { console.error(err && err.stack || err); process.exit(3); }`
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
              stdio: ['ignore', 'ignore', 'pipe'],
              env: { ...process.env, ATOMIC_MOD_URL: moduleUrl, ATOMIC_TARGET: target, ATOMIC_PAYLOAD: content },
            })
            let stderr = ''
            child.stderr?.on('data', (d) => {
              stderr += String(d)
            })
            child.on('exit', (code) =>
              code === 0 ? resolve(content) : reject(new Error(`child exit ${code}: ${stderr}`))
            )
            child.on('error', reject)
          })
      )
    )
    const finalText = readFileSync(target, 'utf8')
    assert.ok(results.includes(finalText), 'final file equals one complete writer payload (no partial interleave)')
    assert.equal(finalText.length, payloads[0]!.length)
    const leftovers = readdirSync(join(dir, 'agent', 'skills')).filter((f) => f.includes('.tmp-'))
    assert.deepEqual(leftovers, [], 'no temporary files left behind')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
