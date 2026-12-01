/** 语音转写端口（功能规则第 2.5 节）：平台托管的确定性媒体服务，不建立 Agent Loop。 */
export interface SpeechTranscriptionPort {
  transcribe(input: { audio: Uint8Array; mimeType: string }): Promise<{ text: string }>
}

export type SpeechTranscriptionErrorCode =
  | 'SPEECH_HOST_INVALID'
  | 'SPEECH_UNAVAILABLE'
  | 'SPEECH_TIMEOUT'
  | 'SPEECH_RESPONSE_INVALID'
  | 'SPEECH_TEXT_TOO_LONG'

export class SpeechTranscriptionError extends Error {
  readonly code: SpeechTranscriptionErrorCode
  constructor(code: SpeechTranscriptionErrorCode, message: string) {
    super(message)
    this.name = 'SpeechTranscriptionError'
    this.code = code
  }
}

export const MAX_SPEECH_TRANSCRIPT_CHARS = 20_000
export const MAX_SPEECH_AUDIO_BYTES = 10 * 1024 * 1024
export const SPEECH_TRANSCRIPTION_TIMEOUT_MS = 45_000
