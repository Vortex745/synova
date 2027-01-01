import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { ADMIN_PORT_DEFAULT } from './src/shared/admin.ts'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'child-guard': resolve(__dirname, 'src/main/sandbox/child-guard-entry.ts'),
          worker: resolve(__dirname, 'src/main/tasks/worker-entry.ts'),
        },
        output: {
          // pi SDK 是纯 ESM 包（exports 无 require 条件），主进程必须以 ESM 输出加载它
          format: 'es',
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
      },
    },
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          admin: resolve(__dirname, 'src/renderer/admin.html'),
        },
      },
    },
    server: {
      proxy: {
        '/api': `http://127.0.0.1:${Number(process.env.SYNOVA_ADMIN_PORT ?? ADMIN_PORT_DEFAULT)}`,
      },
    },
  },
})
