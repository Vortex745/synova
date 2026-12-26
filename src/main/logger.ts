import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import log from 'electron-log/node'

// 主进程日志边界（基于 electron-log/node）：默认关闭文件输出，防止 Vitest 单测污染真实用户目录；
// 应用启动时在 main/index.ts 调一次 initLogger 落盘到 userData/logs/main.log 并启用未捕获异常记录。

const DEFAULT_MAX_SIZE = 5 * 1024 * 1024 // 5 MB，超限后由 electron-log 归档为 main.old.log

log.transports.file.level = false
log.transports.console.level = 'warn'

export interface AppLogger {
  debug: (...params: unknown[]) => void
  info: (...params: unknown[]) => void
  warn: (...params: unknown[]) => void
  error: (...params: unknown[]) => void
}

export interface InitLoggerOptions {
  logsDir: string
  isDev?: boolean
  maxSize?: number
  catchErrors?: boolean
}

export function initLogger(options: InitLoggerOptions): string {
  mkdirSync(options.logsDir, { recursive: true })
  const logFilePath = join(options.logsDir, 'main.log')
  const level = options.isDev ? 'debug' : 'info'

  log.transports.file.resolvePathFn = () => logFilePath
  log.transports.file.maxSize = options.maxSize ?? DEFAULT_MAX_SIZE
  log.transports.file.level = level
  log.transports.console.level = level

  if (options.catchErrors !== false) {
    log.errorHandler.startCatching({ showDialog: false })
  }

  return logFilePath
}

export function createLogger(scope: string): AppLogger {
  return log.scope(scope)
}

export function getLogFilePath(): string {
  return log.transports.file.getFile().path
}

export function resetLoggerForTest(): void {
  log.errorHandler.stopCatching()
  log.transports.file.level = false
  log.transports.console.level = 'warn'
}
