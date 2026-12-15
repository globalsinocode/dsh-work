import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { SpeechSessionManager, type SpeechClient, type SpeechSessionDependencies } from './speech-session-manager.ts'
import type { SpeechUpstream } from './speech-settings.ts'
import type { RealtimeAsrEvent, RealtimeAsrProvider, RealtimeAsrSession, RealtimeAsrSessionOptions } from './speech-types.ts'

const upstream: SpeechUpstream = { provider: 'dashscope', model: 'paraformer-realtime-v2', wsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', apiKey: 'test-key' }

class FakeAsrProvider implements RealtimeAsrProvider {
  opened: RealtimeAsrSessionOptions[] = []
  audioBytes = 0
  finishes = 0
  closes = 0
  emit: (event: RealtimeAsrEvent) => void = () => {}
  failOpen: string | undefined
  /** 未设置时 open 立即成功；设置后等 resolveOpen()。 */
  holdOpen = false
  private pending: (() => void) | undefined
  onFinish: () => void = () => {}

  async open(options: RealtimeAsrSessionOptions, onEvent: (event: RealtimeAsrEvent) => void): Promise<RealtimeAsrSession> {
    this.opened.push(options)
    this.emit = onEvent
    if (this.failOpen) throw new Error(this.failOpen)
    if (this.holdOpen) await new Promise<void>(resolve => { this.pending = resolve })
    return {
      sendAudio: chunk => { this.audioBytes += chunk.byteLength },
      finish: async () => { this.finishes += 1; this.onFinish() },
      close: () => { this.closes += 1 },
    }
  }

  resolveOpen() {
    this.pending?.()
  }
}

class FakeClient implements SpeechClient {
  messages: Record<string, unknown>[] = []
  closed: { code: number; reason: string | undefined } | undefined
  send(message: Record<string, unknown>) { this.messages.push(message) }
  close(code: number, reason?: string) { this.closed = { code, reason } }
  types() { return this.messages.map(message => message.type) }
}

const managers: SpeechSessionManager[] = []
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.closeAll()))
})

function setup(overrides: Partial<SpeechSessionDependencies> = {}) {
  const provider = new FakeAsrProvider()
  const usage: Parameters<SpeechSessionDependencies['recordUsage']>[0][] = []
  const errors: Parameters<SpeechSessionDependencies['recordError']>[0][] = []
  const manager = new SpeechSessionManager({
    provider,
    maxDurationSeconds: () => 10,
    recordUsage: async input => { usage.push(input) },
    recordError: async input => { errors.push(input) },
    ...overrides,
  })
  managers.push(manager)
  return { provider, manager, usage, errors }
}

const flush = () => new Promise(resolve => setImmediate(resolve))
const pcm = (seconds: number) => new Uint8Array(Math.round(seconds * 32_000))
const frames = (seconds: number) => Array.from({ length: Math.round(seconds * 10) }, () => pcm(0.1))

test('stream: start → ready → partial/final → stop → completed with the committed text; usage counts audio seconds', async () => {
  const { provider, manager, usage } = setup()
  const client = new FakeClient()
  const connection = manager.start('U1', upstream, client)!
  connection.onText(JSON.stringify({ type: 'start' }))
  await flush()
  assert.deepEqual(provider.opened[0]!.languageHints, ['zh', 'en'])
  assert.equal(provider.opened[0]!.sampleRate, 16_000)
  for (const frame of frames(2)) connection.onBinary(frame)
  provider.emit({ type: 'partial', text: '帮我查' })
  provider.emit({ type: 'final', text: '帮我查一下上周订单。' })
  provider.emit({ type: 'final', text: 'Thanks.' })
  connection.onText(JSON.stringify({ type: 'stop' }))
  await flush()
  assert.deepEqual(client.types(), ['ready', 'partial', 'final', 'final', 'completed'])
  assert.deepEqual(client.messages.at(-1), { type: 'completed', text: '帮我查一下上周订单。Thanks.', reason: 'user_stop' })
  assert.deepEqual(client.messages[3], { type: 'final', text: 'Thanks.', committedText: '帮我查一下上周订单。Thanks.' })
  assert.equal(client.closed?.code, 1000)
  assert.equal(provider.audioBytes, 64_000)
  assert.deepEqual(usage, [{ userId: 'U1', provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 2, outcome: 'completed' }])
  assert.equal(manager.activeCount, 0)
})

test('one session per user; the slot is released after the first ends', async () => {
  const { manager } = setup()
  const first = manager.start('U1', upstream, new FakeClient())!
  const second = new FakeClient()
  assert.equal(manager.start('U1', upstream, second), null)
  assert.deepEqual(second.messages[0]?.code, 'speech_concurrency_limit')
  assert.equal(second.closed?.code, 1008)
  assert.ok(manager.start('U2', upstream, new FakeClient()))
  first.onText(JSON.stringify({ type: 'cancel' }))
  assert.ok(manager.start('U1', upstream, new FakeClient()))
})

test('language hints: whitelist only, defaults to zh and en', async () => {
  const { provider, manager } = setup()
  const ok = manager.start('U1', upstream, new FakeClient())!
  ok.onText(JSON.stringify({ type: 'start', languageHints: ['yue', 'en'] }))
  await flush()
  assert.deepEqual(provider.opened[0]!.languageHints, ['yue', 'en'])
  ok.onText(JSON.stringify({ type: 'cancel' }))
  for (const languageHints of [['xx'], [], 'zh', ['zh', 'zh']]) {
    const client = new FakeClient()
    manager.start('U1', upstream, client)!.onText(JSON.stringify({ type: 'start', languageHints }))
    assert.equal(client.messages[0]?.code, 'speech_invalid_frame', JSON.stringify(languageHints))
    assert.equal(client.closed?.code, 1007)
  }
  assert.equal(provider.opened.length, 1)
})

test('max duration: audio beyond the limit is dropped and the session completes normally', async () => {
  const { provider, manager, usage } = setup({ maxDurationSeconds: () => 1 })
  const client = new FakeClient()
  const connection = manager.start('U1', upstream, client)!
  connection.onText(JSON.stringify({ type: 'start' }))
  await flush()
  provider.emit({ type: 'partial', text: '没说完的' })
  for (const frame of frames(1.5)) connection.onBinary(frame)
  await flush()
  assert.equal(provider.audioBytes, 32_000)
  assert.equal(provider.finishes, 1)
  assert.deepEqual(client.messages.at(-1), { type: 'completed', text: '没说完的', reason: 'max_duration' })
  assert.equal(usage[0]!.audioSeconds, 1)
  assert.equal(usage[0]!.outcome, 'completed')
})

test('stop before ready (browser behaviour): audio the browser sends after ready still reaches the upstream, then completes', async () => {
  const { provider, manager, usage } = setup({ stopDrainIdleMs: 30 })
  provider.holdOpen = true
  provider.onFinish = () => provider.emit({ type: 'final', text: '好的。' })
  const client = new FakeClient()
  const connection = manager.start('U1', upstream, client)!
  connection.onText(JSON.stringify({ type: 'start' }))
  connection.onText(JSON.stringify({ type: 'stop' }))
  provider.resolveOpen()
  await flush()
  await flush()
  assert.deepEqual(client.types(), ['ready'])
  // 浏览器收到 ready 后补发缓存的音频。
  for (const frame of frames(0.5)) connection.onBinary(frame)
  assert.equal(provider.finishes, 0)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(provider.audioBytes, 16_000)
  assert.deepEqual(client.messages.at(-1), { type: 'completed', text: '好的。', reason: 'user_stop' })
  assert.equal(usage[0]!.audioSeconds, 0.5)
})

test('stop before ready: audio sent before ready is also kept, and the drain is capped', async () => {
  const { provider, manager } = setup({ stopDrainIdleMs: 1_000, stopDrainMaxMs: 40 })
  provider.holdOpen = true
  const client = new FakeClient()
  const connection = manager.start('U1', upstream, client)!
  connection.onText(JSON.stringify({ type: 'start' }))
  for (const frame of frames(0.2)) connection.onBinary(frame)
  connection.onText(JSON.stringify({ type: 'stop' }))
  provider.resolveOpen()
  await flush()
  await flush()
  assert.equal(provider.audioBytes, 6_400)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(client.types(), ['ready', 'completed'])
})

test('too much audio before ready, oversized or odd-length frames are rejected', async () => {
  const { provider, manager } = setup({ preReadyBufferBytes: 1000 })
  provider.holdOpen = true
  const buffered = new FakeClient()
  const connection = manager.start('U1', upstream, buffered)!
  connection.onText(JSON.stringify({ type: 'start' }))
  connection.onBinary(new Uint8Array(800))
  connection.onBinary(new Uint8Array(800))
  assert.equal(buffered.messages[0]?.code, 'speech_invalid_frame')
  provider.holdOpen = false
  for (const frame of [new Uint8Array(33 * 1024), new Uint8Array(3)]) {
    const client = new FakeClient()
    const session = manager.start('U2', upstream, client)!
    session.onText(JSON.stringify({ type: 'start' }))
    await flush()
    session.onBinary(frame)
    assert.equal(client.messages.at(-1)?.code, 'speech_invalid_frame')
  }
  for (const text of ['not json', JSON.stringify({ type: 'nope' })]) {
    const client = new FakeClient()
    manager.start('U3', upstream, client)!.onText(text)
    assert.equal(client.messages.at(-1)?.code, 'speech_invalid_frame')
  }
})

test('idle timeout ends as canceled without completed, so the client never auto-sends', async () => {
  const { manager, usage } = setup({ idleTimeoutMs: 20 })
  const client = new FakeClient()
  const connection = manager.start('U1', upstream, client)!
  connection.onText(JSON.stringify({ type: 'start' }))
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(!client.types().includes('completed'))
  assert.deepEqual(client.closed, { code: 1000, reason: 'idle_timeout' })
  assert.equal(usage[0]!.outcome, 'canceled')
  assert.equal(manager.activeCount, 0)
})

test('upstream failure: error to the client, error record without text, usage as error', async () => {
  const { provider, manager, usage, errors } = setup()
  provider.failOpen = 'DashScope handshake rejected: HTTP 401'
  const client = new FakeClient()
  manager.start('U1', upstream, client)!.onText(JSON.stringify({ type: 'start' }))
  await flush()
  assert.deepEqual(client.messages, [{ type: 'error', code: 'speech_upstream_unavailable', message: '语音识别服务暂时不可用，请稍后重试' }])
  assert.equal(client.closed?.code, 1011)
  assert.deepEqual(errors, [{ userId: 'U1', code: 'speech_upstream_unavailable', detail: 'DashScope handshake rejected: HTTP 401' }])
  assert.equal(usage[0]!.outcome, 'error')

  provider.failOpen = undefined
  const midway = new FakeClient()
  const connection = manager.start('U1', upstream, midway)!
  connection.onText(JSON.stringify({ type: 'start' }))
  await flush()
  provider.emit({ type: 'final', text: '敏感内容' })
  provider.emit({ type: 'error', detail: 'CLIENT_ERROR: request timeout' })
  assert.equal(midway.messages.at(-1)?.code, 'speech_upstream_unavailable')
  assert.ok(errors.every(entry => !entry.detail.includes('敏感内容')))
  assert.equal(provider.closes, 1)
})

test('cancel and browser disconnect release the upstream and record canceled', async () => {
  const { provider, manager, usage } = setup()
  const cancel = manager.start('U1', upstream, new FakeClient())!
  cancel.onText(JSON.stringify({ type: 'start' }))
  await flush()
  cancel.onText(JSON.stringify({ type: 'cancel' }))
  const dropped = manager.start('U2', upstream, new FakeClient())!
  dropped.onText(JSON.stringify({ type: 'start' }))
  await flush()
  dropped.onClose()
  assert.equal(provider.closes, 2)
  assert.deepEqual(usage.map(entry => entry.outcome), ['canceled', 'canceled'])
})

test('closeAll closes every session with 1001 and waits for usage writes', async () => {
  let written = 0
  const { manager } = setup({ recordUsage: async () => { await new Promise(resolve => setTimeout(resolve, 10)); written += 1 } })
  const clients = [new FakeClient(), new FakeClient()]
  manager.start('U1', upstream, clients[0]!)!.onText(JSON.stringify({ type: 'start' }))
  manager.start('U2', upstream, clients[1]!)
  await flush()
  await manager.closeAll()
  assert.deepEqual(clients.map(client => client.closed), [{ code: 1001, reason: 'server_shutdown' }, { code: 1001, reason: 'server_shutdown' }])
  assert.equal(written, 2)
  assert.equal(manager.activeCount, 0)
})
