import { isInContainer } from '@/container/host'

/** 打开管理后台（与员工端同机部署时按约定端口推断地址）。两种模式的头像菜单与窄屏“我的”共用。 */
export function openAdminConsole() {
  const baseUrl = siblingApplicationUrl(import.meta.env.VITE_ADMIN_URL, '4180')
  window.location.assign(`${baseUrl}/overview`)
}

function siblingApplicationUrl(configured: string | undefined, port: string) {
  if (configured) return configured.replace(/\/$/, '')
  const url = new URL(window.location.href)
  url.port = port
  return url.origin
}

/** 手机 App 下载页入口：App 和钉钉里不显示（已经在手机上用）。 */
export function canOfferAppDownload() {
  return !isInContainer()
}

/** 在新标签页打开下载页（`href` 为路由解析后的地址）。 */
export function openAppDownload(href: string) {
  window.open(href, '_blank', 'noopener')
}
