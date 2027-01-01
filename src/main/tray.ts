import * as electron from 'electron'
import type { Tray } from 'electron'

function getElectronTrayApis(): {
  Menu?: typeof electron.Menu
  Tray?: typeof electron.Tray
  nativeImage?: typeof electron.nativeImage
} {
  try {
    const Menu = electron.Menu
    const Tray = electron.Tray
    const nativeImage = electron.nativeImage
    if (
      typeof Menu?.buildFromTemplate !== 'function' ||
      typeof Tray !== 'function' ||
      typeof nativeImage?.createFromBuffer !== 'function'
    ) {
      return {}
    }
    return { Menu, Tray, nativeImage }
  } catch {
    return {}
  }
}

/**
 * 纯内存构造 16×16 单色菱形图标（RGBA Buffer），零外部 .ico/.png 资源文件依赖，
 * 确保 Windows / macOS / Linux 打包与开发态都稳定渲染系统托盘图标。
 */
function buildTrayIcon(nativeImageApi: typeof electron.nativeImage): electron.NativeImage {
  const size = 16
  const buf = Buffer.alloc(size * size * 4, 0)
  const center = 7.5
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.abs(x - center) + Math.abs(y - center)
      const isOuter = dist <= 6.2
      const isInnerHole = dist <= 2.4
      if (isOuter && !isInnerHole) {
        const idx = (y * size + x) * 4
        // 深炭色高对比图标，浅/深任务栏均清晰可见
        buf[idx] = 24
        buf[idx + 1] = 24
        buf[idx + 2] = 27
        buf[idx + 3] = 255
      }
    }
  }
  return nativeImageApi.createFromBuffer(buf, { width: size, height: size })
}

export interface AppTrayHandle {
  updateStatus: (summary: { enabled: boolean; connectedCount: number; activeAutomations?: number }) => void
  destroy: () => void
}

export function createAppTray(options: { onShowWindow: () => void; onQuit: () => void }): AppTrayHandle | null {
  const { Menu, Tray: ElectronTray, nativeImage } = getElectronTrayApis()
  if (!ElectronTray || !Menu || !nativeImage) return null
  let tray: Tray | null = null
  try {
    tray = new ElectronTray(buildTrayIcon(nativeImage))
  } catch {
    return null
  }

  let imStatusLabel = 'IM 入口：未启用'
  let automationStatusLabel: string | null = null

  const rebuildMenu = (): void => {
    if (!tray || tray.isDestroyed()) return
    const statusItems: electron.MenuItemConstructorOptions[] = [{ label: imStatusLabel, enabled: false }]
    if (automationStatusLabel) {
      statusItems.push({ label: automationStatusLabel, enabled: false })
    }
    const menu = Menu.buildFromTemplate([
      { label: '打开 Synova', click: options.onShowWindow },
      { type: 'separator' },
      ...statusItems,
      { type: 'separator' },
      { label: '彻底退出', click: options.onQuit },
    ])
    tray.setContextMenu(menu)
    const tooltipParts = [imStatusLabel]
    if (automationStatusLabel) tooltipParts.push(automationStatusLabel)
    tray.setToolTip(`Synova · ${tooltipParts.join(' · ')}`)
  }

  tray.on('click', options.onShowWindow)
  tray.on('double-click', options.onShowWindow)
  rebuildMenu()

  return {
    updateStatus: ({ enabled, connectedCount, activeAutomations }) => {
      imStatusLabel = !enabled
        ? 'IM 入口：未启用'
        : connectedCount > 0
          ? `IM 入口：在线（${connectedCount} 通道）`
          : 'IM 入口：已启用（待连接）'
      automationStatusLabel = activeAutomations && activeAutomations > 0 ? `自动化：${activeAutomations} 条启用` : null
      rebuildMenu()
    },
    destroy: () => {
      if (tray && !tray.isDestroyed()) {
        tray.destroy()
      }
      tray = null
    },
  }
}
