import type { SpeechSessionOutcome } from './postgres-speech-usage-store.ts'
import type { SpeechUpstream } from './speech-settings.ts'
import {
  SPEECH_LANGUAGE_HINTS,
  type RealtimeAsrEvent,
  type RealtimeAsrProvider,
  type RealtimeAsrSession,
  type SpeechErrorCode,
  type SpeechLanguageHint,
} from './speech-types.ts'

/** 16kHz、16 位、单声道：每秒 32000 字节。 */
export const SPEECH_SAMPLE_RATE = 16_000
const BYTES_PER_SECOND = SPEECH_SAMPLE_RATE * 2
export const SPEECH_MAX_FRAME_BYTES = 32 * 1024
const DEFAULT_LANGUAGE_HINTS: SpeechLanguageHint[] = ['zh', 'en']

const ERROR_MESSAGES: Record<SpeechErrorCode, string> = {
  speech_not_configured: '语音输入暂不可用',
  speech_concurrency_limit: '已有一段语音正在识别',
  speech_upstream_unavailable: '语音识别服务暂时不可用，请稍后重试',
  speech_invalid_frame: '语音数据格式不正确',
}

/** 浏览器 WebSocket 的最小抽象；语音会话不直接依赖 ws。 */
export interface SpeechClient {
  send(message: Record<string, unknown>): void
  close(code: number, reason?: string): void
}

/** 一条浏览器连接收到的输入，交给会话处理。 */
export interface SpeechConnection {
  onText(text: string): void
  onBinary(data: Uint8Array): void
  onClose(): void
}

export interface SpeechSessionDependencies {
  provider: RealtimeAsrProvider
  maxDurationSeconds(): number
  recordUsage(input: { userId: string; provider: string; model: string; audioSeconds: number; outcome: SpeechSessionOutcome }): Promise<void>
  /** 上游失败（建连、鉴权、中途断开）；只含错误码与上游说明，不含音频、识别文字或 Key。 */
  recordError(input: { userId: string; code: SpeechErrorCode; detail: string }): Promise<void>
  /** 没有收到音频的最长时间，超过按取消结束（不下发 completed，员工端不会自动发送）。 */
  idleTimeoutMs?: number
  /** 上游就绪前最多缓存的音频字节数，超过视为格式错误。 */
  preReadyBufferBytes?: number
  /**
   * 就绪前就收到 `stop` 时：浏览器在收到 `ready` 后才补发它缓存的音频（方案 3.2），
   * 所以就绪后继续收音频，这么久没有新音频（或累计到上限）再收尾。
   */
  stopDrainIdleMs?: number
  stopDrainMaxMs?: number
}

/**
 * 员工端语音会话（语音输入方案 3.2、4.1）：每位员工同时只有一路；按收到的 PCM 字节计时，
 * 达到单次最长时长时正常结束（`completed`，`reason: 'max_duration'`）；结束时写一条用量。
 * 识别文字只回给员工端，服务端不保存。
 */
export class SpeechSessionManager {
  private readonly deps: SpeechSessionDependencies
  private readonly active = new Map<string, ActiveSpeechSession>()

  constructor(deps: SpeechSessionDependencies) {
    this.deps = deps
  }

  get activeCount() {
    return this.active.size
  }

  /** 开始一路会话；同一员工已有进行中的会话时拒绝并关闭连接，返回 null。 */
  start(userId: string, upstream: SpeechUpstream, client: SpeechClient): SpeechConnection | null {
    if (this.active.has(userId)) {
      sendError(client, 'speech_concurrency_limit')
      client.close(1008, 'speech_concurrency_limit')
      return null
    }
    const session = new ActiveSpeechSession(userId, upstream, client, this.deps, () => this.active.delete(userId))
    this.active.set(userId, session)
    return session
  }

  /** 停机：断开全部上游，以 1001 关闭浏览器连接，按取消写用量。在 `server.close()` 之前调用。 */
  async closeAll(): Promise<void> {
    await Promise.all([...this.active.values()].map(session => session.shutdown()))
  }
}

type State = 'awaiting-start' | 'connecting' | 'streaming' | 'finishing' | 'ended'

class ActiveSpeechSession implements SpeechConnection {
  private state: State = 'awaiting-start'
  private upstreamSession: RealtimeAsrSession | undefined
  private readonly abort = new AbortController()
  private readonly buffered: Uint8Array[] = []
  private bufferedBytes = 0
  private acceptedBytes = 0
  private committedText = ''
  private pendingText = ''
  private idleTimer: NodeJS.Timeout | undefined
  private stopRequested = false
  private drainIdleTimer: NodeJS.Timeout | undefined
  private drainMaxTimer: NodeJS.Timeout | undefined
  private usageWrite: Promise<void> = Promise.resolve()
  private readonly maxBytes: number
  private readonly userId: string
  private readonly upstream: SpeechUpstream
  private readonly client: SpeechClient
  private readonly deps: SpeechSessionDependencies
  private readonly release: () => void

  constructor(userId: string, upstream: SpeechUpstream, client: SpeechClient, deps: SpeechSessionDependencies, release: () => void) {
    this.userId = userId
    this.upstream = upstream
    this.client = client
    this.deps = deps
    this.release = release
    this.maxBytes = Math.floor(deps.maxDurationSeconds()) * BYTES_PER_SECOND
    this.touch()
  }

  onText(text: string) {
    if (this.state === 'ended') return
    let message: { type?: unknown; languageHints?: unknown }
    try {
      message = JSON.parse(text) as typeof message
    } catch {
      return this.invalid()
    }
    if (message.type === 'start' && this.state === 'awaiting-start') {
      const hints = parseLanguageHints(message.languageHints)
      if (!hints) return this.invalid()
      void this.connect(hints)
    } else if (message.type === 'stop') {
      if (this.state === 'awaiting-start') return this.end('canceled', 1000)
      void this.finish('user_stop')
    } else if (message.type === 'cancel') {
      this.end('canceled', 1000)
    } else {
      this.invalid()
    }
  }

  onBinary(data: Uint8Array) {
    if (this.state === 'ended' || this.state === 'finishing') return
    if (data.byteLength > SPEECH_MAX_FRAME_BYTES || data.byteLength % 2 !== 0) return this.invalid()
    this.touch()
    if (this.state !== 'streaming') {
      this.bufferedBytes += data.byteLength
      if (this.bufferedBytes > (this.deps.preReadyBufferBytes ?? 3 * BYTES_PER_SECOND)) return this.invalid()
      this.buffered.push(data)
      return
    }
    this.forward(data)
    if (this.stopRequested) this.armDrainIdle()
  }

  onClose() {
    if (this.state !== 'ended') this.end('canceled')
  }

  async shutdown() {
    if (this.state === 'ended') return
    this.end('canceled', 1001, 'server_shutdown')
    await this.usageWrite
  }

  private async connect(languageHints: SpeechLanguageHint[]) {
    this.state = 'connecting'
    try {
      const session = await this.deps.provider.open({
        provider: this.upstream.provider,
        model: this.upstream.model,
        wsUrl: this.upstream.wsUrl,
        apiKey: this.upstream.apiKey,
        languageHints,
        sampleRate: SPEECH_SAMPLE_RATE,
        signal: this.abort.signal,
      }, event => this.onUpstream(event))
      if (this.currentState() === 'ended') return session.close()
      this.upstreamSession = session
    } catch (error) {
      if (this.currentState() === 'ended') return
      return this.upstreamFailed(error instanceof Error ? error.message : String(error))
    }
    this.state = 'streaming'
    this.client.send({ type: 'ready' })
    for (const chunk of this.buffered.splice(0)) this.forward(chunk)
    this.bufferedBytes = 0
    if (this.stopRequested && this.currentState() === 'streaming') this.startDrain()
  }

  /** 就绪前已松手：收完浏览器补发的音频再收尾。 */
  private startDrain() {
    this.armDrainIdle()
    this.drainMaxTimer = setTimeout(() => void this.finish('user_stop'), this.deps.stopDrainMaxMs ?? 1_500)
    this.drainMaxTimer.unref?.()
  }

  private armDrainIdle() {
    if (this.drainIdleTimer) clearTimeout(this.drainIdleTimer)
    this.drainIdleTimer = setTimeout(() => void this.finish('user_stop'), this.deps.stopDrainIdleMs ?? 300)
    this.drainIdleTimer.unref?.()
  }

  private clearDrain() {
    if (this.drainIdleTimer) clearTimeout(this.drainIdleTimer)
    if (this.drainMaxTimer) clearTimeout(this.drainMaxTimer)
    this.drainIdleTimer = undefined
    this.drainMaxTimer = undefined
  }

  private forward(data: Uint8Array) {
    const room = this.maxBytes - this.acceptedBytes
    if (room <= 0) return
    const chunk = data.byteLength > room ? data.subarray(0, room - (room % 2)) : data
    this.acceptedBytes += chunk.byteLength
    this.upstreamSession?.sendAudio(chunk)
    if (this.acceptedBytes >= this.maxBytes) void this.finish('max_duration')
  }

  private onUpstream(event: RealtimeAsrEvent) {
    if (this.state === 'ended') return
    if (event.type === 'partial') {
      this.pendingText = event.text
      this.client.send({ type: 'partial', text: event.text })
    } else if (event.type === 'final') {
      this.pendingText = ''
      this.committedText = joinText(this.committedText, event.text)
      this.client.send({ type: 'final', text: event.text, committedText: this.committedText })
    } else if (event.type === 'error') {
      this.upstreamFailed(event.detail)
    }
  }

  private async finish(reason: 'user_stop' | 'max_duration') {
    if (this.state === 'connecting') {
      // 上游还没就绪：记下松手，就绪后收完浏览器补发的音频再收尾。
      this.stopRequested = true
      return
    }
    if (this.state !== 'streaming') return
    this.state = 'finishing'
    this.clearIdle()
    this.clearDrain()
    await this.upstreamSession?.finish()
    if (this.currentState() !== 'finishing') return
    // 上游在时限内没有给出最后一句的定稿时，用最近的未定稿文字补上。
    const text = this.pendingText ? joinText(this.committedText, this.pendingText) : this.committedText
    this.client.send({ type: 'completed', text, reason })
    this.end('completed', 1000)
  }

  private upstreamFailed(detail: string) {
    if (this.state === 'ended') return
    sendError(this.client, 'speech_upstream_unavailable')
    void this.deps.recordError({ userId: this.userId, code: 'speech_upstream_unavailable', detail })
      .catch(error => console.error('speech error record write failed', error instanceof Error ? error.message : 'unknown'))
    this.end('error', 1011)
  }

  private invalid() {
    if (this.state === 'ended') return
    sendError(this.client, 'speech_invalid_frame')
    this.end('error', 1007)
  }

  /** 读当前状态（await 之后状态可能已被其他事件改变，避免类型收窄）。 */
  private currentState(): State {
    return this.state
  }

  private touch() {
    this.clearIdle()
    this.idleTimer = setTimeout(() => this.end('canceled', 1000, 'idle_timeout'), this.deps.idleTimeoutMs ?? 15_000)
    this.idleTimer.unref?.()
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private end(outcome: SpeechSessionOutcome, closeCode?: number, reason?: string) {
    if (this.state === 'ended') return
    this.state = 'ended'
    this.clearIdle()
    this.clearDrain()
    this.abort.abort()
    this.upstreamSession?.close()
    this.release()
    if (closeCode !== undefined) this.client.close(closeCode, reason)
    this.usageWrite = this.deps.recordUsage({
      userId: this.userId,
      provider: this.upstream.provider,
      model: this.upstream.model,
      audioSeconds: this.acceptedBytes / BYTES_PER_SECOND,
      outcome,
    }).catch(error => console.error('speech usage write failed', error instanceof Error ? error.message : 'unknown'))
  }
}

function sendError(client: SpeechClient, code: SpeechErrorCode) {
  client.send({ type: 'error', code, message: ERROR_MESSAGES[code] })
}

/** 语言提示：缺省为中文与英文；只接受白名单内、不重复的值，其他一律按格式错误拒绝。 */
function parseLanguageHints(value: unknown): SpeechLanguageHint[] | null {
  if (value === undefined) return [...DEFAULT_LANGUAGE_HINTS]
  if (!Array.isArray(value) || value.length === 0 || value.length > SPEECH_LANGUAGE_HINTS.length) return null
  if (!value.every(item => (SPEECH_LANGUAGE_HINTS as readonly unknown[]).includes(item))) return null
  if (new Set(value).size !== value.length) return null
  return value as SpeechLanguageHint[]
}

/** 拼接定稿句：两边都是拉丁字母或数字时补一个空格，中文直接相连。 */
function joinText(left: string, right: string) {
  if (!left) return right
  if (!right) return left
  return /[A-Za-z0-9.,!?;:]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? `${left} ${right}` : `${left}${right}`
}
