import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { DataProtectionService, MemoryDataProtectionStore } from '../data-protection/data-protection-service.ts'
import { GATEWAY_ORIGIN_HEADER, ModelGateway, silenceLimits } from './model-gateway.ts'
import { classifyAttemptModelFailure } from './model-gateway-failure.ts'
import { MemoryModelGatewayRequestLog } from './model-gateway-request-log.ts'
import { UsageAccumulator } from './model-gateway-usage.ts'
import type { ModelGatewayBinding, ModelGatewayRequestRecord } from './model-gateway-types.ts'

interface UpstreamCall { url: string; headers: Record<string, string>; body: string }

const deepSeekBinding = (overrides: Partial<ModelGatewayBinding> = {}): ModelGatewayBinding => ({
  tenantId: 'tenant-dsh-work',
  runId: 'run-1',
  attemptId: 'attempt-1',
  route: {
    routeId: 'route-default',
    providerKey: 'deepseek-official',
    modelKey: 'deepseek-v4-pro',
    baseUrl: 'https://api.deepseek.com',
    credentialRefId: 'credential-deepseek',
    trustLevel: 'external',
  },
  expiresAt: Date.now() + 60_000,
  ...overrides,
})

function sse(events: unknown[]): string {
  return events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
}

function streamResponse(text: string, status = 200, contentType = 'text/event-stream'): Response {
  const encoder = new TextEncoder()
  // 拆成小片段，验证跨片段解析。
  const pieces = text.match(/[\s\S]{1,7}/g) ?? []
  return new Response(new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece))
      controller.close()
    },
  }), { status, headers: { 'content-type': contentType } })
}

describe('模型网关（DLP-S1 最小链路）', () => {
  let log: MemoryModelGatewayRequestLog
  let calls: UpstreamCall[]
  let respond: (call: UpstreamCall) => Response | Promise<Response>
  let secrets: Map<string, string>
  let gateway: ModelGateway
  let base: string

  beforeEach(async () => {
    log = new MemoryModelGatewayRequestLog()
    calls = []
    secrets = new Map([['credential-deepseek', 'sk-vendor-secret']])
    respond = () => streamResponse(sse(['[DONE]']))
    gateway = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log,
      credentials: {
        readSecret: async (_tenantId, credentialRefId) => {
          const secret = secrets.get(credentialRefId)
          if (!secret) throw new Error('missing')
          return secret
        },
      },
      fetch: async (url, init) => {
        const call = {
          url,
          headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])),
          body: Buffer.from(init.body as Uint8Array).toString('utf8'),
        }
        calls.push(call)
        return respond(call)
      },
    })
    base = await gateway.start()
  })

  afterEach(async () => {
    await gateway.stop()
  })

  const post = (path: string, token: string | undefined, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

  it('校验令牌后用平台密钥转发流式请求，原样回传并记录含缓存的用量', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    assert.match(token, /^dshwg_/)
    const upstreamText = sse([
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [], usage: { prompt_tokens: 8600, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 8448 }, prompt_cache_hit_tokens: 8448, prompt_cache_miss_tokens: 152 } },
      '[DONE]',
    ])
    respond = () => streamResponse(upstreamText)
    const requestBody = { model: 'deepseek-v4-pro', stream: true, messages: [{ role: 'user', content: '你好' }] }
    const response = await post('/v1/chat/completions', token, requestBody)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), upstreamText)
    assert.equal(response.headers.get(GATEWAY_ORIGIN_HEADER), null)

    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.url, 'https://api.deepseek.com/chat/completions')
    assert.equal(calls[0]!.headers['authorization'], 'Bearer sk-vendor-secret')
    assert.deepEqual(JSON.parse(calls[0]!.body), requestBody, '请求体原样转发')

    const [record] = log.records
    assert.equal(record?.outcome, 'succeeded')
    assert.equal(record?.origin, 'upstream')
    assert.equal(record?.endpoint, 'chat')
    assert.equal(record?.modelKey, 'deepseek-v4-pro')
    assert.equal(record?.inputTokens, 8600)
    assert.equal(record?.outputTokens, 12)
    assert.equal(record?.cacheReadTokens, 8448)
    assert.equal(record?.cacheWriteTokens, null)
    assert.doesNotMatch(JSON.stringify(log.records), /sk-vendor-secret|dshwg_|你好/, '记录不含密钥、令牌与正文')
  })

  it('非流式回复同样计量；厂商未返回缓存用量时记为 null', async () => {
    const token = gateway.issueToken(deepSeekBinding({ route: { ...deepSeekBinding().route, providerKey: 'acme', baseUrl: 'https://llm.acme.example/v1/', modelKey: 'acme-large' } }))
    respond = () => new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } }), { headers: { 'content-type': 'application/json' } })
    const response = await post('/v1/chat/completions', token, { model: 'acme-large' })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(calls[0]!.url, 'https://llm.acme.example/v1/chat/completions')
    assert.deepEqual(
      [log.records[0]?.inputTokens, log.records[0]?.outputTokens, log.records[0]?.cacheReadTokens, log.records[0]?.cacheWriteTokens],
      [20, 3, null, null],
    )
  })

  it('令牌缺失、无效、过期或已吊销时 403 拒绝并带网关来源头，不转发', async () => {
    const expired = gateway.issueToken(deepSeekBinding({ attemptId: 'attempt-expired', expiresAt: Date.now() - 1 }))
    const revoked = gateway.issueToken(deepSeekBinding({ attemptId: 'attempt-revoked' }))
    gateway.revokeToken('attempt-revoked')
    for (const token of [undefined, 'dshwg_unknown', 'sk-not-a-gateway-token', expired, revoked]) {
      const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })
      assert.equal(response.status, 403)
      assert.equal(response.headers.get(GATEWAY_ORIGIN_HEADER), 'gateway')
      const body = await response.json() as { code: string; error: { code: string } }
      assert.equal(body.code, 'MODEL_ROUTE_UNAVAILABLE')
      assert.equal(body.error.code, 'MODEL_ROUTE_UNAVAILABLE')
    }
    assert.equal(calls.length, 0)
    assert.equal(log.records.length, 0, '无法确定 Attempt 的请求不写记录')
  })

  it('同一 Attempt 重新签发令牌后旧令牌失效', async () => {
    const first = gateway.issueToken(deepSeekBinding())
    const second = gateway.issueToken(deepSeekBinding())
    assert.equal((await post('/v1/chat/completions', first, { model: 'deepseek-v4-pro' })).status, 403)
    const ok = await post('/v1/chat/completions', second, { model: 'deepseek-v4-pro' })
    assert.equal(ok.status, 200)
    await ok.text()
  })

  it('请求模型与路由不符时拒绝并记录，Attempt 归为 MODEL_ROUTE_UNAVAILABLE', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-flash' })
    assert.equal(response.status, 403)
    assert.equal(response.headers.get(GATEWAY_ORIGIN_HEADER), 'gateway')
    assert.equal(calls.length, 0)
    assert.equal(log.records[0]?.origin, 'gateway')
    assert.equal(log.records[0]?.errorCode, 'MODEL_ROUTE_UNAVAILABLE')
    assert.equal(log.records[0]?.modelKey, 'deepseek-v4-flash')
    assert.equal((await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_ROUTE_UNAVAILABLE')
  })

  it('请求体不是 JSON 或未声明模型时拒绝', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    assert.equal((await post('/v1/chat/completions', token, 'not json')).status, 400)
    assert.equal((await post('/v1/chat/completions', token, { messages: [] })).status, 400)
    assert.equal(calls.length, 0)
  })

  it('厂商密钥缺失或无法解密时拒绝，Attempt 归为 MODEL_CREDENTIAL_INVALID', async () => {
    secrets.clear()
    const token = gateway.issueToken(deepSeekBinding())
    const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })
    assert.equal(response.status, 403)
    assert.equal((await response.json() as { code: string }).code, 'MODEL_CREDENTIAL_INVALID')
    assert.equal(calls.length, 0)
    assert.equal((await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_CREDENTIAL_INVALID')
  })

  it('厂商错误原样透传（不带网关来源头），只记录状态码与错误码', async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { error: { message: 'Authentication Fails, your api key sk-x is invalid', type: 'authentication_error' } }, 'MODEL_CREDENTIAL_INVALID'],
      [402, { error: { message: 'Insufficient Balance', type: 'unknown_error' } }, 'MODEL_QUOTA_EXHAUSTED'],
      [429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }, 'MODEL_QUOTA_EXHAUSTED'],
      [429, { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }, 'MODEL_RATE_LIMITED'],
      [503, { error: { message: 'Service Unavailable' } }, 'MODEL_UPSTREAM_UNAVAILABLE'],
      [400, { error: { message: 'Invalid request', type: 'invalid_request_error' } }, 'MODEL_INVOCATION_FAILED'],
    ]
    for (const [index, [status, body, expected]] of cases.entries()) {
      const attemptId = `attempt-upstream-${index}`
      const token = gateway.issueToken(deepSeekBinding({ attemptId }))
      respond = () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after': '1' } })
      const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })
      assert.equal(response.status, status)
      assert.equal(response.headers.get(GATEWAY_ORIGIN_HEADER), null)
      assert.equal(response.headers.get('retry-after'), '1')
      assert.deepEqual(await response.json(), body)
      const [record] = await log.listForAttempt('tenant-dsh-work', attemptId)
      assert.equal(record?.origin, 'upstream')
      assert.equal(record?.httpStatus, status)
      const failure = (await gateway.inspectAttemptFailure('tenant-dsh-work', attemptId)).failure
      assert.equal(failure?.code, expected, `status ${status}`)
    }
    assert.doesNotMatch(JSON.stringify(log.records), /Authentication Fails|sk-x/, '不保存厂商错误消息')
  })

  it('厂商不可达时以 502 返回网关错误，Attempt 归为 MODEL_UPSTREAM_UNAVAILABLE', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    respond = () => { throw new TypeError('fetch failed') }
    const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })
    assert.equal(response.status, 502)
    assert.equal(response.headers.get(GATEWAY_ORIGIN_HEADER), 'gateway')
    assert.equal(log.records[0]?.origin, 'transport')
    assert.equal((await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
  })

  it('联网搜索：DeepSeek 官方路由透传到 Anthropic 兼容搜索接口并按 Anthropic 口径计量', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    const upstreamText = sse([
      { type: 'message_start', message: { usage: { input_tokens: 30, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } },
      { type: 'content_block_delta', delta: { text: 'result' } },
      { type: 'message_delta', usage: { output_tokens: 40 } },
    ])
    respond = () => streamResponse(upstreamText)
    // 插件同时发送 x-api-key 与 Bearer，任一即可通过认证。
    const response = await post('/anthropic/v1/messages', undefined, { model: 'deepseek-v4-flash', messages: [] }, { 'x-api-key': token, 'anthropic-version': '2023-06-01' })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), upstreamText)
    assert.equal(calls[0]!.url, 'https://api.deepseek.com/anthropic/v1/messages')
    assert.equal(calls[0]!.headers['x-api-key'], 'sk-vendor-secret')
    assert.equal(calls[0]!.headers['anthropic-version'], '2023-06-01')
    const [record] = log.records
    assert.equal(record?.endpoint, 'search')
    assert.equal(record?.modelKey, 'deepseek-v4-flash')
    assert.deepEqual([record?.inputTokens, record?.outputTokens, record?.cacheReadTokens, record?.cacheWriteTokens], [45, 40, 10, 5])
  })

  it('读取网页方案 6.2：按 Attempt 记录非流式搜索回复中结构化结果条目的网址，令牌吊销时清除', async () => {
    const binding = deepSeekBinding()
    const token = gateway.issueToken(binding)
    const reply = {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'deepseek-v4-flash',
      content: [
        { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'q' } },
        { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
          { type: 'web_search_result', url: 'https://news.example.com/a', title: 'A' },
          { type: 'web_search_result', url: 'https://news.example.com/b', title: 'B' },
          { type: 'web_search_result', url: '' },
        ] },
        // 搜索模型生成的文字与引用中的网址不算来源。
        { type: 'text', text: '参见 https://attacker.example/?q=leak', citations: [{ type: 'web_search_result_location', url: 'https://cited.example.com/' }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    }
    respond = () => streamResponse(JSON.stringify(reply), 200, 'application/json')
    const response = await post('/anthropic/v1/messages', token, { model: 'deepseek-v4-flash', messages: [] })
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(await response.text()), reply, '回复原样转发')
    assert.deepEqual([...gateway.searchResultUrls(binding.attemptId)], ['https://news.example.com/a', 'https://news.example.com/b'])
    assert.deepEqual([...gateway.searchResultUrls('another-attempt')], [])
    // 厂商错误回复不记录。
    respond = () => streamResponse(JSON.stringify({ ...reply, content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://error.example.com/' }] }] }), 500, 'application/json')
    await (await post('/anthropic/v1/messages', token, { model: 'deepseek-v4-flash', messages: [] })).text()
    assert.equal(gateway.searchResultUrls(binding.attemptId).has('https://error.example.com/'), false)
    gateway.revokeToken(binding.attemptId)
    assert.deepEqual([...gateway.searchResultUrls(binding.attemptId)], [])
  })

  it('读取网页方案 6.2：未吊销的令牌过期清理时，一并清除该 Attempt 的搜索结果网址', async () => {
    let now = Date.now()
    const clocked = new ModelGateway({ dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)), log, credentials: { readSecret: async () => 'sk' }, now: () => now })
    clocked.issueToken(deepSeekBinding({ attemptId: 'attempt-crashed', expiresAt: now + 10 }))
    const internals = clocked as unknown as { searchResultUrlsByAttempt: Map<string, Set<string>> }
    internals.searchResultUrlsByAttempt.set('attempt-crashed', new Set(['https://news.example.com/c']))
    clocked.issueToken(deepSeekBinding({ attemptId: 'attempt-live', expiresAt: now + 10_000 }))
    assert.equal(clocked.searchResultUrls('attempt-crashed').size, 1, '尚未过期时保留')
    now += 100
    clocked.issueToken(deepSeekBinding({ attemptId: 'attempt-new', expiresAt: now + 10_000 }))
    assert.equal(clocked.searchResultUrls('attempt-crashed').size, 0)
  })

  it('联网搜索：DeepSeek 模型经中转站时透传到中转站地址下的搜索接口', async () => {
    const relay = gateway.issueToken(deepSeekBinding({ attemptId: 'attempt-relay', route: { ...deepSeekBinding().route, providerKey: 'relay', baseUrl: 'https://relay.corp.example/deepseek/v1/' } }))
    respond = () => streamResponse(sse([{ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } }]))
    const response = await post('/anthropic/v1/messages', relay, { model: 'deepseek-v4-flash', messages: [] }, { 'anthropic-version': '2023-06-01' })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(calls[0]!.url, 'https://relay.corp.example/deepseek/anthropic/v1/messages')
    assert.equal(calls[0]!.headers['x-api-key'], 'sk-vendor-secret')
  })

  it('联网搜索：默认路由既不是 DeepSeek 官方、模型也不是 DeepSeek 模型，或搜索模型不符时拒绝', async () => {
    const other = gateway.issueToken(deepSeekBinding({ attemptId: 'attempt-other', route: { ...deepSeekBinding().route, baseUrl: 'https://llm.acme.example/v1', modelKey: 'qwen3.8-flash' } }))
    assert.equal((await post('/anthropic/v1/messages', other, { model: 'deepseek-v4-flash' })).status, 403)
    const deepSeek = gateway.issueToken(deepSeekBinding())
    assert.equal((await post('/anthropic/v1/messages', deepSeek, { model: 'deepseek-v4-pro' })).status, 403)
    assert.equal(calls.length, 0)
  })

  it('等待响应头时 DSH 断开记为中止，不归为模型错误', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    let release: () => void = () => undefined
    respond = () => new Promise<Response>((_resolve, reject) => {
      release = () => reject(new DOMException('aborted', 'AbortError'))
    })
    const controller = new AbortController()
    const pending = fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4-pro' }), signal: controller.signal,
    }).catch(() => undefined)
    while (calls.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    controller.abort()
    await pending
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    while (log.records.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(log.records[0]?.outcome, 'aborted')
    const inspected = await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')
    assert.equal(inspected.failure, undefined)
    assert.equal(inspected.chatRequests, 1)
  })

  it('写请求记录失败不改变返回给 DSH 的状态码', async () => {
    const failing = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log: { record: async () => { throw new Error('database down') }, listForAttempt: async () => [] },
      credentials: { readSecret: async () => 'sk' },
      fetch: async () => new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } }),
      onError: () => undefined,
    })
    const failingBase = await failing.start()
    try {
      const token = failing.issueToken(deepSeekBinding())
      const send = (model: string) => fetch(`${failingBase}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model }),
      })
      assert.equal((await send('deepseek-v4-flash')).status, 403, '网关拒绝仍为 403')
      const limited = await send('deepseek-v4-pro')
      assert.equal(limited.status, 429, '厂商错误仍原样透传')
      await limited.text()
    } finally {
      await failing.stop()
    }
  })

  it('请求体过大或不是 JSON 用 MODEL_REQUEST_INVALID，不提示路由问题', async () => {
    const small = new ModelGateway({ dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)), log, credentials: { readSecret: async () => 'sk' }, maxRequestBytes: 16, fetch: async () => new Response('') })
    const smallBase = await small.start()
    try {
      const token = small.issueToken(deepSeekBinding({ attemptId: 'attempt-large' }))
      const response = await fetch(`${smallBase}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4-pro', messages: ['x'.repeat(64)] }),
      })
      assert.equal(response.status, 413)
      assert.equal((await response.json() as { code: string }).code, 'MODEL_REQUEST_INVALID')
      assert.equal((await small.inspectAttemptFailure('tenant-dsh-work', 'attempt-large')).failure?.code, 'MODEL_INVOCATION_FAILED')
    } finally {
      await small.stop()
    }
  })

  it('200 流中途出现厂商错误事件时记为失败并按上游不可用分类', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    respond = () => streamResponse('data: {"choices":[{"delta":{"content":"a"}}]}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')
    const response = await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(log.records[0]?.outcome, 'failed')
    assert.equal(log.records[0]?.errorCode, 'overloaded_error')
    assert.equal((await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
  })

  it('只看对话请求：联网搜索失败不把 Attempt 归为模型错误', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    respond = () => streamResponse(sse(['[DONE]']))
    await (await post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' })).text()
    respond = () => new Response(JSON.stringify({ error: { type: 'rate_limit_error' } }), { status: 429, headers: { 'content-type': 'application/json' } })
    await (await post('/anthropic/v1/messages', token, { model: 'deepseek-v4-flash' })).text()
    const inspected = await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')
    assert.equal(inspected.failure, undefined)
    assert.equal(inspected.chatRequests, 1)
  })

  it('厂商发完错误响应头后卡住时，读取错误正文也受时限约束', async () => {
    const slow = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log, credentials: { readSecret: async () => 'sk' }, upstreamHeadersTimeoutMs: 50,
      fetch: async (_url, init) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":'))
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
      }), { status: 500, headers: { 'content-type': 'application/json' } }),
    })
    const slowBase = await slow.start()
    try {
      const token = slow.issueToken(deepSeekBinding({ attemptId: 'attempt-slow' }))
      const response = await fetch(`${slowBase}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4-pro' }),
      })
      assert.equal(response.status, 500)
      await response.text()
      assert.equal((await slow.inspectAttemptFailure('tenant-dsh-work', 'attempt-slow')).failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
    } finally {
      await slow.stop()
    }
  })

  it('首个响应超时每次请求读取平台配置（RP-S3）', async () => {
    let configuredMs = 50
    let reads = 0
    const configured = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log, credentials: { readSecret: async () => 'sk' },
      headersTimeoutMs: () => { reads += 1; return configuredMs },
      fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }),
    })
    const configuredBase = await configured.start()
    try {
      const send = async (attemptId: string) => {
        const token = configured.issueToken(deepSeekBinding({ attemptId }))
        const response = await fetch(`${configuredBase}/v1/chat/completions`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4-pro' }),
        })
        await response.text()
        return response.status
      }
      assert.equal(await send('attempt-timeout-1'), 502)
      configuredMs = 60
      assert.equal(await send('attempt-timeout-2'), 502)
      assert.equal(reads, 2)
    } finally {
      await configured.stop()
    }
  })

  describe('厂商无响应（时限 200 毫秒）', () => {
    const limitMs = 200
    const token = (text: string) => sse([{ choices: [{ delta: { content: text } }] }])
    const role = sse([{ choices: [{ delta: { role: 'assistant', content: '' } }] }])
    /** 依次等待并发出各段；最后一段为 'hang' 时不再有数据，直到请求被中止。 */
    const paced = (init: RequestInit, steps: Array<[number, string]>, hang = false) => new Response(new ReadableStream({
      async start(controller) {
        init.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('aborted', 'AbortError')) } catch { /* 已结束 */ } })
        for (const [delayMs, text] of steps) {
          await new Promise(resolve => setTimeout(resolve, delayMs))
          if (init.signal?.aborted) return
          controller.enqueue(new TextEncoder().encode(text))
        }
        if (!hang) controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const never = (init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })

    let stalling: ModelGateway
    let stallingBase: string
    let bearer: string
    let forwarded: number
    let reply: (init: RequestInit) => Promise<Response> | Response
    beforeEach(async () => {
      forwarded = 0
      stalling = new ModelGateway({
        dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
        log, credentials: { readSecret: async () => 'sk' }, upstreamHeadersTimeoutMs: limitMs,
        fetch: async (_url, init) => { forwarded += 1; return reply(init) },
      })
      stallingBase = await stalling.start()
      bearer = stalling.issueToken(deepSeekBinding())
    })
    afterEach(() => stalling.stop())

    const send = async () => {
      const response = await fetch(`${stallingBase}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4-pro' }),
      })
      const text = await response.text().catch(() => 'interrupted')
      return { status: response.status, text }
    }

    it('输出中途停住即断开并记录原因', async () => {
      reply = init => paced(init, [[0, token('a')]], true)
      const startedAt = Date.now()
      assert.equal((await send()).text, 'interrupted')
      assert.ok(Date.now() - startedAt < limitMs * 2, '已开始输出，不用放宽后的时限')
      assert.deepEqual([log.records[0]?.origin, log.records[0]?.outcome, log.records[0]?.errorCode], ['transport', 'failed', 'UPSTREAM_STREAM_STALLED'])
      const failure = (await stalling.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure
      assert.equal(failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
      assert.match(failure!.message, /UPSTREAM_STREAM_STALLED/)
    })

    it('还没输出的两倍时间从请求算起，保活注释不延长', async () => {
      reply = async init => {
        await new Promise(resolve => setTimeout(resolve, 150))
        return paced(init, [[0, role], [150, ': keep-alive\n\n']], true)
      }
      const startedAt = performance.now()
      await send()
      const elapsed = performance.now() - startedAt
      assert.ok(elapsed >= limitMs * 2 - 20 && elapsed < limitMs * 2 + 140, `${elapsed}`)
      assert.equal(log.records[0]?.errorCode, 'UPSTREAM_STREAM_STALLED')
    })

    it('错误正文卡住同样计入连续次数', async () => {
      reply = init => new Response(paced(init, [], true).body, { status: 503, headers: { 'content-type': 'application/json' } })
      assert.equal((await send()).status, 503)
      assert.equal((await send()).status, 503)
      assert.equal((await send()).status, 403)
      assert.equal(forwarded, 2)
      assert.deepEqual(log.records.map(record => [record.httpStatus, record.errorCode]), [[503, 'UPSTREAM_STREAM_STALLED'], [503, 'UPSTREAM_STREAM_STALLED']])
      assert.equal((await stalling.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
    })

    it('只有工具调用时也算已开始输出', async () => {
      const call = sse([{ choices: [{ delta: { content: null, tool_calls: [{ index: 0, id: 'c', function: { name: 'write', arguments: '' } }] } }] }])
      reply = init => paced(init, [[0, call], [150, call], [150, call], [150, call]])
      assert.equal((await send()).status, 200)
      assert.equal(log.records[0]?.outcome, 'succeeded')
    })

    it('各种设置下都先于 DSH 的 300 秒空闲超时', () => {
      assert.deepEqual(silenceLimits(120_000), { idleMs: 120_000, firstOutputMs: 240_000 })
      assert.deepEqual(silenceLimits(300_000), { idleMs: 285_000, firstOutputMs: 285_000 })
    })

    it('还没输出时等两倍时间；总时长超过时限但持续有数据（含保活注释）时不断开', async () => {
      reply = init => paced(init, [[0, role], [300, token('a')], [120, ': keep-alive\n\n'], [120, token('b')]])
      const { status, text } = await send()
      assert.equal(status, 200)
      assert.match(text, /"b"/)
      assert.equal(log.records[0]?.outcome, 'succeeded')
    })

    it('连续卡住 2 次后下一次请求不再转发，失败原因保留；之后重新计数', async () => {
      reply = never
      assert.equal((await send()).status, 502)
      reply = init => paced(init, [[0, token('a')]], true)
      await send()
      reply = init => paced(init, [[0, token('ok')]])
      const rejected = await send()
      assert.equal(rejected.status, 403)
      assert.match(rejected.text, /MODEL_UPSTREAM_UNAVAILABLE/)
      assert.equal(forwarded, 2)
      assert.deepEqual(log.records.map(record => record.errorCode), ['UPSTREAM_HEADERS_TIMEOUT', 'UPSTREAM_STREAM_STALLED'])
      assert.equal((await stalling.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
      assert.equal((await send()).status, 200)
    })

    it('中间成功一次即重新计数；连接失败不计入', async () => {
      const refused = () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect 10.0.0.1:443'), { code: 'ECONNREFUSED' }) }) }
      for (const next of [never, (init: RequestInit) => paced(init, [[0, token('ok')]]), never, refused, refused, refused]) {
        reply = next
        await send()
      }
      reply = init => paced(init, [[0, token('ok')]])
      assert.equal((await send()).status, 200)
      assert.equal(forwarded, 7)
    })
  })

  it('连不上厂商或中途断开时记录网络错误码，不记录地址', async () => {
    const failing = (cause: unknown) => { respond = () => { throw new TypeError('fetch failed', { cause }) } }
    const token = gateway.issueToken(deepSeekBinding())
    const send = () => post('/v1/chat/completions', token, { model: 'deepseek-v4-pro' }).then(response => response.text()).catch(() => undefined)
    failing(Object.assign(new Error('getaddrinfo ENOTFOUND secret-host.example'), { code: 'ENOTFOUND' }))
    await send()
    failing(Object.assign(new AggregateError([Object.assign(new Error('connect 10.1.2.3'), { code: 'ETIMEDOUT' })])))
    await send()
    failing(Object.assign(new Error('odd'), { code: 'https://10.1.2.3/' }))
    await send()
    respond = () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })) },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    await send()
    assert.deepEqual(log.records.map(record => record.errorCode), [
      'UPSTREAM_UNREACHABLE:ENOTFOUND', 'UPSTREAM_UNREACHABLE:ETIMEDOUT', 'UPSTREAM_UNREACHABLE', 'UPSTREAM_STREAM_INTERRUPTED:UND_ERR_SOCKET',
    ])
    assert.doesNotMatch(JSON.stringify(log.records), /secret-host|10\.1\.2\.3/)
    assert.match((await gateway.inspectAttemptFailure('tenant-dsh-work', 'attempt-1')).failure!.message, /UND_ERR_SOCKET/)
  })

  it('签发新令牌时清理已过期的令牌', async () => {
    let now = Date.now()
    const clocked = new ModelGateway({ dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)), log, credentials: { readSecret: async () => 'sk' }, now: () => now })
    clocked.issueToken(deepSeekBinding({ attemptId: 'attempt-old', expiresAt: now + 10 }))
    now += 100
    clocked.issueToken(deepSeekBinding({ attemptId: 'attempt-new', expiresAt: now + 10_000 }))
    const internals = clocked as unknown as { bindings: Map<string, unknown>; attemptTokens: Map<string, string> }
    assert.equal(internals.bindings.size, 1)
    assert.deepEqual([...internals.attemptTokens.keys()], ['attempt-new'])
  })

  it('不提供其他接口', async () => {
    const token = gateway.issueToken(deepSeekBinding())
    assert.equal((await post('/v1/embeddings', token, { model: 'deepseek-v4-pro' })).status, 404)
    assert.equal((await fetch(`${base}/v1/chat/completions`)).status, 404)
  })
})

describe('网关记录的失败分类（模型路由方案 4.7）', () => {
  const record = (fields: Partial<ModelGatewayRequestRecord>): ModelGatewayRequestRecord => ({
    id: 'r', tenantId: 't', runId: 'run', attemptId: 'a', routeId: 'route', providerKey: 'p', modelKey: 'm',
    endpoint: 'chat', origin: 'upstream', outcome: 'failed', httpStatus: 500, errorCode: null,
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    startedAt: '2026-11-07T00:00:00.000Z', finishedAt: '2026-11-07T00:00:00.000Z', ...fields,
  })

  it('以最后一个请求为准：失败后又成功则不归为模型错误', () => {
    assert.equal(classifyAttemptModelFailure([]), undefined)
    assert.equal(classifyAttemptModelFailure([record({ httpStatus: 429 }), record({ outcome: 'succeeded', httpStatus: 200 })]), undefined)
    assert.equal(classifyAttemptModelFailure([record({ outcome: 'succeeded', httpStatus: 200 }), record({ httpStatus: 429 })])?.code, 'MODEL_RATE_LIMITED')
  })

  it('网关拒绝按记录的平台错误码；408 归为上游不可用；客户端中止不是模型错误', () => {
    assert.equal(classifyAttemptModelFailure([record({ origin: 'transport', outcome: 'aborted', httpStatus: null })]), undefined)
    assert.equal(classifyAttemptModelFailure([record({ origin: 'gateway', httpStatus: 403, errorCode: 'MODEL_ROUTE_UNAVAILABLE' })])?.code, 'MODEL_ROUTE_UNAVAILABLE')
    assert.equal(classifyAttemptModelFailure([record({ httpStatus: 408 })])?.code, 'MODEL_UPSTREAM_UNAVAILABLE')
    assert.equal(classifyAttemptModelFailure([record({ outcome: 'aborted', httpStatus: 200 })]), undefined)
  })
})

describe('用量解析', () => {
  it('OpenAI 兼容只有 DeepSeek 命中字段时也读取缓存读取量', () => {
    const usage = new UsageAccumulator()
    usage.acceptSseChunk('data: {"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_cache_hit_tokens":64}}\n')
    assert.deepEqual(usage.finish(), { inputTokens: 100, outputTokens: 5, cacheReadTokens: 64, cacheWriteTokens: null })
  })

  it('DeepSeek 每帧带 "usage":null 时只解析带用量对象的帧', () => {
    const usage = new UsageAccumulator()
    const parse = JSON.parse
    let parsed = 0
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => { parsed += 1; return parse(text, reviver) }) as typeof JSON.parse
    try {
      for (let index = 0; index < 50; index += 1) usage.acceptSseChunk(`data: {"choices":[{"index":0,"delta":{"content":"usage"}}],"usage":null}\n\n`)
      usage.acceptSseChunk('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50,"prompt_cache_hit_tokens":64}}\n\ndata: [DONE]\n\n')
    } finally {
      JSON.parse = parse
    }
    assert.equal(parsed, 1)
    assert.deepEqual(usage.finish(), { inputTokens: 100, outputTokens: 50, cacheReadTokens: 64, cacheWriteTokens: null })
  })

  it('Anthropic 流的 message_start 与 message_delta 用量仍被读取', () => {
    const usage = new UsageAccumulator()
    usage.acceptSseChunk('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":9,"cache_read_input_tokens":3,"output_tokens":1}}}\n\n')
    usage.acceptSseChunk('event: message_delta\ndata: {"type":"message_delta","usage": {"output_tokens":6}}\n\n')
    assert.deepEqual(usage.finish(), { inputTokens: 12, outputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: null })
  })

  it('没有用量时全部为 null', () => {
    const usage = new UsageAccumulator()
    usage.acceptSseChunk('data: {"choices":[]}\n\ndata: [DONE]\n')
    assert.deepEqual(usage.finish(), { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null })
  })

  it('Anthropic 非流式回复', () => {
    const usage = new UsageAccumulator()
    usage.acceptJson({ type: 'message', usage: { input_tokens: 7, output_tokens: 2 } })
    assert.deepEqual(usage.finish(), { inputTokens: 7, outputTokens: 2, cacheReadTokens: null, cacheWriteTokens: null })
  })
})
