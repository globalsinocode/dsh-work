import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { AndroidReleaseStore, AndroidReleaseSync, parseAndroidManifest, type AndroidReleaseManifest } from './android-releases.ts'
import { Router } from '../../http/router.ts'
import { registerMobileAppRoutes } from '../../http/mobile-app-routes.ts'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function tempStore() {
  const directory = await mkdtemp(join(tmpdir(), 'android-releases-'))
  directories.push(directory)
  return new AndroidReleaseStore(directory)
}

function manifestFor(versionName: string, apk: Buffer, extra: Partial<AndroidReleaseManifest> = {}): AndroidReleaseManifest {
  const [major, minor, patch] = versionName.split('.').map(Number) as [number, number, number]
  return {
    versionCode: major * 1_000_000 + minor * 1_000 + patch,
    versionName,
    minSupportedVersionCode: 0,
    apkFile: `dsh-work-android-${versionName}.apk`,
    sha256: createHash('sha256').update(apk).digest('hex'),
    size: apk.length,
    releaseNotes: '修复若干问题',
    publishedAt: '2026-11-29T10:00:00Z',
    ...extra,
  }
}

/** GitHub 发布接口的替身：按 URL 返回 JSON 或文件内容，并记录请求。 */
function fakeGitHub(releases: unknown[], files: Record<string, Buffer | unknown>) {
  const requested: string[] = []
  const fetch = async (url: string) => {
    requested.push(url)
    if (url.startsWith('https://api.github.com/repos/acme/app/releases')) return Response.json(releases)
    const body = files[url]
    if (body === undefined) return new Response('missing', { status: 404 })
    return Buffer.isBuffer(body) ? new Response(new Uint8Array(body)) : Response.json(body)
  }
  return { fetch, requested }
}

function release(versionName: string, extra: Record<string, unknown> = {}) {
  const base = `https://github.com/acme/app/releases/download/android-v${versionName}`
  return {
    tag_name: `android-v${versionName}`,
    draft: false,
    prerelease: true,
    author: { login: 'github-actions[bot]' },
    assets: [
      { name: 'android-release.json', state: 'uploaded', browser_download_url: `${base}/android-release.json` },
      { name: `dsh-work-android-${versionName}.apk`, state: 'uploaded', browser_download_url: `${base}/dsh-work-android-${versionName}.apk` },
    ],
    ...extra,
  }
}

const assetUrl = (versionName: string, name: string) => `https://github.com/acme/app/releases/download/android-v${versionName}/${name}`

test('parseAndroidManifest rejects unsafe file names, bad digests and inconsistent versions', () => {
  const good = manifestFor('0.2.0', Buffer.from('apk'))
  assert.deepEqual(parseAndroidManifest(good), good)
  assert.equal(parseAndroidManifest({ ...good, apkFile: '../../etc/passwd' }), null)
  assert.equal(parseAndroidManifest({ ...good, sha256: 'abc' }), null)
  assert.equal(parseAndroidManifest({ ...good, minSupportedVersionCode: good.versionCode + 1 }), null)
  assert.equal(parseAndroidManifest({ ...good, versionCode: 0 }), null)
  assert.equal(parseAndroidManifest(null), null)
})

test('sync downloads the newest GitHub Actions Android release, verifies it and keeps one previous APK', async () => {
  const store = await tempStore()
  const apk1 = Buffer.from('apk-0.1.0')
  const apk2 = Buffer.from('apk-0.2.0')
  const apk3 = Buffer.from('apk-0.2.1')
  const m1 = manifestFor('0.1.0', apk1)
  const m2 = manifestFor('0.2.0', apk2)
  const m3 = manifestFor('0.2.1', apk3, { minSupportedVersionCode: 2000 })

  let github = fakeGitHub([release('0.1.0')], {
    [assetUrl('0.1.0', 'android-release.json')]: m1,
    [assetUrl('0.1.0', m1.apkFile)]: apk1,
  })
  await new AndroidReleaseSync({ repository: 'acme/app', store, fetch: github.fetch }).syncOnce()
  assert.deepEqual(await store.current(), m1)

  github = fakeGitHub([
    // 服务端版本发布、草稿、非 Actions 发布者都不算。
    { tag_name: 'v2026.11.29-01', draft: false, author: { login: 'github-actions[bot]' }, assets: [] },
    release('9.9.9', { draft: true }),
    release('8.8.8', { author: { login: 'someone' } }),
    release('0.2.0'),
    release('0.2.1'),
  ], {
    [assetUrl('0.2.0', 'android-release.json')]: m2,
    [assetUrl('0.2.0', m2.apkFile)]: apk2,
    [assetUrl('0.2.1', 'android-release.json')]: m3,
    [assetUrl('0.2.1', m3.apkFile)]: apk3,
  })
  const sync = new AndroidReleaseSync({ repository: 'acme/app', store, fetch: github.fetch })
  assert.deepEqual(await sync.syncOnce(), m3)
  assert.deepEqual(await store.current(), m3)
  assert.ok(!github.requested.some(url => url.includes('9.9.9') || url.includes('8.8.8')))
  // 0.1.0 已是上一版之前的版本，被清理；目录里不留临时文件。
  assert.deepEqual((await readdir(store.directory)).sort(), [m1.apkFile, m3.apkFile, 'latest.json'].sort())

  // 已是最新：不再下载 APK。
  github.requested.length = 0
  await sync.syncOnce()
  assert.ok(!github.requested.some(url => url.endsWith('.apk')))
})

test('sync refuses an APK whose digest does not match and leaves the current version in place', async () => {
  const store = await tempStore()
  const apk = Buffer.from('real')
  const manifest = manifestFor('0.3.0', apk)
  const github = fakeGitHub([release('0.3.0')], {
    [assetUrl('0.3.0', 'android-release.json')]: manifest,
    [assetUrl('0.3.0', manifest.apkFile)]: Buffer.from('fake'),
  })
  await assert.rejects(new AndroidReleaseSync({ repository: 'acme/app', store, fetch: github.fetch }).syncOnce(), /SHA-256/)
  assert.equal(await store.current(), null)
  assert.deepEqual(await readdir(store.directory), [])
})

test('sync refuses a manifest whose version does not match the release tag', async () => {
  const store = await tempStore()
  const apk = Buffer.from('apk')
  const manifest = manifestFor('0.4.0', apk)
  const github = fakeGitHub([release('0.5.0')], {
    [assetUrl('0.5.0', 'android-release.json')]: manifest,
  })
  await assert.rejects(new AndroidReleaseSync({ repository: 'acme/app', store, fetch: github.fetch }).syncOnce(), /不一致/)
})

test('download routes describe the current release and stream only the registered APK, without a session', async () => {
  const store = await tempStore()
  const router = new Router()
  registerMobileAppRoutes(router, store)
  const server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}/auth/workbench/mobile-app/android`
  try {
    assert.deepEqual(await (await fetch(base)).json(), { available: false })

    const apk = Buffer.from('signed-apk-bytes')
    const manifest = manifestFor('0.2.0', apk, { minSupportedVersionCode: 1000 })
    await store.install(manifest, path => writeFile(path, apk))
    const info = await (await fetch(base)).json() as Record<string, unknown>
    assert.equal(info.available, true)
    assert.equal(info.versionCode, 2000)
    assert.equal(info.minSupportedVersionCode, 1000)
    assert.equal(info.downloadPath, `/auth/workbench/mobile-app/android/${manifest.apkFile}`)

    const download = await fetch(`http://127.0.0.1:${address.port}${info.downloadPath as string}`)
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'application/vnd.android.package-archive')
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), apk)

    assert.equal((await fetch(`${base}/dsh-work-android-0.1.0.apk`)).status, 404)
    assert.equal((await fetch(`${base}/latest.json`)).status, 404)
    assert.equal(JSON.parse(await readFile(join(store.directory, 'latest.json'), 'utf8')).versionName, '0.2.0')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
