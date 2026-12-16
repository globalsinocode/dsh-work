import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DashScopeAsrProvider } from './dashscope-asr-provider.ts'
import { DEFAULT_SPEECH_WS_URL, normalizeSpeechWsUrl } from './speech-settings.ts'
import type { RealtimeAsrEvent } from './speech-types.ts'

/**
 * 百炼实时语音识别契约（语音输入 PR 2）：用真实 Key 跑一次 run-task → 音频 → finish-task → task-finished。
 * 只发 2 秒静音，不依赖识别结果；升级适配或更换模型前运行。需要：
 *   DSH_WORK_SPEECH_CONTRACT_API_KEY（可选 DSH_WORK_SPEECH_CONTRACT_WS_URL、DSH_WORK_SPEECH_CONTRACT_MODEL）
 */
const apiKey = process.env.DSH_WORK_SPEECH_CONTRACT_API_KEY

for (const model of (process.env.DSH_WORK_SPEECH_CONTRACT_MODEL ?? 'paraformer-realtime-v2,fun-asr-realtime').split(',')) {
  test(`百炼 ${model} 的实时识别协议符合适配器的约定`, { skip: !apiKey && '未配置 DSH_WORK_SPEECH_CONTRACT_API_KEY' }, async () => {
    const events: RealtimeAsrEvent[] = []
    const provider = new DashScopeAsrProvider()
    const session = await provider.open({
      provider: 'dashscope',
      model,
      wsUrl: normalizeSpeechWsUrl(process.env.DSH_WORK_SPEECH_CONTRACT_WS_URL ?? DEFAULT_SPEECH_WS_URL),
      apiKey: apiKey!,
      languageHints: ['zh', 'en'],
      sampleRate: 16000,
      signal: new AbortController().signal,
    }, event => events.push(event))
    try {
      for (let index = 0; index < 20; index += 1) {
        session.sendAudio(new Uint8Array(3200))
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      await session.finish()
      assert.ok(!events.some(event => event.type === 'error'), JSON.stringify(events))
    } finally {
      session.close()
    }
  })
}
