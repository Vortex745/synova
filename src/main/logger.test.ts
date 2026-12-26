import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { createLogger, getLogFilePath, initLogger, resetLoggerForTest } from './logger.ts'

const tempDirs: string[] = []

function makeLogsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synova-logger-'))
  tempDirs.push(dir)
  return join(dir, 'logs')
}

afterEach(() => {
  resetLoggerForTest()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('main logger (electron-log)', () => {
  it('writes scoped log lines to userData/logs/main.log', () => {
    const logsDir = makeLogsDir()
    const filePath = initLogger({ logsDir, isDev: true, catchErrors: false })
    assert.equal(filePath, join(logsDir, 'main.log'))
    assert.equal(getLogFilePath(), filePath)

    const chatLog = createLogger('chat')
    const adminLog = createLogger('admin')
    chatLog.info('router ready')
    adminLog.warn('slow request', { ms: 420 })

    const content = readFileSync(filePath, 'utf8')
    assert.match(content, /\[info\]\s+\(chat\)\s+router ready/)
    assert.match(content, /\[warn\]\s+\(admin\)\s+slow request/)
    assert.match(content, /420/)
  })

  it('filters debug logs when isDev is false', () => {
    const logsDir = makeLogsDir()
    const filePath = initLogger({ logsDir, isDev: false, catchErrors: false })

    const log = createLogger('memory')
    log.debug('verbose trace hidden in prod')
    log.info('consolidation complete')

    const content = readFileSync(filePath, 'utf8')
    assert.doesNotMatch(content, /verbose trace hidden in prod/)
    assert.match(content, /consolidation complete/)
  })

  it('archives main.log to main.old.log once maxSize is exceeded', () => {
    const logsDir = makeLogsDir()
    const filePath = initLogger({ logsDir, isDev: true, maxSize: 120, catchErrors: false })

    const log = createLogger('main')
    log.info('a'.repeat(160))
    log.info('after-rotation-entry')

    const oldPath = join(logsDir, 'main.old.log')
    assert.equal(existsSync(oldPath), true)
    assert.match(readFileSync(oldPath, 'utf8'), /a{160}/)
    assert.match(readFileSync(filePath, 'utf8'), /after-rotation-entry/)
  })
})
