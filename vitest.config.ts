import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src/renderer/src', import.meta.url))
    }
  },
  test: {
    include: ['src/shared/**/*.test.ts', 'src/main/**/*.test.ts', 'src/renderer/src/**/*.test.ts'],
    environment: 'node',
    // 长任务用例（真实子进程/压缩）单文件可达 14s，给足余量
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})
