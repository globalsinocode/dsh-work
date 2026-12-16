import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

import { PcmFramer } from '@/audio/pcm-capture'
import { FINISH_FALLBACK_MS, READY_TIMEOUT_MS, joinSpeechText, resetMicGrantForTests, useVoiceInput, type VoiceResult, type VoiceSocket } from '@/composables/useVoiceInput'

class FakeSocket implements VoiceSocket {
  binaryType = 'blob'
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  sent: Array<string | Uint8Array> = []
  closed = false
  send(data: string | ArrayBufferLike | ArrayBufferView) {
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer))
  }
  close() { this.closed = true; this.readyState = 3 }
  open() { this.readyState = 1; this.onopen?.(new Event('open')) }
  receive(message: object) { this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) })) }
  drop() { this.readyState = 3; this.onclose?.(new CloseEvent('close', { code: 1006 })) }
  texts() { return this.sent.filter((item): item is string => typeof item === 'string').map(item => JSON.parse(item) as { type: string }) }
  audioBytes() { return this.sent.filter((item): item is Uint8Array => typeof item !== 'string').reduce((sum, item) => sum + item.byteLength, 0) }
  audioFrames() { return this.sent.filter((item): item is Uint8Array => typeof item !== 'string') }
}

function setup(overrides: { permission?: 'granted' | 'prompt' | 'unknown'; maxSeconds?: number; captureError?: Error; captureThrows?: Error; requestError?: Error } = {}) {
  let clock = 0
  const sockets: FakeSocket[] = []
  const captures: Array<{ emit: (bytes: number) => void; stopped: boolean }> = []
  const results: VoiceResult[] = []
  const errors: string[] = []
  const unavailable = vi.fn()
  const requestMicPermission = vi.fn(() => (overrides.requestError ? Promise.reject(overrides.requestError) : Promise.resolve()))
  const scope = effectScope()
  const voice = scope.run(() => useVoiceInput({
    maxDurationSeconds: () => overrides.maxSeconds ?? 60,
    onResult: result => results.push(result),
    onError: message => errors.push(message),
    onUnavailable: unavailable,
    dependencies: {
      capture(onFrame) {
        if (overrides.captureThrows) throw overrides.captureThrows
        const handle = { stopped: false, emit: (bytes: number) => { if (!handle.stopped) onFrame(new Uint8Array(bytes)) } }
        captures.push(handle)
        return { started: overrides.captureError ? Promise.reject(overrides.captureError) : Promise.resolve(), stop: () => { handle.stopped = true } }
      },
      socket() {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
      requestMicPermission,
      permissionState: async () => overrides.permission ?? 'granted',
      streamUrl: () => 'wss://example.test/api/workbench/v1/speech/stream',
      now: () => clock,
    },
  }))!
  return {
    voice, sockets, captures, results, errors, unavailable, requestMicPermission, scope,
    advance(ms: number) { clock += ms; vi.advanceTimersByTime(ms) },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  resetMicGrantForTests(false)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useVoiceInput', () => {
  it('first press only asks for the microphone; the next press records', async () => {
    const h = setup({ permission: 'prompt' })
    await h.voice.prepare()
    expect(h.voice.press()).toBe(false)
    expect(h.voice.state.value).toBe('requesting_mic')
    expect(h.captures).toHaveLength(0)
    await vi.runAllTimersAsync()
    expect(h.voice.state.value).toBe('idle')
    expect(h.voice.press()).toBe(true)
    expect(h.captures).toHaveLength(1)
    expect(h.voice.state.value).toBe('capturing')
  })

  it('a permission query that throws (old Safari) falls back to asking once, then remembers the grant', async () => {
    const h = setup({ permission: 'unknown' })
    await h.voice.prepare()
    expect(h.voice.press()).toBe(false)
    await vi.runAllTimersAsync()
    expect(h.requestMicPermission).toHaveBeenCalledTimes(1)
    expect(h.voice.press()).toBe(true)
    h.voice.cancel()
    expect(h.voice.press()).toBe(true)
    expect(h.requestMicPermission).toHaveBeenCalledTimes(1)
  })

  it('a denied permission shows the settings hint and records nothing', async () => {
    const h = setup({ permission: 'prompt', requestError: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) })
    h.voice.press()
    await vi.runAllTimersAsync()
    expect(h.errors).toEqual(['麦克风权限已被拒绝，请在系统设置中开启'])
    expect(h.voice.state.value).toBe('idle')
  })

  it('buffers every frame until ready (no audio before ready), then flushes in 3200-byte frames and streams', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    for (let index = 0; index < 5; index += 1) h.captures[0]!.emit(3200)
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    for (let index = 0; index < 25; index += 1) h.captures[0]!.emit(3200)
    expect(socket.texts()).toEqual([{ type: 'start', languageHints: ['zh', 'en'] }])
    expect(socket.audioBytes()).toBe(0)
    socket.receive({ type: 'ready' })
    expect(h.voice.state.value).toBe('recording')
    expect(socket.audioBytes()).toBe(30 * 3200)
    expect(socket.audioFrames().every(frame => frame.byteLength <= 3200)).toBe(true)
    h.captures[0]!.emit(3200)
    expect(socket.audioBytes()).toBe(31 * 3200)
  })

  it('normal flow: partial and final update the live text; completed yields a complete result and releases everything', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    socket.receive({ type: 'partial', text: '帮我' })
    expect(h.voice.partialText.value).toBe('帮我')
    socket.receive({ type: 'final', text: '帮我查订单。', committedText: '帮我查订单。' })
    expect(h.voice.committedText.value).toBe('帮我查订单。')
    h.advance(1_000)
    h.voice.release()
    expect(h.voice.state.value).toBe('finalizing')
    expect(h.captures[0]!.stopped).toBe(true)
    expect(socket.texts().at(-1)).toEqual({ type: 'stop' })
    socket.receive({ type: 'completed', text: '帮我查订单。', reason: 'user_stop' })
    expect(h.results).toEqual([{ text: '帮我查订单。', complete: true }])
    expect(h.voice.state.value).toBe('idle')
    expect(socket.closed).toBe(true)
  })

  it('release before ready: stop waits for ready and the buffered audio, and the 4.5 s fallback starts from stop', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.captures[0]!.emit(3200)
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    h.advance(600)
    h.voice.release()
    expect(socket.texts().map(item => item.type)).toEqual(['start'])
    h.advance(3_000)
    expect(h.results).toEqual([])
    socket.receive({ type: 'ready' })
    expect(socket.audioBytes()).toBe(3200)
    expect(socket.texts().map(item => item.type)).toEqual(['start', 'stop'])
    socket.receive({ type: 'partial', text: '好的' })
    // 兜底从发出 stop 起算：就绪前等的 3 秒不计入。
    h.advance(FINISH_FALLBACK_MS - 1)
    expect(h.results).toEqual([])
    h.advance(1)
    expect(h.results).toEqual([{ text: '好的', complete: false }])
  })

  it('no ready within the limit: ends as unavailable instead of staying on 识别中', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    h.sockets[0]!.open()
    h.advance(600)
    h.voice.release()
    expect(h.voice.state.value).toBe('finalizing')
    h.advance(READY_TIMEOUT_MS)
    expect(h.voice.state.value).toBe('idle')
    expect(h.errors).toEqual(['语音识别服务暂时不可用，请稍后重试'])
    expect(h.unavailable).toHaveBeenCalledTimes(1)
    expect(h.sockets[0]!.closed).toBe(true)
  })

  it('a capture that throws synchronously (no AudioContext) resets with a start-failure message; voice keeps working', async () => {
    const h = setup({ captureThrows: new Error('浏览器不支持 AudioContext') })
    await h.voice.prepare()
    expect(h.voice.press()).toBe(false)
    expect(h.voice.state.value).toBe('idle')
    expect(h.errors).toEqual(['无法启动麦克风'])
    expect(h.voice.press()).toBe(false)
    expect(h.errors).toHaveLength(2)
  })

  it('no completed within 4.5 s: committed text plus the last partial is handed over, not complete', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    socket.receive({ type: 'final', text: 'Hello', committedText: 'Hello' })
    socket.receive({ type: 'partial', text: 'world' })
    h.advance(800)
    h.voice.release()
    h.advance(FINISH_FALLBACK_MS - 1)
    expect(h.results).toEqual([])
    h.advance(1)
    expect(h.results).toEqual([{ text: 'Hello world', complete: false }])
    expect(socket.closed).toBe(true)
  })

  it('a close before ready reports unavailable (the handshake status is invisible to the browser)', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    h.sockets[0]!.drop()
    expect(h.errors).toEqual(['语音识别服务暂时不可用，请稍后重试'])
    expect(h.unavailable).toHaveBeenCalledTimes(1)
    expect(h.captures[0]!.stopped).toBe(true)
    expect(h.voice.state.value).toBe('idle')
  })

  it('a close after ready without completed (idle timeout, network) hands over recognised text without auto-send', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    socket.receive({ type: 'final', text: '查一下库存', committedText: '查一下库存' })
    socket.drop()
    expect(h.results).toEqual([{ text: '查一下库存', complete: false }])
  })

  it('an upstream error message shows the error and keeps any recognised text as a fill', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    socket.receive({ type: 'partial', text: '帮我' })
    socket.receive({ type: 'error', code: 'speech_upstream_unavailable', message: 'x' })
    expect(h.errors).toEqual(['语音识别服务暂时不可用，请稍后重试'])
    expect(h.results).toEqual([{ text: '帮我', complete: false }])
  })

  it('cancel sends cancel, closes the socket, stops the microphone and yields nothing', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    socket.receive({ type: 'partial', text: '不要了' })
    h.voice.cancel()
    expect(socket.texts().at(-1)).toEqual({ type: 'cancel' })
    expect(socket.closed).toBe(true)
    expect(h.captures[0]!.stopped).toBe(true)
    socket.receive({ type: 'completed', text: '不要了', reason: 'user_stop' })
    expect(h.results).toEqual([])
  })

  it('cancel before connecting never opens a socket (short mobile press)', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.captures[0]!.emit(3200)
    h.voice.cancel()
    expect(h.sockets).toHaveLength(0)
    expect(h.captures[0]!.stopped).toBe(true)
  })

  it('max duration: audio past the limit is not sent and the session stops itself', async () => {
    const h = setup({ maxSeconds: 1 })
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    const socket = h.sockets[0]!
    socket.open()
    socket.receive({ type: 'ready' })
    for (let index = 0; index < 12; index += 1) h.captures[0]!.emit(3200)
    expect(socket.audioBytes()).toBe(32_000)
    expect(h.voice.state.value).toBe('finalizing')
    expect(socket.texts().at(-1)).toEqual({ type: 'stop' })
  })

  it('a microphone that fails to start (no device) shows a message and resets', async () => {
    const h = setup({ captureError: Object.assign(new Error('none'), { name: 'NotFoundError' }) })
    await h.voice.prepare()
    h.voice.press()
    await Promise.resolve()
    await Promise.resolve()
    expect(h.errors).toEqual(['没有找到可用的麦克风'])
    expect(h.voice.state.value).toBe('idle')
  })

  it('unmount cancels a live session and releases the microphone', async () => {
    const h = setup()
    await h.voice.prepare()
    h.voice.press()
    h.voice.connect()
    h.sockets[0]!.open()
    h.scope.stop()
    expect(h.captures[0]!.stopped).toBe(true)
    expect(h.sockets[0]!.closed).toBe(true)
  })
})

describe('PcmFramer', () => {
  it('interpolates a ramp correctly across batch boundaries (48 kHz → 16 kHz picks every third sample)', () => {
    const frames: Uint8Array[] = []
    const framer = new PcmFramer(48_000, frame => frames.push(frame))
    const total = 4_800 * 3
    const ramp = Float32Array.from({ length: total }, (_, index) => index / total)
    // 不整齐的批次，跨批次处要用上一批的最后一个样本。
    for (let offset = 0, size = 127; offset < total; offset += size, size = size === 127 ? 333 : 127) framer.push(ramp.slice(offset, offset + size))
    const samples = new Int16Array(frames.flatMap(frame => [...new Int16Array(frame.buffer)]))
    expect(samples.length).toBeGreaterThanOrEqual(3_200)
    for (let index = 0; index < 3_200; index += 1) {
      expect(Math.abs(samples[index]! - (index * 3 / total) * 0x7fff)).toBeLessThanOrEqual(1)
    }
  })

  it('resamples 48 kHz to 16 kHz Int16 frames of 3200 bytes across batches', () => {
    const frames: Uint8Array[] = []
    const framer = new PcmFramer(48_000, frame => frames.push(frame))
    for (let batch = 0; batch < 10; batch += 1) framer.push(new Float32Array(2048).fill(0.5))
    // 20480 输入样本 ≈ 6826 输出样本 → 4 整帧（每帧 1600 样本）。
    expect(frames).toHaveLength(4)
    expect(frames.every(frame => frame.byteLength === 3200)).toBe(true)
    const samples = new Int16Array(frames[1]!.buffer)
    expect(Math.abs(samples[100]! - 0.5 * 0x7fff)).toBeLessThan(2)
  })

  it('clamps and keeps the sign', () => {
    const frames: Uint8Array[] = []
    const framer = new PcmFramer(16_000, frame => frames.push(frame))
    framer.push(new Float32Array(1700).fill(-2))
    const samples = new Int16Array(frames[0]!.buffer)
    expect(samples[10]).toBe(-0x8000)
  })
})

describe('joinSpeechText', () => {
  it('adds a space only between Latin tokens', () => {
    expect(joinSpeechText('Hello', 'world')).toBe('Hello world')
    expect(joinSpeechText('你好', '世界')).toBe('你好世界')
    expect(joinSpeechText('', '你好')).toBe('你好')
  })
})
