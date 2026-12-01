import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

import {
  MAX_SPEECH_TRANSCRIPT_CHARS,
  SPEECH_TRANSCRIPTION_TIMEOUT_MS,
  SpeechTranscriptionError,
  type SpeechTranscriptionPort,
} from './speech-transcription-port.ts'

export interface ResolvedSpeechAddress { address: string; family: 4 | 6 }

export interface PinnedSpeechRequestInit {
  method: 'POST'
  headers: Record<string, string>
  body: FormData
  signal: AbortSignal
  address: string
  family: 4 | 6
  servername: string
  hostHeader: string
}

export interface OpenAiSpeechTranscriptionOptions {
  baseUrl: string
  approvedHost?: string
  /** 部署配置决定的精确主机白名单；管理员配置不能扩大。 */
  allowedHosts?: readonly string[]
  apiKey: string
  model: string
  timeoutMs?: number
  /** 测试替身；提供时仍先执行 DNS/地址策略，但由替身验证请求语义。 */
  fetch?: typeof fetch
  resolveHost?: (hostname: string) => Promise<ResolvedSpeechAddress[]>
  requestPinned?: (url: URL, init: PinnedSpeechRequestInit) => Promise<Response>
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
  private readonly request: typeof fetch | undefined
  private readonly resolveHost: (hostname: string) => Promise<ResolvedSpeechAddress[]>
  private readonly requestPinned: (url: URL, init: PinnedSpeechRequestInit) => Promise<Response>

  constructor(options: OpenAiSpeechTranscriptionOptions) {
    this.endpoint = speechTranscriptionEndpoint(options.baseUrl, options.approvedHost, options.allowedHosts ?? configuredSpeechHosts())
    if (!options.apiKey.trim()) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写尚未配置 API Key')
    if (!options.model.trim()) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写尚未配置模型')
    this.apiKey = options.apiKey
    this.model = options.model.trim()
    this.timeoutMs = options.timeoutMs ?? SPEECH_TRANSCRIPTION_TIMEOUT_MS
    this.request = options.fetch
    this.resolveHost = options.resolveHost ?? (options.fetch ? async () => [{ address: '93.184.216.34', family: 4 }] : resolveSpeechHost)
    this.requestPinned = options.requestPinned ?? pinnedHttpsRequest
  }

  async checkConnectivity(): Promise<void> {
    await this.transcribe({ audio: connectivityProbeAudio(), mimeType: 'audio/wav' })
  }

  async transcribe(input: { audio: Uint8Array; mimeType: string }): Promise<{ text: string }> {
    if (!input.audio.byteLength) throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '录音为空')
    const form = new FormData()
    form.append('model', this.model)
    form.append('file', new Blob([new Uint8Array(input.audio)], { type: input.mimeType }), 'recording')
    let response: Response | undefined
    const signal = AbortSignal.timeout(this.timeoutMs)
    try {
      const target = await this.safeTarget()
      response = this.request
        ? await this.request(this.endpoint, {
          method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}` }, body: form, redirect: 'error', signal,
        })
        : await this.requestPinned(this.endpoint, {
          method: 'POST', headers: { Authorization: `Bearer ${this.apiKey}` }, body: form, signal,
          address: target.address, family: target.family, servername: this.endpoint.hostname, hostHeader: this.endpoint.host,
        })
    } catch (error) {
      if (error instanceof SpeechTranscriptionError) throw error
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new SpeechTranscriptionError('SPEECH_TIMEOUT', '语音转写超时')
      }
      throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写服务暂时不可用')
    }
    try {
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写认证失败')
        if (response.status === 429) throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写请求过于频繁')
        throw new SpeechTranscriptionError('SPEECH_UNAVAILABLE', '语音转写服务返回错误')
      }
      if (response.headers.get('content-encoding')) throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应不能使用压缩编码')
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应格式无效')
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }
    const body = await readLimitedResponse(response, MAX_RESPONSE_BYTES, signal)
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

  private async safeTarget(): Promise<ResolvedSpeechAddress> {
    const addresses = await this.resolveHost(this.endpoint.hostname)
    if (!addresses.length || addresses.some(({ address }) => !isPublicSpeechAddress(address))) {
      throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写主机解析到非公网地址')
    }
    return addresses[0]!
  }
}

/** 只接受 HTTPS 公共地址；不允许凭据、回环、私网字面量或云 metadata 地址。 */
export function configuredSpeechHosts(): string[] {
  return [...new Set((process.env.DSH_WORK_SPEECH_TRANSCRIPTION_HOSTS ?? '')
    .split(',').map(host => host.trim().toLowerCase()).filter(Boolean))]
}

export function speechTranscriptionEndpoint(baseUrl: string, approvedHost?: string, allowedHosts?: readonly string[]): URL {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址无效') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址必须是无凭据、无查询参数的 HTTPS 地址')
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const approved = approvedHost?.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const deployed = allowedHosts?.map(value => value.trim().toLowerCase()).filter(Boolean)
  if ((approved && approved !== host) || (deployed && !deployed.includes(host))
    || host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal'
    || (isIP(host) && !isPublicSpeechAddress(host))) {
    throw new SpeechTranscriptionError('SPEECH_HOST_INVALID', '语音转写地址与批准主机或部署白名单不一致，或不是公网地址')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/audio/transcriptions'
  return url
}

const nonPublicV4 = new BlockList()
const nonPublicV6 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublicV4.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) nonPublicV6.addSubnet(network, prefix, 'ipv6')

export function isPublicSpeechAddress(address: string): boolean {
  const family = isIP(address)
  return family === 4 ? !nonPublicV4.check(address, 'ipv4') : family === 6 ? !nonPublicV6.check(address, 'ipv6') : false
}

async function resolveSpeechHost(hostname: string): Promise<ResolvedSpeechAddress[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  return addresses.filter((item): item is ResolvedSpeechAddress => item.family === 4 || item.family === 6)
}

async function pinnedHttpsRequest(url: URL, init: PinnedSpeechRequestInit): Promise<Response> {
  const formRequest = new Request('https://form.invalid', { method: 'POST', body: init.body })
  const body = Buffer.from(await formRequest.arrayBuffer())
  const contentType = formRequest.headers.get('content-type') ?? ''
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      protocol: 'https:', hostname: init.address, family: init.family, port: url.port || 443,
      path: `${url.pathname}${url.search}`, method: init.method, servername: init.servername,
      headers: {
        ...init.headers, Host: init.hostHeader,
        ...(contentType ? { 'Content-Type': contentType } : {}),
        'Content-Length': String(body.byteLength),
      },
      signal: init.signal,
    }, response => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          response.on('data', (chunk: Buffer) => controller.enqueue(chunk))
          response.on('end', () => controller.close())
          response.on('error', error => controller.error(error))
        },
        cancel() { response.destroy() },
      })
      resolve(new Response(stream, { status: response.statusCode ?? 500, headers: response.headers as HeadersInit }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

async function readLimitedResponse(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const abort = () => { void reader.cancel('deadline exceeded').catch(() => undefined) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      if (signal.aborted) throw new SpeechTranscriptionError('SPEECH_TIMEOUT', '语音转写超时')
      const { done, value } = await reader.read()
      if (signal.aborted) throw new SpeechTranscriptionError('SPEECH_TIMEOUT', '语音转写超时')
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel('response too large')
        throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应过大')
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    reader.releaseLock()
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw new SpeechTranscriptionError('SPEECH_RESPONSE_INVALID', '语音转写响应格式无效')
  }
}

function connectivityProbeAudio(): Uint8Array {
  // 44-byte mono PCM WAV header plus one silent 16-bit sample; deterministic and contains no user data.
  const bytes = new Uint8Array(46)
  bytes.set(new TextEncoder().encode('RIFF'), 0)
  new DataView(bytes.buffer).setUint32(4, 38, true)
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8)
  const view = new DataView(bytes.buffer)
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, 8_000, true); view.setUint32(28, 16_000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  bytes.set(new TextEncoder().encode('data'), 36); view.setUint32(40, 2, true)
  return bytes
}

function normalizeTranscript(value: string): string {
  return value.normalize('NFC')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
