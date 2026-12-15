/**
 * 员工端语音输入（语音输入方案 4.1）的识别端口与错误码。PR 1 只定义，PR 2 的 WebSocket 服务与阿里云百炼适配实现它。
 * 音频只做输入预处理：识别出的文字由员工端填入输入框，经既有发送链路提交，不另建模型调用。
 */
import type { SpeechProvider } from './speech-settings.ts'

/** 标准错误码（语音输入方案 3.3）。达到最长时长不是错误，按 `completed`（`reason: 'max_duration'`）正常结束。 */
export const SPEECH_ERROR_CODES = [
  'speech_not_configured',
  'speech_concurrency_limit',
  'speech_upstream_unavailable',
  'speech_invalid_frame',
] as const
export type SpeechErrorCode = typeof SPEECH_ERROR_CODES[number]

/** 识别语言白名单（语音输入方案 3.2），缺省 `['zh', 'en']`。 */
export const SPEECH_LANGUAGE_HINTS = ['zh', 'en', 'yue', 'ja', 'ko'] as const
export type SpeechLanguageHint = typeof SPEECH_LANGUAGE_HINTS[number]

/** 一次识别会话的上游连接参数（API Key 只在服务端内使用）。 */
export interface RealtimeAsrSessionOptions {
  provider: SpeechProvider
  model: string
  wsUrl: string
  apiKey: string
  languageHints: SpeechLanguageHint[]
  /** 16kHz 单声道 16 位小端 PCM。 */
  sampleRate: 16000
  signal: AbortSignal
}

/** 上游事件：`ready` 为任务已开始；`final` 为单句定稿；上游出错时为 `error`，`detail` 只写错误记录。 */
export type RealtimeAsrEvent =
  | { type: 'ready' }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'error'; detail: string }

export interface RealtimeAsrSession {
  sendAudio(chunk: Uint8Array): void
  /** 音频已发完（`finish-task`），等上游的最后一句定稿后返回。 */
  finish(): Promise<void>
  close(): void
}

export interface RealtimeAsrProvider {
  open(options: RealtimeAsrSessionOptions, onEvent: (event: RealtimeAsrEvent) => void): Promise<RealtimeAsrSession>
}
