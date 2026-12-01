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

test('语音转写地址：批准主机必须同时匹配服务地址与部署白名单', () => {
  assert.equal(speechTranscriptionEndpoint('https://asr.example.com/v1', 'ASR.EXAMPLE.COM', ['asr.example.com']).hostname, 'asr.example.com')
  assert.throws(() => speechTranscriptionEndpoint('https://asr.example.com/v1', 'other.example.com', ['asr.example.com']), (error: SpeechTranscriptionError) => error.code === 'SPEECH_HOST_INVALID')
  assert.throws(() => speechTranscriptionEndpoint('https://asr.example.com/v1', 'asr.example.com', ['other.example.com']), (error: SpeechTranscriptionError) => error.code === 'SPEECH_HOST_INVALID')
  assert.throws(() => speechTranscriptionEndpoint('https://asr.example.com/v1', '127.0.0.1', ['127.0.0.1']), (error: SpeechTranscriptionError) => error.code === 'SPEECH_HOST_INVALID')
})

test('语音转写：每次请求解析全部地址、拒绝混合私网结果并把连接固定到已校验地址', async () => {
  let requested = false
  const service = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com/v1', approvedHost: 'asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm',
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.8', family: 4 }],
    requestPinned: async () => { requested = true; return new Response(JSON.stringify({ text: '不应调用' }), { headers: { 'content-type': 'application/json' } }) },
  })
  await assert.rejects(service.transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_HOST_INVALID')
  assert.equal(requested, false)

  let pinned: string | undefined
  const safe = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com/v1', approvedHost: 'asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm',
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    requestPinned: async (_url, init) => {
      pinned = init.address
      assert.equal(init.servername, 'asr.example.com')
      assert.equal(init.hostHeader, 'asr.example.com')
      return new Response(JSON.stringify({ text: '已固定' }), { headers: { 'content-type': 'application/json' } })
    },
  })
  assert.deepEqual(await safe.transcribe({ audio, mimeType: 'audio/webm' }), { text: '已固定' })
  assert.equal(pinned, '93.184.216.34')
})

test('语音转写：拒绝压缩响应，并销毁所有提前退出的响应体', async () => {
  for (const response of [
    new Response('{"text":"x"}', { status: 401 }),
    new Response('{"text":"x"}', { headers: { 'content-type': 'text/plain' } }),
    new Response('{"text":"x"}', { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } }),
  ]) {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])) },
      cancel() { cancelled = true },
    })
    const guarded = new Response(body, { status: response.status, headers: response.headers })
    const service = new OpenAiSpeechTranscription({
      baseUrl: 'https://asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm',
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }], requestPinned: async () => guarded,
    })
    await assert.rejects(service.transcribe({ audio, mimeType: 'audio/webm' }), SpeechTranscriptionError)
    assert.equal(cancelled, true)
  }
})

test('语音转写：45 秒期限覆盖响应体读取并在超时后销毁流', { timeout: 1_000 }, async () => {
  // Node 22.19 的 AbortSignal.timeout 使用 unref timer；纯合成流没有 socket 等活动资源，
  // 因此用测试级保活句柄让被测的 10 ms deadline 真正触发，而不代替它触发取消。
  const keepAlive = setTimeout(() => undefined, 500)
  try {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"text":"')); },
      cancel() { cancelled = true },
    })
    const service = new OpenAiSpeechTranscription({
      baseUrl: 'https://asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm', timeoutMs: 10,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      requestPinned: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    })
    await assert.rejects(service.transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_TIMEOUT')
    assert.equal(cancelled, true)
  } finally {
    clearTimeout(keepAlive)
  }
})

test('语音转写：响应必须是 JSON，并在流读取阶段超过硬上限即中止', async () => {
  const wrongType = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm',
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    requestPinned: async () => new Response('{"text":"x"}', { headers: { 'content-type': 'text/plain' } }),
  })
  await assert.rejects(wrongType.transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')

  let cancelled = false
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(600_000)) },
    cancel() { cancelled = true },
  })
  const service = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm',
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    requestPinned: async () => new Response(oversized, { headers: { 'content-type': 'application/json' } }),
  })
  await assert.rejects(service.transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID' && /响应过大/.test(error.message))
  assert.equal(cancelled, true)
})

test('语音转写：连通检查发送安全最小音频并验证实际鉴权与固定模型', async () => {
  let calls = 0
  const build = (status: number, text = 'ok') => new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com', apiKey: 'k', model: 'approved-model', allowedHosts: ['asr.example.com'],
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    requestPinned: async (_url, init) => {
      calls += 1
      assert.equal(init.method, 'POST')
      assert.equal(init.address, '93.184.216.34')
      assert.equal(init.headers.Authorization, 'Bearer k')
      assert.equal(init.body.get('model'), 'approved-model')
      assert.ok((init.body.get('file') as Blob).size > 0)
      return new Response(JSON.stringify({ text }), { status, headers: { 'content-type': 'application/json' } })
    },
  })
  await build(200).checkConnectivity()
  await assert.rejects(build(401).checkConnectivity(), (error: SpeechTranscriptionError) => error.code === 'SPEECH_UNAVAILABLE')
  await assert.rejects(build(200, '').checkConnectivity(), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')
  assert.equal(calls, 3)
})

test('语音转写：固定模型与鉴权，只返回规范化 text', async () => {
  let request: { url: string; init: RequestInit } | undefined
  const service = new OpenAiSpeechTranscription({
    baseUrl: 'https://asr.example.com/v1',
    allowedHosts: ['asr.example.com'],
    apiKey: 'asr-key',
    model: 'whisper-1',
    fetch: async (url, init) => {
      request = { url: String(url), init: init! }
      const form = init!.body as FormData
      assert.equal(form.get('model'), 'whisper-1')
      assert.equal((form.get('file') as Blob).type, 'audio/webm;codecs=opus')
      return new Response(JSON.stringify({ text: '  你好，\n这是  转写。 ' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const result = await service.transcribe({ audio, mimeType: 'audio/webm;codecs=opus' })
  assert.deepEqual(result, { text: '你好， 这是 转写。' })
  assert.equal(request?.url, 'https://asr.example.com/v1/audio/transcriptions')
  assert.equal((request?.init.headers as Record<string, string>).Authorization, 'Bearer asr-key')
  assert.equal(request?.init.redirect, 'error')
})

test('语音转写：上游失败、超时、空文本与超长文字映射稳定错误', async () => {
  const build = (fetchImpl: typeof fetch) => new OpenAiSpeechTranscription({ baseUrl: 'https://asr.example.com', allowedHosts: ['asr.example.com'], apiKey: 'k', model: 'm', fetch: fetchImpl })
  await assert.rejects(build(async () => new Response('', { status: 401 })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_UNAVAILABLE')
  await assert.rejects(build(async () => new Response('', { status: 429 })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_UNAVAILABLE')
  await assert.rejects(build(async () => { throw new DOMException('timeout', 'TimeoutError') }).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_TIMEOUT')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: '   ' }), { headers: { 'content-type': 'application/json' } })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: 'a'.repeat(20_001) }), { headers: { 'content-type': 'application/json' } })).transcribe({ audio, mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_TEXT_TOO_LONG')
  await assert.rejects(build(async () => new Response(JSON.stringify({ text: 'x'.repeat(20_001) }), { headers: { 'content-type': 'application/json' } })).transcribe({ audio: new Uint8Array(), mimeType: 'audio/webm' }), (error: SpeechTranscriptionError) => error.code === 'SPEECH_RESPONSE_INVALID')
})
