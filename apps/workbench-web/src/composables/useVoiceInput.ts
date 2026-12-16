import { computed, onScopeDispose, ref } from 'vue'

import { speechStreamUrl } from '@/api/speech'
import { PCM_FRAME_BYTES, PCM_SAMPLE_RATE, startPcmCapture, type PcmCapture } from '@/audio/pcm-capture'

/**
 * 员工端语音输入会话（语音输入方案 5.2、5.3）。状态：
 * idle → requesting_mic（首次只弹授权）→ capturing（已在采集、尚未建连）→ connecting → recording → finalizing → idle。
 *
 * - `press()` 必须在按下手势的同步阶段调用：同步创建 AudioContext 并发起 getUserMedia，不 await 任何东西。
 * - 建连后到上游 `ready` 前的音频全部留在浏览器（实测就绪约 2 秒，加上移动端按住 500ms 会超过方案原写的 2 秒）；
 *   服务端就绪前最多收 3 秒，所以就绪前一帧都不发，就绪后按 3200 字节一帧依次发出。
 * - 松手早于 `ready` 时，等就绪、发完缓存再发 `stop`；4.5 秒兜底从真正发出 `stop` 起算。
 * - 只有正常 `completed` 才算完整结果（可自动发送）；兜底超时、连接中断都只交出已识别的文字。
 */

export type VoiceState = 'idle' | 'requesting_mic' | 'capturing' | 'connecting' | 'recording' | 'finalizing'

export interface VoiceResult {
  text: string
  /** 收到正常 `completed`；否则是兜底或中断时拼出的文字，只填不发。 */
  complete: boolean
}

export interface VoiceSocket {
  binaryType: string
  readyState: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  send(data: string | ArrayBufferLike | ArrayBufferView): void
  close(code?: number, reason?: string): void
}

export interface VoiceInputDependencies {
  capture(onFrame: (frame: Uint8Array) => void): PcmCapture
  socket(url: string): VoiceSocket
  /** 只弹系统授权，拿到后立即释放音轨。 */
  requestMicPermission(): Promise<void>
  permissionState(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'>
  streamUrl(): string
  now(): number
}

export interface VoiceInputOptions {
  maxDurationSeconds: () => number
  onResult: (result: VoiceResult) => void
  onError: (message: string) => void
  /** 建连失败（含握手被拒：浏览器只看到 1006）时，供调用方刷新语音能力。 */
  onUnavailable?: () => void
  languageHints?: string[]
  dependencies?: Partial<VoiceInputDependencies>
}

export const FINISH_FALLBACK_MS = 4_500
/** 建连后等上游就绪的上限（服务端连上游最多等 8 秒）；超时按服务不可用结束，不会一直停在“识别中”。 */
export const READY_TIMEOUT_MS = 10_000
const BYTES_PER_SECOND = PCM_SAMPLE_RATE * 2
const SOCKET_OPEN = 1

const UNAVAILABLE_MESSAGE = '语音识别服务暂时不可用，请稍后重试'
const DENIED_MESSAGE = '麦克风权限已被拒绝，请在系统设置中开启'
const NO_DEVICE_MESSAGE = '没有找到可用的麦克风'
const START_FAILED_MESSAGE = '无法启动麦克风'

// 本页已拿到麦克风授权：不支持 permissions.query 的旧版 Safari / WebView 不会每次都先弹授权。
let micGranted = false

export const defaultVoiceDependencies: VoiceInputDependencies = {
  capture: startPcmCapture,
  socket: url => new WebSocket(url) as unknown as VoiceSocket,
  async requestMicPermission() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach(track => track.stop())
  },
  async permissionState() {
    try {
      const status = await navigator.permissions?.query({ name: 'microphone' as PermissionName })
      return status?.state ?? 'unknown'
    } catch {
      return 'unknown'
    }
  },
  streamUrl: () => speechStreamUrl(),
  now: () => performance.now(),
}

/** 已定稿文字与新句之间：两侧都是拉丁字母或数字时加空格，中文直接相连（与服务端一致）。 */
export function joinSpeechText(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  return /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? `${left} ${right}` : `${left}${right}`
}

export function useVoiceInput(options: VoiceInputOptions) {
  const deps: VoiceInputDependencies = { ...defaultVoiceDependencies, ...options.dependencies }
  const state = ref<VoiceState>('idle')
  const committedText = ref('')
  const partialText = ref('')
  const elapsedMs = ref(0)
  const active = computed(() => state.value !== 'idle' && state.value !== 'requesting_mic')

  let capture: PcmCapture | null = null
  let socket: VoiceSocket | null = null
  let buffered: Uint8Array[] = []
  let capturedBytes = 0
  let ready = false
  let stopRequested = false
  let stopSent = false
  let pressedAt = 0
  let ticker: ReturnType<typeof setInterval> | undefined
  let fallback: ReturnType<typeof setTimeout> | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  let session = 0

  const maxBytes = () => Math.floor(options.maxDurationSeconds()) * BYTES_PER_SECOND

  /** 进入语音入口时预查授权；查询失败（旧 Safari）按未知处理，首次按下只弹授权。 */
  async function prepare() {
    if (micGranted) return
    if (await deps.permissionState() === 'granted') micGranted = true
  }

  /**
   * 按下：已授权时同步开始采集并返回 `true`；未授权时只弹授权、返回 `false`（这次不录音）。
   * 必须在手势的同步阶段调用。
   */
  function press(): boolean {
    if (state.value !== 'idle') return false
    if (!micGranted) {
      state.value = 'requesting_mic'
      deps.requestMicPermission()
        .then(() => { micGranted = true })
        .catch((error: unknown) => options.onError(micErrorMessage(error)))
        .finally(() => { if (state.value === 'requesting_mic') state.value = 'idle' })
      return false
    }
    const current = ++session
    reset()
    pressedAt = deps.now()
    state.value = 'capturing'
    try {
      capture = deps.capture(frame => onFrame(current, frame))
    } catch (error) {
      cleanup()
      options.onError(micErrorMessage(error))
      return false
    }
    capture.started.catch((error: unknown) => {
      if (current !== session) return
      if (isPermissionError(error)) micGranted = false
      cleanup()
      options.onError(micErrorMessage(error))
    })
    ticker = setInterval(() => { elapsedMs.value = deps.now() - pressedAt }, 200)
    return true
  }

  /** 建立语音连接（桌面点按后立即调用；移动端按住满 500ms 才调用）。 */
  function connect() {
    if (state.value !== 'capturing') return
    const current = session
    state.value = 'connecting'
    let ws: VoiceSocket
    try {
      ws = deps.socket(deps.streamUrl())
    } catch {
      return failBeforeReady(current)
    }
    socket = ws
    readyTimer = setTimeout(() => failBeforeReady(current), READY_TIMEOUT_MS)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      if (current !== session) return
      ws.send(JSON.stringify({ type: 'start', languageHints: options.languageHints ?? ['zh', 'en'] }))
    }
    ws.onmessage = event => onMessage(current, event)
    ws.onerror = () => undefined
    ws.onclose = () => onClose(current)
  }

  /** 松手 / 再次点按：停止采集，就绪后发 `stop` 等终稿。 */
  function release() {
    if (state.value === 'capturing') {
      // 还没建连（移动端不足 500ms 由调用方先判 cancel）：直接建连收尾。
      connect()
    }
    if (state.value !== 'connecting' && state.value !== 'recording') return
    capture?.stop()
    stopTicker()
    stopRequested = true
    state.value = 'finalizing'
    if (ready) sendStop(session)
  }

  /** 取消：断开连接、释放麦克风，不交出任何文字。 */
  function cancel() {
    if (state.value === 'idle') return
    if (state.value === 'requesting_mic') return
    if (socket && socket.readyState === SOCKET_OPEN) {
      try { socket.send(JSON.stringify({ type: 'cancel' })) } catch { /* 连接已断 */ }
    }
    cleanup()
  }

  function onFrame(current: number, frame: Uint8Array) {
    if (current !== session || stopRequested) return
    const room = maxBytes() - capturedBytes
    if (room <= 0) return
    const chunk = frame.byteLength > room ? frame.subarray(0, room - (room % 2)) : frame
    capturedBytes += chunk.byteLength
    if (ready && socket?.readyState === SOCKET_OPEN) socket.send(chunk)
    else buffered.push(chunk)
    // 到单次最长时长：停止采集并收尾（服务端也会按 max_duration 正常结束）。
    if (capturedBytes >= maxBytes()) release()
  }

  function onMessage(current: number, event: MessageEvent) {
    if (current !== session || typeof event.data !== 'string') return
    let message: { type?: string; text?: string; committedText?: string }
    try {
      message = JSON.parse(event.data) as typeof message
    } catch {
      return
    }
    if (message.type === 'ready') {
      ready = true
      if (readyTimer) clearTimeout(readyTimer)
      readyTimer = undefined
      if (state.value === 'connecting') state.value = 'recording'
      for (const chunk of buffered.splice(0)) {
        for (let offset = 0; offset < chunk.byteLength; offset += PCM_FRAME_BYTES) socket!.send(chunk.subarray(offset, offset + PCM_FRAME_BYTES))
      }
      if (stopRequested) sendStop(current)
    } else if (message.type === 'partial') {
      partialText.value = message.text ?? ''
    } else if (message.type === 'final') {
      committedText.value = message.committedText ?? joinSpeechText(committedText.value, message.text ?? '')
      partialText.value = ''
    } else if (message.type === 'completed') {
      finish({ text: (message.text ?? '').trim(), complete: true })
    } else if (message.type === 'error') {
      const text = currentText()
      cleanup()
      options.onError(UNAVAILABLE_MESSAGE)
      if (text) options.onResult({ text, complete: false })
    }
  }

  function onClose(current: number) {
    if (current !== session || state.value === 'idle') return
    if (!ready) return failBeforeReady(current)
    // 没收到 completed 就断开（如空闲超时、网络中断）：只交出已识别的文字。
    finish({ text: currentText(), complete: false })
  }

  function failBeforeReady(current: number) {
    if (current !== session) return
    cleanup()
    options.onError(UNAVAILABLE_MESSAGE)
    options.onUnavailable?.()
  }

  function sendStop(current: number) {
    if (stopSent || current !== session || !socket) return
    stopSent = true
    try { socket.send(JSON.stringify({ type: 'stop' })) } catch { /* 由 onclose 收尾 */ }
    fallback = setTimeout(() => {
      if (current === session) finish({ text: currentText(), complete: false })
    }, FINISH_FALLBACK_MS)
  }

  function finish(result: VoiceResult) {
    cleanup()
    if (result.text) options.onResult(result)
  }

  function currentText() {
    return (partialText.value ? joinSpeechText(committedText.value, partialText.value) : committedText.value).trim()
  }

  function stopTicker() {
    if (ticker) clearInterval(ticker)
    ticker = undefined
  }

  function cleanup() {
    session += 1
    stopTicker()
    if (fallback) clearTimeout(fallback)
    fallback = undefined
    if (readyTimer) clearTimeout(readyTimer)
    readyTimer = undefined
    capture?.stop()
    capture = null
    if (socket) {
      const ws = socket
      socket = null
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try { ws.close(1000) } catch { /* 已关闭 */ }
    }
    state.value = 'idle'
  }

  function reset() {
    buffered = []
    capturedBytes = 0
    ready = false
    stopRequested = false
    stopSent = false
    committedText.value = ''
    partialText.value = ''
    elapsedMs.value = 0
  }

  // 组件卸载（或所在作用域结束）时取消，释放麦克风与连接。
  onScopeDispose(cancel)

  return {
    state,
    active,
    committedText,
    partialText,
    elapsedMs,
    /** 从按下起算的毫秒数（短按判定用）。 */
    heldMs: () => (state.value === 'idle' ? 0 : deps.now() - pressedAt),
    prepare,
    press,
    connect,
    release,
    cancel,
  }
}

function isPermissionError(error: unknown) {
  return error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
}

function micErrorMessage(error: unknown) {
  if (isPermissionError(error)) return DENIED_MESSAGE
  if (error instanceof Error && (error.name === 'NotFoundError' || error.name === 'NotReadableError' || error.name === 'OverconstrainedError')) return NO_DEVICE_MESSAGE
  return START_FAILED_MESSAGE
}

/** 仅供测试：重置本页的麦克风授权记忆。 */
export function resetMicGrantForTests(granted = false) {
  micGranted = granted
}
