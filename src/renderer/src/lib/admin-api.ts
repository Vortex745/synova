import type { RagApi } from '../../../shared/protocol'

// 后台接口的安装点：Electron 页面不安装（后台已迁出），网页后台在渲染前装 web 实现
let current: RagApi | null = null

export function setAdminApi(api: RagApi): void {
  current = api
}

export function getAdminApi(): RagApi {
  if (!current) throw new Error('后台接口尚未初始化')
  return current
}
