import {
  MAX_SPEECH_TRANSCRIPT_CHARS,
  SPEECH_TRANSCRIPTION_TIMEOUT_MS,
  SpeechTranscriptionError,
  type SpeechTranscriptionPort,
} from './speech-transcription-port.ts'

export interface OpenAiSpeechTranscriptionOptions {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  fetch?: typeof fetch
}

const MAX_RESPONSE_BYTES = 1024 * 1024

/**
 * OpenAI 兼容 `/audio/transcriptions` 客户端（功能规则第 2.5 节）：只发送单段音频与固定模型，
 * 只读取响应中的 `text`；不重试、不跟随重定向、不记录音频或转写正文。
 */
export class OpenAiSpeechTranscription implements SpeechTranscriptionPort {
  private readonly endpoint: URL
  private readonly apiKey: string
  private readonly model: string
  private readonly timeoutMs: number
  private readonly request: typeof fetch

  constructor(options: OpenAiSpeechTranscriptionOptions) {
    this.endpoint = speechTranscriptionEndpoint(options.baseUrl)
    if (!options.apiKey.trim()) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写尚未配置 API Key')
    if (!options.model.trim()) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写尚未配置模型')
    this.apiKey = options.apiKey
    this.model = options.model.trim()
    this.timeoutMs = options.timeoutMs ?? SPEECH_TRANSCRIPTION_TIMEOUT_MS
    this.request = options.fetch ?? fetch
  }

  async transcribe(input: { audio: Uint8Array; mimeType: string }): Promise<{ text: string }> {
    if (!input.audio.byteLength) throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '录音为空')
    const form = new FormData()
    form.append('model', this.model)
    form.append('file', new Blob([new Uint8Array(input.audio)], { type: input.mimeType }), 'recording')
    let response: Response
    try {
      response = await this.request(this.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new SpeechTranscriptionError('SPEECH_TIMEOUT', '语音转写超时')
      }
      throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写服务暂时不可用')
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写认证失败')
      if (response.status === 429) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写请求过于频繁')
      throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写服务返回错误')
    }
    const body = await response.text()
    if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应过大')
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应格式无效') }
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { text?: unknown }).text !== 'string') {
      throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应缺少文字')
    }
    const text = normalizeTranscript((parsed as { text: string }).text)
    if (!text) throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写没有识别到文字')
    if (text.length > MAX_SPEECH_TRANSCRIPT_CHARS) throw new SpeechTranscriptionError('SPEECH_TEXT_TOO_LONG', '语音转写文字超过上限')
    return { text }
  }
}

/** 只接受 HTTPS 公共地址；不允许凭据、回环、私网字面量或云 metadata 地址。 */
export function speechTranscriptionEndpoint(baseUrl: string): URL {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址无效') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址必须是无凭据、无查询参数的 HTTPS 地址')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1'
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)
    || host === 'metadata.google.internal') {
    throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址不能是回环、私网或云 metadata 地址')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/audio/transcriptions'
  return url
}

function normalizeTranscript(value: string): string {
  return value.normalize('NFC')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
