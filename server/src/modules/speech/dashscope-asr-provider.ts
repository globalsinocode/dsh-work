import { randomBytes } from 'node:crypto'

import WebSocket from 'ws'

import type { RealtimeAsrEvent, RealtimeAsrProvider, RealtimeAsrSession, RealtimeAsrSessionOptions, SpeechLanguageHint } from './speech-types.ts'

/** fun-asr-realtime 只认第一个语言提示且不支持粤语；paraformer-realtime-v2 可传多个。 */
const FUN_ASR_LANGUAGES: readonly SpeechLanguageHint[] = ['zh', 'en', 'ja', 'ko']

export interface DashScopeAsrOptions {
  /** 建连并收到 `task-started` 的时限。 */
  startTimeoutMs?: number
  /** 发出 `finish-task` 后等 `task-finished` 的时限；须短于员工端 4.5 秒的兜底。 */
  finishTimeoutMs?: number
}

/**
 * 阿里云百炼实时语音识别（WebSocket 双工）：`run-task` → `task-started` → 二进制 PCM → `result-generated`
 * → `finish-task` → `task-finished`；失败时为 `task-failed`（`header.error_code`、`error_message`）。
 * 地址已由语音设置按白名单校验；不跟随重定向，API Key 只发往该地址。
 */
export class DashScopeAsrProvider implements RealtimeAsrProvider {
  private readonly startTimeoutMs: number
  private readonly finishTimeoutMs: number

  constructor(options: DashScopeAsrOptions = {}) {
    this.startTimeoutMs = options.startTimeoutMs ?? 8_000
    this.finishTimeoutMs = options.finishTimeoutMs ?? 3_500
  }

  open(options: RealtimeAsrSessionOptions, onEvent: (event: RealtimeAsrEvent) => void): Promise<RealtimeAsrSession> {
    const taskId = randomBytes(16).toString('hex')
    const socket = new WebSocket(options.wsUrl, {
      headers: { Authorization: `bearer ${options.apiKey}` },
      followRedirects: false,
      handshakeTimeout: this.startTimeoutMs,
      perMessageDeflate: false,
    })
    let started = false
    let finished = false
    let failed = false
    let finishWaiter: (() => void) | undefined

    const fail = (detail: string) => {
      if (failed || finished) return
      failed = true
      finishWaiter?.()
      onEvent({ type: 'error', detail })
    }

    const session: RealtimeAsrSession = {
      sendAudio: chunk => {
        if (started && !finished && !failed && socket.readyState === WebSocket.OPEN) socket.send(chunk, { binary: true })
      },
      finish: () => new Promise<void>(resolve => {
        if (!started || finished || failed || socket.readyState !== WebSocket.OPEN) return resolve()
        const timer = setTimeout(() => { finishWaiter = undefined; resolve() }, this.finishTimeoutMs)
        finishWaiter = () => { clearTimeout(timer); finishWaiter = undefined; resolve() }
        socket.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }))
      }),
      close: () => {
        finished = true
        finishWaiter?.()
        if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.terminate()
      },
    }

    return new Promise<RealtimeAsrSession>((resolve, reject) => {
      const startTimer = setTimeout(() => {
        reject(new Error(`DashScope task did not start within ${this.startTimeoutMs} ms`))
        session.close()
      }, this.startTimeoutMs)
      options.signal.addEventListener('abort', () => {
        clearTimeout(startTimer)
        if (!started) reject(new Error('aborted'))
        session.close()
      }, { once: true })

      socket.on('open', () => {
        socket.send(JSON.stringify(runTask(taskId, options)))
      })
      socket.on('unexpected-response', (_request, response) => {
        clearTimeout(startTimer)
        reject(new Error(`DashScope handshake rejected: HTTP ${response.statusCode ?? 'unknown'}`))
        response.resume()
        session.close()
      })
      socket.on('message', (data, isBinary) => {
        if (isBinary) return
        let message: DashScopeEvent
        try {
          message = JSON.parse(data.toString()) as DashScopeEvent
        } catch {
          return
        }
        const event = message.header?.event
        if (event === 'task-started') {
          started = true
          clearTimeout(startTimer)
          resolve(session)
          onEvent({ type: 'ready' })
        } else if (event === 'result-generated') {
          const sentence = message.payload?.output?.sentence
          if (!sentence || sentence.heartbeat || typeof sentence.text !== 'string') return
          onEvent({ type: sentence.sentence_end ? 'final' : 'partial', text: sentence.text })
        } else if (event === 'task-finished') {
          finished = true
          finishWaiter?.()
          socket.close(1000)
        } else if (event === 'task-failed') {
          const detail = `${message.header?.error_code ?? 'UNKNOWN'}: ${message.header?.error_message ?? ''}`.slice(0, 300)
          if (!started) {
            clearTimeout(startTimer)
            reject(new Error(`DashScope task failed: ${detail}`))
          } else fail(detail)
          session.close()
        }
      })
      socket.on('error', error => {
        if (!started) {
          clearTimeout(startTimer)
          reject(error)
        } else fail(error.message)
      })
      socket.on('close', code => {
        clearTimeout(startTimer)
        if (!started) reject(new Error(`DashScope connection closed before start (${code})`))
        else if (!finished) fail(`DashScope connection closed (${code})`)
      })
    })
  }
}

function runTask(taskId: string, options: RealtimeAsrSessionOptions) {
  const parameters: Record<string, unknown> = { format: 'pcm', sample_rate: options.sampleRate }
  if (options.model.startsWith('fun-asr')) {
    const hints = options.languageHints.filter(hint => FUN_ASR_LANGUAGES.includes(hint))
    // 只认第一个：多种语言时不传，由模型自动识别。
    if (hints.length === 1) parameters['language_hints'] = hints
  } else if (options.languageHints.length) {
    parameters['language_hints'] = options.languageHints
  }
  return {
    header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
    payload: { task_group: 'audio', task: 'asr', function: 'recognition', model: options.model, parameters, input: {} },
  }
}

interface DashScopeEvent {
  header?: { event?: string; task_id?: string; error_code?: string; error_message?: string }
  payload?: { output?: { sentence?: { text?: string; sentence_end?: boolean; heartbeat?: boolean } } }
}
