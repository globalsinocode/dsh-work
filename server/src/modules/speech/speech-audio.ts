import { invalidRequest } from '../../domain/request-errors.ts'
import { MAX_SPEECH_AUDIO_BYTES } from './speech-transcription-port.ts'
import { webmDurationMs } from './webm-duration.ts'
import { mp4DurationMs, oggDurationMs } from './media-duration.ts'

export type SpeechAudioContainer = 'webm' | 'ogg' | 'mp4'

/**
 * 音频容器最小校验（功能规则第 2.5 节）：只接受平台支持的容器与匹配的 MIME，拒绝空/超限/伪装文件。
 * 时长仍由浏览器 60 秒上限和限流账本保守约束；WebM 无 Duration 时的服务端 Cluster 扫描尚未实现。
 */
export function validateSpeechAudio(audio: Uint8Array, mimeType: string): SpeechAudioContainer {
  if (!audio.byteLength) throw invalidRequest('音频不能为空')
  if (audio.byteLength > MAX_SPEECH_AUDIO_BYTES) throw invalidRequest('音频超过 10 MB 限制')
  if (mimeType === 'audio/webm' && hasBytes(audio, [0x1a, 0x45, 0xdf, 0xa3])) {
    const duration = webmDurationMs(audio)
    if (duration !== undefined && duration > 60_000) throw invalidRequest('音频超过 60 秒限制')
    return 'webm'
  }
  if (mimeType === 'audio/ogg' && hasBytes(audio, [0x4f, 0x67, 0x67, 0x53])) {
    const duration = oggDurationMs(audio)
    if (duration !== undefined && duration > 60_000) throw invalidRequest('音频超过 60 秒限制')
    return 'ogg'
  }
  if ((mimeType === 'audio/mp4' || mimeType === 'audio/x-m4a') && ascii(audio, 4, 4) === 'ftyp') {
    const duration = mp4DurationMs(audio)
    if (duration !== undefined && duration > 60_000) throw invalidRequest('音频超过 60 秒限制')
    return 'mp4'
  }
  throw invalidRequest('音频格式与请求类型不匹配，仅支持 WebM/Opus、Ogg/Opus 或 MP4')
}

function hasBytes(audio: Uint8Array, expected: number[], offset = 0): boolean {
  return expected.every((value, index) => audio[offset + index] === value)
}

function ascii(audio: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...audio.slice(offset, offset + length))
}
