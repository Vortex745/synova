import '@fontsource-variable/inter'
import '@fontsource-variable/plus-jakarta-sans'
import '@fontsource-variable/jetbrains-mono'
import './index.css'

import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { createWebAdminApi } from '@/admin/web-admin-api'
import { AdminView } from '@/components/admin/admin-view'
import { ThemeProvider } from '@/components/theme-provider'
import { getAdminApi, setAdminApi } from '@/lib/admin-api'
import { LocaleProvider } from '@/lib/i18n'
import { warmBundledFonts } from '@/lib/typography'
import { useRagStore } from '@/stores/rag-store'

warmBundledFonts()
setAdminApi(createWebAdminApi())

// 免登治理后台：挂载即拉取概览/文档/导入记录，并持续监听前台触发的 SSE 导入事件
function AdminApp() {
  const bootstrap = useRagStore((s) => s.bootstrap)
  const applyImportEvent = useRagStore((s) => s.applyImportEvent)

  useEffect(() => {
    bootstrap()
    return getAdminApi().onRagImportEvent(applyImportEvent)
  }, [bootstrap, applyImportEvent])

  return <AdminView />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <LocaleProvider locale="zh-CN" messages={{ alert: { dismiss: '关闭提示' } }}>
        <AdminApp />
      </LocaleProvider>
    </ThemeProvider>
  </StrictMode>
)
