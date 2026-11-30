import assert from 'node:assert/strict'
import test from 'node:test'

import { OpenAiSpeechTranscription, speechTranscriptionEndpoint } from './openai-speech-transcription.ts'
import { SpeechTranscriptionError } from './speech-transcription-port.ts'

const audio = new Uint8Array([1, 2, 3, 4])

test('语音转写地址：只接受公共 HTTPS，不允许私网、回环、凭据或查询参数', () => {
  assert.equal(speechTranscriptionEndpoint('https://asr.example.com/v1').toString(), 'https://asr.example.com/v1/audio/transcriptions')
  for (const value of [
    'http://asr.example.com', 'https://localhost/v1', 'https://127.0.0.1', 'https://10.0.0.1',
    'https://192.168.1.1', 'https://172.16.0.1', 'https://169.254.169.254', 'https://user:pass@asr.example.com',
    'https://asr.example.com/v1?token=x', 'not-a-url',
  ]) {
    assert.throws(() => speechTranscriptionEndpoint(value), SpeechTranscriptionError, value)
  }
})

test('语音转写：固定模型与鉴权，只返回规范化 text', async () => {
  let request: { url: string; init: RequestInit } | undefined
  const service = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com/v1',
    apiKey: 'asr-key',
    model: 'whisper-1',
    fetch: async (url, init) => {
      request = { url: String(url), init: init! }
      const form = init!.body as FormData
      assert.equal(form.get('model'), 'whisper-1')
      assert.equal((form.get('file') as Blob).type, 'audio/webm;codecs=opus')
      return new Response(JSON.stringify({ text: '  你好，\n这是  转写。 ' }), { status: 200 })
    },
  })
  const result = await service.transcribe({ audio, mimeType: 'audio/webm;codecs=opus' })
  assert.deepEqual(result, { text: '你好， 这是 转写。' })
  assert.equal(request?.url, 'https://asr.example.com/v1/audio/transcriptions')
  assert.equal((request?.init.headers as Record<string, string>).Authorization, 'Bearer asr-key')
  assert.equal(request?.init.redirect, 'error')
})

test('语音转写：上游失败、超时、空文本与超长文字映射稳定错误', async () => {
  const build = (fetchImpl: typeof fetch) => new OpenAiSpeechTranscription({ baseUrl: 'https://asr.example.com', apiKey: 'k', model: 'm', fetch: fetchImpl })
  await assert.rejects(build(async () => new Response('', { status: 401 })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_UNAVAILABLE')
  await assert.rejects(build(async () => new Response('', { status: 429 })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_UNAVAILABLE')
  await assert.rejects(build(async () => { throw new DOMException('timeout', 'TimeoutError') }).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_TIMEOUT')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: '   ' }))).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: 'a'.repeat(20_001) }))).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_TEXT_TOO_LONG')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: 'x'.repeat(20_001) }))).transcribe({ audio: new Uint8Array(), mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')
})
