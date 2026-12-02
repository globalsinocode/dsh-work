<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import QRCode from 'qrcode'

/**
 * Android App 下载页（docs/design/android-distribution.md）：无需登录，电脑上显示二维码供手机扫码，
 * 手机上直接下载。版本信息来自服务端同步的最新正式包。
 */
interface AndroidRelease {
  available: boolean
  versionName?: string
  releaseNotes?: string
  publishedAt?: string
  size?: number
  downloadPath?: string
}

const release = ref<AndroidRelease | null>(null)
const failed = ref(false)
const qrCode = ref('')
const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent
const isAndroid = /Android/i.test(userAgent)
const isIos = /iPhone|iPad|iPod/i.test(userAgent)
const pageUrl = typeof window === 'undefined' ? '' : `${window.location.origin}/app/android`

const sizeText = computed(() => release.value?.size ? `${(release.value.size / 1024 / 1024).toFixed(1)} MB` : '')
const dateText = computed(() => {
  const value = release.value?.publishedAt
  return value ? new Date(value).toLocaleDateString('zh-CN') : ''
})

async function load() {
  failed.value = false
  try {
    const response = await fetch('/auth/workbench/mobile-app/android', { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new Error(String(response.status))
    release.value = await response.json() as AndroidRelease
  } catch {
    failed.value = true
  }
}

onMounted(async () => {
  void load()
  if (pageUrl) qrCode.value = await QRCode.toDataURL(pageUrl, { width: 220, margin: 1 }).catch(() => '')
})
</script>

<template>
  <main class="android-download">
    <section class="android-download__card" aria-labelledby="android-download-title">
      <h1 id="android-download-title">dsh-work 手机 App</h1>
      <p class="android-download__lead">不用钉钉的同事可以安装 App，在手机上和 AI 同事对话、看群组和通知。目前只有 Android 版。</p>

      <p v-if="failed" class="android-download__state" role="alert">
        暂时无法获取安装包信息。
        <el-button link type="primary" @click="load">重试</el-button>
      </p>
      <p v-else-if="!release" class="android-download__state">正在获取最新版本…</p>
      <p v-else-if="!release.available" class="android-download__state">安装包还没有发布，请联系管理员。</p>
      <template v-else>
        <p class="android-download__version">
          最新版本 {{ release.versionName }}<span v-if="sizeText"> · {{ sizeText }}</span><span v-if="dateText"> · {{ dateText }}</span>
        </p>
        <p v-if="isIos" class="android-download__state">iPhone 暂不支持，请在电脑或钉钉里使用员工工作台。</p>
        <el-button
          v-else
          tag="a"
          type="primary"
          size="large"
          class="android-download__button"
          :href="release.downloadPath"
          download
        >
          下载 Android 安装包
        </el-button>
        <div v-if="release.releaseNotes" class="android-download__notes">
          <h2>本次更新</h2>
          <p>{{ release.releaseNotes }}</p>
        </div>
      </template>

      <div v-if="!isAndroid && !isIos && qrCode" class="android-download__qr">
        <img :src="qrCode" alt="下载页二维码" width="220" height="220">
        <p>用手机浏览器扫码打开本页下载。微信、钉钉里扫码可能无法下载，请选择“在浏览器打开”。</p>
      </div>

      <div class="android-download__help">
        <h2>安装说明</h2>
        <ol>
          <li>用手机自带浏览器下载安装包，下载完成后点击打开。</li>
          <li>如果提示“禁止安装未知来源应用”，按提示允许浏览器（或文件管理）安装应用。</li>
          <li>部分手机会提示“未经检测”或“风险应用”，选择“继续安装”即可；安装包由公司内部发布。</li>
          <li>以后有新版本时，App 会自动提示更新，不需要再来这里下载。</li>
        </ol>
      </div>
    </section>
  </main>
</template>

<style scoped>
.android-download { display: grid; min-height: 100vh; place-items: start center; padding: 48px 16px; background: var(--color-bg-page); }
.android-download__card { width: 100%; max-width: 560px; padding: 32px; border-radius: 16px; background: var(--color-bg-container, #fff); box-shadow: 0 8px 24px rgb(0 0 0 / 6%); }
.android-download h1 { margin: 0 0 8px; font-size: var(--dsh-font-size-page-title); }
.android-download h2 { margin: 0 0 8px; font-size: var(--dsh-font-size-section); }
.android-download__lead { margin: 0 0 24px; color: var(--el-text-color-regular); line-height: 1.6; }
.android-download__version { margin: 0 0 16px; color: var(--el-text-color-secondary); }
.android-download__state { margin: 0 0 16px; }
.android-download__button { width: 100%; }
.android-download__notes { margin-top: 24px; white-space: pre-line; }
.android-download__notes p { margin: 0; line-height: 1.6; }
.android-download__qr { display: grid; justify-items: center; gap: 8px; margin-top: 24px; text-align: center; }
.android-download__qr p { margin: 0; max-width: 360px; color: var(--el-text-color-secondary); font-size: var(--dsh-font-size-caption); line-height: 1.5; }
.android-download__help { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.android-download__help ol { margin: 0; padding-left: 20px; line-height: 1.8; color: var(--el-text-color-regular); }
@media (max-width: 600px) { .android-download { padding: 16px; } .android-download__card { padding: 20px; } }
</style>
