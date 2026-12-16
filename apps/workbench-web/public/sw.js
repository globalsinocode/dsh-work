/* global self, caches */
/*
 * 退役的 Service Worker（不要在页面里注册它）。
 *
 * 2026-10 的 PWA 版本曾在员工端与管理端注册 /sw.js，它缓存入口页并接管之后打开的页面。
 * 之后的版本去掉了 PWA，/sw.js 回落为入口页（text/html），浏览器更新检查失败，旧 Worker 一直生效：
 * 新标签页仍是旧界面，地址不存在于旧路由时显示“页面不存在”（例如员工 OAuth 的 /oauth/mcp/start）。
 *
 * 浏览器检查更新时取到这个文件：安装即生效，清空本站缓存并注销自己，再重新加载它控制的页面。
 * 没有 fetch 处理，生效期间请求照常走网络。
 * 管理端 public/sw.js 与本文件相同。
 */
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  // 三步各自兜住失败：先注销（最要紧，之后不再接管页面），清缓存失败也照样重新加载页面。
  // 重新加载会丢掉这些旧页面里还没发出的输入；它们运行的是旧版前端，不重新加载会继续出错。
  event.waitUntil((async () => {
    await self.registration.unregister().catch(() => undefined)
    try {
      const keys = await caches.keys()
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => undefined)))
    } catch {
      // 缓存留着也不再被使用：Worker 已注销，没有谁再读它。
    }
    const windows = await self.clients.matchAll({ type: 'window' }).catch(() => [])
    await Promise.all(windows.map((client) => client.navigate(client.url).catch(() => undefined)))
  })())
})
