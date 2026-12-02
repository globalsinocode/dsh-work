import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * Android 内部分发（移动端方案 v0.1“受控下载页”与 v0.2“应用内更新”）。
 *
 * GitHub Actions 的“Android release”工作流把签名 APK 和 `android-release.json` 发到 GitHub 预发布（tag `android-v*`）；
 * 服务端定时同步最新一版到本地目录，员工下载页和 App 检查更新都从这里取，手机不直接访问 GitHub。
 * 目录里也可以手工放 `latest.json` 和 APK（没有 GitHub 访问的部署或本机验证）。
 */

export const ANDROID_MANIFEST_ASSET = 'android-release.json'
const LATEST_FILE = 'latest.json'
const APK_FILE_PATTERN = /^dsh-work-android-[0-9]+\.[0-9]+\.[0-9]+\.apk$/
const RELEASE_TAG_PATTERN = /^android-v([0-9]+)\.([0-9]+)\.([0-9]+)$/
const MAX_APK_BYTES = 300 * 1024 * 1024

export interface AndroidReleaseManifest {
  versionCode: number
  versionName: string
  /** 低于这个版本号的 App 必须更新后才能继续使用。 */
  minSupportedVersionCode: number
  apkFile: string
  sha256: string
  size: number
  releaseNotes: string
  publishedAt: string
}

/** 校验发布清单；任何字段不符合都视为无效发布，不对外提供。 */
export function parseAndroidManifest(value: unknown): AndroidReleaseManifest | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const versionCode = record.versionCode
  const minSupported = record.minSupportedVersionCode ?? 0
  const { versionName, apkFile, sha256, size } = record
  if (!Number.isSafeInteger(versionCode) || (versionCode as number) < 1) return null
  if (!Number.isSafeInteger(minSupported) || (minSupported as number) < 0 || (minSupported as number) > (versionCode as number)) return null
  if (typeof versionName !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(versionName)) return null
  if (typeof apkFile !== 'string' || !APK_FILE_PATTERN.test(apkFile)) return null
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null
  if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > MAX_APK_BYTES) return null
  const releaseNotes = typeof record.releaseNotes === 'string' ? record.releaseNotes.slice(0, 2000) : ''
  const publishedAt = typeof record.publishedAt === 'string' && !Number.isNaN(Date.parse(record.publishedAt)) ? record.publishedAt : ''
  return {
    versionCode: versionCode as number,
    versionName,
    minSupportedVersionCode: minSupported as number,
    apkFile,
    sha256,
    size: size as number,
    releaseNotes,
    publishedAt,
  }
}

/** 本地发布目录：`latest.json` + 对应的 APK。 */
export class AndroidReleaseStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  /** 当前可下载的版本；目录为空、清单无效或 APK 缺失时返回 null。 */
  async current(): Promise<AndroidReleaseManifest | null> {
    let manifest: AndroidReleaseManifest | null
    try {
      manifest = parseAndroidManifest(JSON.parse(await readFile(join(this.directory, LATEST_FILE), 'utf8')))
    } catch {
      return null
    }
    if (!manifest) return null
    const file = await stat(join(this.directory, manifest.apkFile)).catch(() => null)
    return file?.isFile() && file.size === manifest.size ? manifest : null
  }

  /** 只开放当前清单登记的 APK，不按任意文件名读目录。 */
  async openApk(fileName: string): Promise<{ manifest: AndroidReleaseManifest; stream: Readable } | null> {
    const manifest = await this.current()
    if (!manifest || manifest.apkFile !== fileName) return null
    return { manifest, stream: createReadStream(join(this.directory, manifest.apkFile)) }
  }

  /** 先落 APK 再原子替换清单；只保留新版和上一版 APK（正在下载上一版的人不受影响）。 */
  async install(manifest: AndroidReleaseManifest, writeApk: (path: string) => Promise<void>) {
    await mkdir(this.directory, { recursive: true })
    const previous = await this.current()
    const temporaryApk = join(this.directory, `.${manifest.apkFile}.${process.pid}.partial`)
    try {
      await writeApk(temporaryApk)
      await rename(temporaryApk, join(this.directory, manifest.apkFile))
    } finally {
      await rm(temporaryApk, { force: true })
    }
    const temporaryManifest = join(this.directory, `.${LATEST_FILE}.${process.pid}.partial`)
    await writeFile(temporaryManifest, `${JSON.stringify(manifest, null, 2)}\n`)
    await rename(temporaryManifest, join(this.directory, LATEST_FILE))
    const keep = new Set([manifest.apkFile, previous?.apkFile])
    for (const name of await readdir(this.directory)) {
      if (APK_FILE_PATTERN.test(name) && !keep.has(name)) await rm(join(this.directory, name), { force: true })
    }
  }
}

interface GitHubAsset { name?: unknown; state?: unknown; browser_download_url?: unknown }
interface GitHubRelease { tag_name?: unknown; draft?: unknown; author?: { login?: unknown }; assets?: unknown }

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export interface AndroidReleaseSyncOptions {
  /** `owner/name`，公开仓库（与 Mac mini 发布监视器相同，匿名访问 GitHub API）。 */
  repository: string
  store: AndroidReleaseStore
  fetch?: Fetch
  log?: (message: string) => void
  apiBase?: string
}

/** 从 GitHub 预发布同步最新 Android 版本到本地目录。 */
export class AndroidReleaseSync {
  private readonly options: AndroidReleaseSyncOptions
  private readonly fetch: Fetch
  private running: Promise<AndroidReleaseManifest | null> | null = null

  constructor(options: AndroidReleaseSyncOptions) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) throw new Error(`无效的 GitHub 仓库：${options.repository}`)
    this.options = options
    this.fetch = options.fetch ?? fetch
  }

  /** 同步一次；已是最新或没有可用发布时不改动目录。返回同步后的当前版本。 */
  syncOnce(): Promise<AndroidReleaseManifest | null> {
    this.running ??= this.sync().finally(() => { this.running = null })
    return this.running
  }

  /** 启动后同步一次，之后按间隔重复；失败只记日志，下次再试。 */
  start(intervalMs = 15 * 60 * 1000): NodeJS.Timeout {
    const run = () => void this.syncOnce().catch(error => this.options.log?.(`Android 安装包同步失败：${error instanceof Error ? error.message : 'unknown'}`))
    run()
    const timer = setInterval(run, intervalMs)
    timer.unref()
    return timer
  }

  private async sync(): Promise<AndroidReleaseManifest | null> {
    const { store } = this.options
    const current = await store.current()
    const candidate = await this.latestRelease()
    if (!candidate) return current
    const manifest = parseAndroidManifest(await this.getJson(candidate.manifestUrl))
    if (!manifest) throw new Error(`${candidate.tag} 的 ${ANDROID_MANIFEST_ASSET} 无效`)
    if (`android-v${manifest.versionName}` !== candidate.tag) throw new Error(`${candidate.tag} 的版本号与清单不一致`)
    if (current && current.versionCode >= manifest.versionCode) return current
    const apkUrl = candidate.assets.get(manifest.apkFile)
    if (!apkUrl) throw new Error(`${candidate.tag} 缺少 ${manifest.apkFile}`)
    await store.install(manifest, path => this.download(apkUrl, path, manifest))
    this.options.log?.(`Android 安装包已同步：${manifest.versionName}（${manifest.versionCode}）`)
    return manifest
  }

  /** 最新的 Android 预发布：由 GitHub Actions 发布、非草稿、tag 为 android-vX.Y.Z、带清单。 */
  private async latestRelease() {
    const apiBase = this.options.apiBase ?? 'https://api.github.com'
    const releases = await this.getJson(`${apiBase}/repos/${this.options.repository}/releases?per_page=50`)
    if (!Array.isArray(releases)) throw new Error('GitHub 返回的发布列表格式不对')
    let best: { tag: string; order: number; manifestUrl: string; assets: Map<string, string> } | null = null
    for (const release of releases as GitHubRelease[]) {
      const tag = typeof release.tag_name === 'string' ? release.tag_name : ''
      const match = RELEASE_TAG_PATTERN.exec(tag)
      if (!match || release.draft !== false || release.author?.login !== 'github-actions[bot]') continue
      const assets = new Map<string, string>()
      for (const asset of (Array.isArray(release.assets) ? release.assets : []) as GitHubAsset[]) {
        if (typeof asset.name === 'string' && asset.state === 'uploaded' && typeof asset.browser_download_url === 'string'
          && asset.browser_download_url.startsWith('https://')) assets.set(asset.name, asset.browser_download_url)
      }
      const manifestUrl = assets.get(ANDROID_MANIFEST_ASSET)
      if (!manifestUrl) continue
      const order = Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3])
      if (!best || order > best.order) best = { tag, order, manifestUrl, assets }
    }
    return best
  }

  private async getJson(url: string): Promise<unknown> {
    const response = await this.fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-work-android-release-sync' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`请求 ${new URL(url).pathname} 返回 HTTP ${response.status}`)
    return response.json()
  }

  /** 边下边算 SHA-256；大小或摘要不符时丢弃。 */
  private async download(url: string, path: string, manifest: AndroidReleaseManifest) {
    const response = await this.fetch(url, {
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'dsh-work-android-release-sync' },
      signal: AbortSignal.timeout(10 * 60_000),
    })
    if (!response.ok || !response.body) throw new Error(`下载 ${manifest.apkFile} 返回 HTTP ${response.status}`)
    const hash = createHash('sha256')
    let size = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length
        if (size > manifest.size) return callback(new Error(`${manifest.apkFile} 超过清单登记的大小`))
        hash.update(chunk)
        callback(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), meter, createWriteStream(path, { mode: 0o644 }))
    if (size !== manifest.size) throw new Error(`${manifest.apkFile} 大小与清单不符`)
    if (hash.digest('hex') !== manifest.sha256) throw new Error(`${manifest.apkFile} 的 SHA-256 与清单不符`)
  }
}
