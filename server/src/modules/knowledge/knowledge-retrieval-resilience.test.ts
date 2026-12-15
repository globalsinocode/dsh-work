import assert from 'node:assert/strict'
import { test } from 'node:test'
import { KnowledgeRetrievalResilience } from './knowledge-retrieval-resilience.ts'
import { WeKnoraClient, WeKnoraUnavailableError } from './weknora-client.ts'

const input = { query: 'q', knowledgeBaseIds: ['kb'], matchCount: 3 }
const valid = () => Response.json({ data: [{ id: 'c', content: 'safe', knowledge_id: 'd', score: 0.8 }], meta: { rerank: { outcome: 'ok' } } })
const fail = () => new WeKnoraUnavailableError('server', 'safe', null, true)
const budget = () => ({ deadline: Date.now() + 20_000, retried: false })

test('one shared retry across search and metadata; successful results delivered once', async () => {
  let calls = 0
  const client = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async () => {
    calls++
    if (calls === 1 || calls === 3) return new Response('', { status: 503 })
    return valid()
  } })
  const shared = budget()
  const result = await client.search({ ...input, budget: shared })
  assert.equal(result.results.length, 1)
  await assert.rejects(client.knowledgeBatch(['d'], { budget: shared }), { reason: 'server' })
  assert.equal(calls, 3)
  assert.equal(client.retrievalHealth.snapshot().retries, 1)
})

test('network and HTTP 502/503/504 recover after one delayed retry', async () => {
  for (const status of [0, 502, 503, 504]) {
    let calls = 0
    const start = Date.now()
    const client = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async () => {
      if (++calls > 1) return valid()
      if (!status) throw new TypeError('network')
      return new Response('', { status })
    } })
    assert.equal((await client.search(input)).results.length, 1)
    assert.equal(calls, 2)
    assert.ok(Date.now() - start >= 245)
  }
})

test('429/auth/protocol/HTTP200 model errors are never retried', async () => {
  for (const status of [429, 401, 403, 400, 200]) {
    let calls = 0
    const client = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async () => {
      calls++
      return status === 200 ? Response.json({ data: [{ id: 'raw', content: 'unsafe', knowledge_id: 'd', score: 1 }], meta: { rerank: { outcome: 'model_error' } } }) : new Response('', { status })
    } })
    await assert.rejects(client.search(input))
    assert.equal(calls, 1)
  }
})

test('20s deadline includes failed attempt/backoff/retry; metadata cannot reset it', async () => {
  let calls = 0
  const client = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async (_url, init) => {
    calls++
    if (calls === 1) return new Response('', { status: 503 })
    return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }))
  } })
  const shared = { deadline: Date.now() + 650, retried: false }
  const start = Date.now()
  await assert.rejects(client.search({ ...input, budget: shared }), { reason: 'timeout' })
  assert.ok(Date.now() - start < 900)
  assert.equal(calls, 2)
  await assert.rejects(client.knowledgeBatch(['d'], { budget: shared }), { reason: 'timeout' })
  assert.equal(calls, 2)
})

test('insufficient remaining budget does not start retry; cancellation interrupts backoff', async () => {
  const guard = new KnowledgeRetrievalResilience()
  let calls = 0
  await assert.rejects(guard.run({ deadline: Date.now() + 30, retried: false }, undefined, async () => { calls++; throw fail() }))
  assert.equal(calls, 1)
  const controller = new AbortController()
  const pending = guard.run(budget(), controller.signal, async () => { calls++; queueMicrotask(() => controller.abort()); throw fail() })
  await assert.rejects(pending, error => error === controller.signal.reason)
  assert.equal(calls, 2)
  assert.equal(guard.snapshot().consecutiveFailures, 1)
})

test('three final failures open 30s; one half-open probe, stale in-flight success cannot close it', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const guard = new KnowledgeRetrievalResilience()
  let release!: () => void
  const stale = guard.run(budget(), undefined, () => new Promise<void>(resolve => { release = resolve }))
  for (let i = 0; i < 3; i++) await assert.rejects(guard.run({ ...budget(), retried: true }, undefined, async () => { throw fail() }))
  assert.equal(guard.snapshot().state, 'open')
  release(); await stale
  assert.equal(guard.snapshot().state, 'open')
  let probes = 0
  await assert.rejects(guard.run(budget(), undefined, async () => { probes++ }), { reason: 'circuit_open' })
  now += 30_001
  const probe = guard.run(budget(), undefined, () => { probes++; return new Promise<void>(resolve => { release = resolve }) })
  assert.equal(guard.snapshot().state, 'half_open')
  await assert.rejects(guard.run(budget(), undefined, async () => { probes++ }), { reason: 'circuit_open' })
  release(); await probe
  assert.equal(probes, 1)
  assert.equal(guard.snapshot().state, 'closed')
  assert.equal(guard.snapshot().consecutiveFailures, 0)
  for (let i = 0; i < 3; i++) await assert.rejects(guard.run({ ...budget(), retried: true }, undefined, async () => { throw fail() }))
  now += 30_001
  let attempts = 0
  await assert.rejects(guard.run(budget(), undefined, async () => { attempts++; throw fail() }))
  assert.equal(attempts, 1)
  assert.equal(guard.snapshot().state, 'open')
})

test('management writes are never retried and do not alter retrieval circuit', async () => {
  let calls = 0
  const client = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async () => { calls++; return new Response('', { status: 503 }) } })
  await assert.rejects(client.createKnowledgeBase({ name: 'x', description: '', embeddingModelId: 'e' }))
  assert.equal(calls, 1)
  assert.equal(client.retrievalHealth.snapshot().requests, 0)
})

test('successful search cannot reset repeated metadata failures; half-open covers the whole delivery', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const c = new WeKnoraClient({ baseUrl: 'http://test', apiKey: 'secret', fetch: async input => {
    if (String(input).includes('knowledge-search')) return valid()
    return new Response('', { status: 503 })
  } })
  const retrieve = () => {
    const shared = { ...budget(), retried: true }
    return c.withRetrieval(shared, undefined, async () => {
      await c.search({ ...input, budget: shared })
      return c.knowledgeBatch(['d'], { budget: shared })
    })
  }
  for (let i = 0; i < 3; i++) await assert.rejects(retrieve(), { reason: 'server' })
  assert.equal(c.retrievalHealth.snapshot().state, 'open')
  const requests = c.retrievalHealth.snapshot().requests
  await assert.rejects(retrieve(), { reason: 'circuit_open' })
  assert.equal(c.retrievalHealth.snapshot().requests, requests)
  now += 30_001
  await assert.rejects(retrieve(), { reason: 'server' })
  assert.equal(c.retrievalHealth.snapshot().state, 'open')
  assert.equal(c.retrievalHealth.snapshot().consecutiveFailures, 4)
  assert.equal(c.retrievalHealth.snapshot().requests, requests + 2)
})
