import type { Router } from './router.ts'
import { notFound } from '../domain/request-errors.ts'
import type { AndroidReleaseStore } from '../modules/mobile-app/android-releases.ts'

const ANDROID_BASE = '/auth/workbench/mobile-app/android'

/**
 * Android 内部分发（不需要登录）：员工端下载页、扫码下载和 App 检查更新共用。
 * 安装包不含任何密钥，仓库本身公开；放在 /auth 下与登录页同样无需会话即可访问。
 */
export function registerMobileAppRoutes(router: Router, store: AndroidReleaseStore) {
  router.get(ANDROID_BASE, async () => {
    const manifest = await store.current()
    if (!manifest) return { available: false }
    return {
      available: true,
      versionCode: manifest.versionCode,
      versionName: manifest.versionName,
      minSupportedVersionCode: manifest.minSupportedVersionCode,
      releaseNotes: manifest.releaseNotes,
      publishedAt: manifest.publishedAt,
      size: manifest.size,
      sha256: manifest.sha256,
      downloadPath: `${ANDROID_BASE}/${manifest.apkFile}`,
    }
  })

  router.get(`${ANDROID_BASE}/:file`, async (_request, context, response) => {
    const opened = await store.openApk(context.params.file ?? '')
    if (!opened) throw notFound('没有这个安装包，请回到下载页获取最新版本')
    const { manifest, stream } = opened
    response.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': String(manifest.size),
      'Content-Disposition': `attachment; filename="${manifest.apkFile}"`,
      // 文件名带版本号，内容不变。
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    })
    await new Promise<void>((resolve) => {
      stream.once('error', () => { response.destroy(); resolve() })
      response.once('close', () => { stream.destroy(); resolve() })
      stream.pipe(response)
    })
    return undefined
  })
}
