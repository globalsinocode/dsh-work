import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'

import { WeKnoraDouble } from '../../testing/weknora-double.ts'
import { weknoraServiceRoot, WeKnoraClient, WeKnoraRequestError, WeKnoraUnavailableError } from './weknora-client.ts'

const double = new WeKnoraDouble()
let baseUrl = ''

before(async () => { baseUrl = await double.start() })
after(async () => { await double.stop() })
beforeEach(() => {
  double.reset()
  double.documents = [{ id: 'doc-1', knowledgeBaseId: 'kb-1', title: '库存规范', fileName: '库存规范.pdf', updatedAt: '2026-08-01T09:30:00Z' }]
  double.chunks = [{ id: 'chunk-1', knowledgeId: 'doc-1', content: '安全库存不低于七天用量。', score: 0.82 }]
})

const client = (timeoutMs?: number) => new WeKnoraClient({ baseUrl, apiKey: double.apiKey, timeoutMs })

test('检索只调用 knowledge-search，带 API Key，不传 rerank（4.3）', async () => {
  double.rerankOutcome = 'ok'
  const { results, rerankOutcome } = await client().search({ query: '安全库存', knowledgeBaseIds: ['kb-1'], matchCount: 10 })
  assert.deepEqual(results, [{
    id: 'chunk-1', content: '安全库存不低于七天用量。', knowledge_id: 'doc-1', knowledge_base_id: 'kb-1',
    knowledge_title: '库存规范', knowledge_filename: '库存规范.pdf', score: 0.82,
  }])
  // 功能规则第 11 节：带回 meta.rerank.outcome；格式不符的值不记录。
  assert.equal(rerankOutcome, 'ok')
  double.rerankOutcome = 'Bad Value!'
  assert.equal((await client().search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1 })).rerankOutcome, null)
  const [request] = double.requests
  assert.equal(request?.path, '/api/v1/knowledge-search')
  assert.equal(request?.apiKey, double.apiKey)
  assert.deepEqual(request?.body, { query: '安全库存', knowledge_base_ids: ['kb-1'], match_count: 10 })
})

test('地址带 /api/v1（WeKnora 文档的写法）时不重复拼接', async () => {
  double.requests.length = 0
  await new WeKnoraClient({ baseUrl: `${baseUrl}/api/v1/`, apiKey: double.apiKey }).search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1 })
  assert.equal(double.requests.at(-1)?.path, '/api/v1/knowledge-search')
})

test('服务根地址：按路径去掉 /api/v1，大小写与重复都处理，保留子路径', () => {
  assert.equal(weknoraServiceRoot('http://host:8081/api/v1/'), 'http://host:8081')
  assert.equal(weknoraServiceRoot('http://host/API/V1'), 'http://host')
  assert.equal(weknoraServiceRoot('http://host/api/v1/api/v1'), 'http://host')
  assert.equal(weknoraServiceRoot('http://host/weknora/api/v1'), 'http://host/weknora')
  assert.equal(weknoraServiceRoot('http://host/weknora/'), 'http://host/weknora')
})

test('文档元数据批量读取 updated_at 与所属知识库', async () => {
  assert.deepEqual(await client().knowledgeBatch(['doc-1']), [{
    id: 'doc-1', knowledge_base_id: 'kb-1', title: '库存规范', file_name: '库存规范.pdf', updated_at: '2026-08-01T09:30:00Z',
    parse_status: 'completed',
  }])
  assert.deepEqual(await client().knowledgeBatch([]), [])
})

test('新建文档型知识库时带上统一嵌入模型（4.6）', async () => {
  const created = await client().createKnowledgeBase({ name: '制度库', description: '', embeddingModelId: 'embed-1' })
  assert.match(created.id, /^kb-double-/)
  assert.deepEqual(double.requests.at(-1)?.body, { name: '制度库', description: '', type: 'document', embedding_model_id: 'embed-1' })
})

test('不可用按原因分类：5xx、认证失败、限流、超时、连接失败（第 7 节）', async () => {
  const reason = async (run: () => Promise<unknown>) => {
    const error = await run().then(() => null, (caught: unknown) => caught)
    assert.ok(error instanceof WeKnoraUnavailableError, String(error))
    return error.reason
  }
  const search = (instance = client()) => instance.search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 10 })
  double.failWith = 503
  assert.equal(await reason(() => search()), 'server')
  double.failWith = 429
  assert.equal(await reason(() => search()), 'rate_limited')
  double.failWith = null
  assert.equal(await reason(() => new WeKnoraClient({ baseUrl, apiKey: 'wrong' }).search({ query: 'q', knowledgeBaseIds: [], matchCount: 1 })), 'auth')
  double.delayMs = 200
  assert.equal(await reason(() => search(client(50))), 'timeout')
  // 平台配置的检索超时每次请求读取（RP-S3）：调大后同一客户端的下一次检索按新值。
  let searchMs = 50
  const configured = new WeKnoraClient({ baseUrl, apiKey: double.apiKey, timeouts: () => ({ searchMs, uploadMs: 120_000 }) })
  assert.equal(await reason(() => search(configured)), 'timeout')
  searchMs = 2000
  await search(configured)
  double.delayMs = 0
  assert.equal(await reason(() => new WeKnoraClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }).search({ query: 'q', knowledgeBaseIds: [], matchCount: 1 })), 'network')
})

test('400、404 等请求错误与不可用区分，错误信息不含 API Key', async () => {
  const error = await client().createKnowledgeBase({ name: '', description: '', embeddingModelId: 'embed-1' }).then(() => null, (caught: unknown) => caught)
  assert.ok(error instanceof WeKnoraRequestError)
  assert.equal(error.status, 400)
  assert.doesNotMatch(error.message, new RegExp(double.apiKey))
})

test('整体时限已到时不再发请求，按超时处理；未到时限照常检索', async () => {
  double.requests.length = 0
  await assert.rejects(
    client(10_000).search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1, deadline: Date.now() - 1 }),
    (error: unknown) => error instanceof WeKnoraUnavailableError && error.reason === 'timeout',
  )
  assert.equal(double.requests.length, 0)
  const { results } = await client(10_000).search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1, deadline: Date.now() + 5_000 })
  assert.equal(results.length, 1)
  assert.equal(client(1234).searchTimeoutMs, 1234)
})

test('只读分块接口携带分页，校验文档归属与总数', async () => {
  assert.deepEqual(await client().listChunks('doc-1', { page: 1, pageSize: 10, deadline: Date.now() + 2000 }), { contents: ['安全库存不低于七天用量。'], total: 1 })
  assert.equal(double.requests.at(-1)?.method, 'GET')
  assert.match(double.requests.at(-1)?.path ?? '', /chunks\/doc-1/)
  const malformed = new WeKnoraClient({ baseUrl, apiKey: double.apiKey, fetch: async () => Response.json({ total: 1, data: [{ content: 'text', knowledge_id: 'other' }] }) })
  await assert.rejects(malformed.listChunks('doc-1', { page: 1, pageSize: 10 }), WeKnoraUnavailableError)
})


test('HTTP 200 的重排序错误不暴露召回分数，保留安全诊断且不重试', async () => {
  for (const outcome of ['model_error', 'model_unavailable']) {
    double.rerankOutcome = outcome
    double.requests.length = 0
    await assert.rejects(client().search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 20 }),
      (error: unknown) => error instanceof WeKnoraUnavailableError && error.reason === 'server'
        && error.rerankOutcome === outcome && !error.message.includes(double.apiKey))
    assert.equal(double.requests.length, 1)
  }
})

test('检索和元数据的取消信号在发送前阻止请求', async () => {
  const controller = new AbortController()
  controller.abort()
  double.requests.length = 0
  await assert.rejects(client().search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1, signal: controller.signal }), controller.signal.reason)
  await assert.rejects(client().knowledgeBatch(['doc-1'], { signal: controller.signal }), controller.signal.reason)
  assert.equal(double.requests.length, 0)
})

test('检索读取正文期间取消会中断读取，保留取消语义', async () => {
  const controller = new AbortController()
  let reading!: () => void
  const started = new Promise<void>(resolve => { reading = resolve })
  let sends = 0
  const configured = new WeKnoraClient({ baseUrl, apiKey: double.apiKey, fetch: async (_url, init) => {
    sends++
    return new Response(new ReadableStream({
      start(stream) {
        init!.signal!.addEventListener('abort', () => stream.error(init!.signal!.reason), { once: true })
        stream.enqueue(new TextEncoder().encode('{"data":'))
        reading()
      },
    }), { headers: { 'content-type': 'application/json' } })
  } })
  const pending = configured.search({ query: 'q', knowledgeBaseIds: ['kb-1'], matchCount: 1, signal: controller.signal })
  await started
  controller.abort()
  await assert.rejects(pending, controller.signal.reason)
  assert.equal(sends, 1)
})
