import '@fontsource-variable/inter'
import '@fontsource-variable/plus-jakarta-sans'
import '@fontsource-variable/jetbrains-mono'
import 'streamdown/styles.css'
import './index.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { ThemeProvider } from '@/components/theme-provider.tsx'
import { LocaleProvider } from '@/lib/i18n'
import { warmBundledFonts } from '@/lib/typography'

warmBundledFonts()

const MESSAGES = {
  alert: { dismiss: '关闭提示' },
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <LocaleProvider locale="zh-CN" messages={MESSAGES}>
        <App />
      </LocaleProvider>
    </ThemeProvider>
  </StrictMode>
)

// 动效与流式调参面板默认隐藏；需要时设置 VITE_SHOW_DEV_TUNERS=true 后启动开发构建。
// 生产构建里 import.meta.env.DEV 为 false，整块被移除。
if (import.meta.env.DEV && import.meta.env.VITE_SHOW_DEV_TUNERS === 'true') {
  void import('./components/dev/motion-tuner').then((module) => module.mountMotionTuner())
  void import('./components/dev/stream-tuner').then((module) => module.mountStreamTuner())
}
