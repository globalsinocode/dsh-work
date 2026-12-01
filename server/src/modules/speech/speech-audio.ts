import { invalidRequest } from '../../domain/request-errors.ts'
import { MAX_SPEECH_AUDIO_BYTES } from './speech-transcription-port.ts'
import { webmDurationMs } from './webm-duration.ts'
import { mp4DurationMs, oggDurationMs } from './media-duration.ts'

export type SpeechAudioContainer = 'webm' | 'ogg' | 'mp4'
export interface ValidatedSpeechAudio { container: SpeechAudioContainer; durationMs: number }

/**
 * 音频容器与时长校验（功能规则第 2.5 节）：只接受平台支持的容器与匹配的 MIME，拒绝空/超限/伪装文件。
 * 服务端必须能从容器可靠核实时长；不可核验时稳定拒绝，不能依赖客户端计时。
 */
export function validateSpeechAudio(audio: Uint8Array, mimeType: string): ValidatedSpeechAudio {
  if (!audio.byteLength) throw invalidRequest('音频不能为空')
  if (audio.byteLength > MAX_SPEECH_AUDIO_BYTES) throw invalidRequest('音频超过 10 MB 限制')
  const { type, codecs } = parseMimeType(mimeType)
  if (type === 'audio/webm' && hasBytes(audio, [0x1a, 0x45, 0xdf, 0xa3])) {
    requireCodec(codecs, ['opus'], 'WebM')
    return verifiedDuration('webm', webmDurationMs(audio))
  }
  if (type === 'audio/ogg' && hasBytes(audio, [0x4f, 0x67, 0x67, 0x53])) {
    requireCodec(codecs, ['opus'], 'Ogg')
    return verifiedDuration('ogg', oggDurationMs(audio))
  }
  if ((type === 'audio/mp4' || type === 'audio/x-m4a') && ascii(audio, 4, 4) === 'ftyp') {
    requireCodec(codecs, ['mp4a.40.2', 'aac'], 'MP4')
    return verifiedDuration('mp4', mp4DurationMs(audio))
  }
  throw invalidRequest('音频格式与请求类型不匹配，仅支持 WebM/Opus、Ogg/Opus 或 MP4')
}

function parseMimeType(value: string): { type: string; codecs: string[] } {
  const [type = '', ...parameters] = value.toLowerCase().split(';').map(part => part.trim())
  const codecParameter = parameters.find(part => part.startsWith('codecs='))?.slice('codecs='.length).replace(/^"|"$/g, '')
  return { type, codecs: codecParameter?.split(',').map(codec => codec.trim()).filter(Boolean) ?? [] }
}

function requireCodec(actual: string[], allowed: string[], container: string): void {
  if (actual.length === 0 || actual.some(codec => !allowed.includes(codec))) {
    throw invalidRequest(`${container} 音频 codec/编码缺失或与请求类型不一致`)
  }
}

function verifiedDuration(container: SpeechAudioContainer, durationMs: number | undefined): ValidatedSpeechAudio {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw invalidRequest('SPEECH_DURATION_UNVERIFIABLE：无法可靠核验音频时长')
  }
  if (durationMs > 60_000) throw invalidRequest('音频超过 60 秒限制')
  return { container, durationMs }
}

function hasBytes(audio: Uint8Array, expected: number[], offset = 0): boolean {
  return expected.every((value, index) => audio[offset + index] === value)
}

function ascii(audio: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...audio.slice(offset, offset + length))
}
