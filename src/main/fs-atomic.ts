import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// 多进程并发种子文件发布：先完整写临时文件再 linkSync 原子挂名。
// linkSync 在目标已存在时返回 EEXIST，绝不覆盖用户改过的文件；读方要么看不到文件、要么读到完整 inode。
export function writeFileIfAbsentAtomic(filePath: string, content: string): boolean {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' })
    try {
      linkSync(tmpPath, filePath)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
  } finally {
    rmSync(tmpPath, { force: true })
  }
}
