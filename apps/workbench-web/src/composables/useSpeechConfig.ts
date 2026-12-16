import { computed, ref } from 'vue'

import { workbenchApi } from '@/api/client'
import { audioCaptureSupported } from '@/audio/pcm-capture'

/**
 * 语音输入能力（语音输入方案 3.1、5.2）：管理端已开启、页面是安全上下文、浏览器能录音才可用。
 * 全页共用一份；每个输入框挂载时刷新（管理端开关随之生效），同一时刻只发一次请求。
 * 刷新失败（网络抖动）沿用上次拿到的结果，避免录音中入口消失；从未拿到过则按不可用处理。
 */
const config = ref<{ enabled: boolean; maxDurationSeconds: number } | null>(null)
let inflight: Promise<void> | null = null

export function speechSupported(): boolean {
  return typeof window !== 'undefined'
    && window.isSecureContext === true
    && typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof WebSocket !== 'undefined'
    && audioCaptureSupported()
}

export function refreshSpeechConfig(): Promise<void> {
  if (!speechSupported()) return Promise.resolve()
  inflight ??= workbenchApi.getSpeechConfig()
    .then(value => { config.value = { enabled: value.enabled, maxDurationSeconds: value.maxDurationSeconds } })
    .catch(() => undefined)
    .finally(() => { inflight = null })
  return inflight
}

export function useSpeechConfig() {
  return {
    available: computed(() => Boolean(config.value?.enabled) && speechSupported()),
    maxDurationSeconds: computed(() => config.value?.maxDurationSeconds ?? 60),
    refresh: refreshSpeechConfig,
  }
}
