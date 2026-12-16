import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import WebSocket, { WebSocketServer } from 'ws'

import { DashScopeAsrProvider } from '../../modules/speech/dashscope-asr-provider.ts'
import { SpeechSessionManager } from '../../modules/speech/speech-session-manager.ts'
import type { SpeechUpstream } from '../../modules/speech/speech-settings.ts'
import type { RequestIdentity } from '../../modules/identity/types.ts'
import { attachSpeechStream, SPEECH_STREAM_PATH } from './speech-ws.ts'

/**
 * 语音输入方案 3.2：握手校验（421 / 403 / 401 / 503）、经百炼协议的端到端收发、取消、上游拒绝，
 * 以及停机先关语音会话、`server.close()` 回调能执行。上游是按百炼文档实现的假服务。
 */
interface FakeTask { headers: IncomingMessage['headers']; runTask: Record<string, any>; audioBytes: number; closed: boolean }

let upstreamServer: WebSocketServer
let upstreamUrl: string
const tasks: FakeTask[] = []
let rejectUpstream = false

before(async () => {
  upstreamServer = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: (_info, done) => done(!rejectUpstream, 401) })
  await new Promise<void>(resolve => upstreamServer.once('listening', () => resolve()))
  upstreamUrl = `ws://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}/api-ws/v1/inference`
  upstreamServer.on('connection', (socket, request) => {
    const task: FakeTask = { headers: request.headers, runTask: {}, audioBytes: 0, closed: false }
    tasks.push(task)
    socket.on('close', () => { task.closed = true })
    const event = (name: string, payload: Record<string, unknown> = {}) =>
      socket.send(JSON.stringify({ header: { task_id: task.runTask.header?.task_id, event: name, attributes: {} }, payload }))
    const sentence = (text: string, end: boolean) => event('result-generated', {
      output: { sentence: { begin_time: 0, end_time: end ? 1000 : null, text, heartbeat: false, sentence_end: end, words: [] } },
      usage: end ? { duration: 1 } : null,
    })
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        task.audioBytes += (data as Buffer).byteLength
        if (task.audioBytes === 6400) {
          event('result-generated', { output: { sentence: { text: '', heartbeat: true, sentence_end: false } } })
          sentence('帮我查一下', false)
        }
        return
      }
      const message = JSON.parse(data.toString())
      if (message.header.action === 'run-task') {
        task.runTask = message
        event('task-started')
      } else if (message.header.action === 'finish-task') {
        sentence('帮我查一下上周订单。', true)
        event('task-finished', { output: {}, usage: null })
      }
    })
  })
})

after(async () => {
  await new Promise(resolve => upstreamServer.close(resolve))
})

interface Harness {
  server: Server
  origin: string
  url: string
  stream: ReturnType<typeof attachSpeechStream>
  manager: SpeechSessionManager
  usage: { outcome: string; audioSeconds: number }[]
  errors: { code: string; detail: string }[]
  enabled: { value: boolean }
}

async function harness(): Promise<Harness> {
  const server = createServer((_request, response) => { response.statusCode = 404; response.end() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const usage: Harness['usage'] = []
  const errors: Harness['errors'] = []
  const enabled = { value: true }
  const manager = new SpeechSessionManager({
    provider: new DashScopeAsrProvider({ startTimeoutMs: 2_000, finishTimeoutMs: 1_000 }),
    maxDurationSeconds: () => 60,
    recordUsage: async input => { usage.push(input) },
    recordError: async input => { errors.push(input) },
  })
  const upstream: SpeechUpstream = { provider: 'dashscope', model: 'paraformer-realtime-v2', wsUrl: upstreamUrl, apiKey: 'test-key' }
  const stream = attachSpeechStream(server, {
    sessions: manager,
    audience: { allowedOrigins: [origin] },
    authenticate: async request => {
      if (!request.headers.cookie?.includes('session=ok')) throw Object.assign(new Error('请先登录'), { status: 401 })
      return { userId: `U-${request.headers['x-test-user'] ?? '1'}`, roleIds: [], dataScopes: [] } as unknown as RequestIdentity
    },
    authorizeWorkbench: async input => {
      if (input.userId === 'U-blocked') throw Object.assign(new Error('没有权限'), { status: 403 })
    },
    upstream: async () => (enabled.value ? upstream : null),
  })
  return { server, origin, url: `${origin.replace('http', 'ws')}${SPEECH_STREAM_PATH}`, stream, manager, usage, errors, enabled }
}

async function close(h: Harness) {
  await h.stream.closeAll()
  await new Promise(resolve => h.server.close(resolve))
}

/** 握手结果：成功返回已打开的连接，失败返回 HTTP 状态。 */
function connect(url: string, headers: Record<string, string>): Promise<WebSocket | number> {
  return new Promise(resolve => {
    const socket = new WebSocket(url, { headers })
    socket.on('open', () => resolve(socket))
    socket.on('unexpected-response', (_request, response) => { resolve(response.statusCode ?? 0); response.resume() })
    socket.on('error', () => resolve(0))
  })
}

function collect(socket: WebSocket) {
  const messages: Record<string, any>[] = []
  const closed = new Promise<number>(resolve => socket.on('close', code => resolve(code)))
  socket.on('message', data => messages.push(JSON.parse(data.toString())))
  const next = (type: string) => new Promise<Record<string, any>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type}: ${JSON.stringify(messages)}`)), 3_000)
    const check = () => {
      const found = messages.find(message => message.type === type)
      if (found) { clearTimeout(timer); resolve(found) } else setTimeout(check, 5)
    }
    check()
  })
  return { messages, closed, next }
}

test('handshake: wrong entry 421, missing or foreign Origin 403, no login 401, no workbench access 403, unavailable 503, other paths 404', async () => {
  const h = await harness()
  try {
    const good = { Origin: h.origin, Cookie: 'session=ok' }
    assert.equal(await connect(h.url, { Cookie: 'session=ok' }), 403)
    assert.equal(await connect(h.url, { ...good, Origin: 'http://evil.example' }), 403)
    assert.equal(await connect(h.url, { ...good, Origin: `${h.origin}/path` }), 403)
    assert.equal(await connect(h.url, { ...good, Host: 'evil.example' }), 421)
    assert.equal(await connect(h.url, { Origin: h.origin }), 401)
    assert.equal(await connect(h.url, { ...good, 'x-test-user': 'blocked' }), 403)
    assert.equal(await connect(h.url.replace('/stream', '/other'), good), 404)
    h.enabled.value = false
    assert.equal(await connect(h.url, good), 503)
    h.enabled.value = true
    const socket = await connect(h.url, good)
    assert.ok(socket instanceof WebSocket)
    socket.close()
  } finally {
    await close(h)
  }
})

test('end to end through the DashScope protocol: ready, partial, completed; key only in the handshake header', async () => {
  const h = await harness()
  tasks.length = 0
  try {
    const socket = await connect(h.url, { Origin: h.origin, Cookie: 'session=ok' }) as WebSocket
    const client = collect(socket)
    socket.send(JSON.stringify({ type: 'start', languageHints: ['zh'] }))
    await client.next('ready')
    for (let index = 0; index < 4; index += 1) socket.send(new Uint8Array(3200))
    const partial = await client.next('partial')
    assert.equal(partial.text, '帮我查一下')
    socket.send(JSON.stringify({ type: 'stop' }))
    const completed = await client.next('completed')
    assert.deepEqual(completed, { type: 'completed', text: '帮我查一下上周订单。', reason: 'user_stop' })
    assert.equal(await client.closed, 1000)

    const task = tasks[0]!
    assert.equal(task.headers.authorization, 'bearer test-key')
    assert.equal(task.headers['x-dashscope-datainspection'], undefined)
    assert.match(task.runTask.header.task_id, /^[0-9a-f]{32}$/)
    assert.deepEqual({ ...task.runTask.header, task_id: 'x' }, { action: 'run-task', task_id: 'x', streaming: 'duplex' })
    assert.deepEqual(task.runTask.payload, {
      task_group: 'audio', task: 'asr', function: 'recognition', model: 'paraformer-realtime-v2',
      parameters: { format: 'pcm', sample_rate: 16000, language_hints: ['zh'] }, input: {},
    })
    assert.ok(!JSON.stringify(task.runTask).includes('test-key'))
    assert.equal(task.audioBytes, 12_800)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(task.closed, true)
    assert.deepEqual(h.usage, [{ userId: 'U-1', provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 0.4, outcome: 'completed' }])
  } finally {
    await close(h)
  }
})

test('cancel closes the upstream task; the upstream rejecting the key reports speech_upstream_unavailable', async () => {
  const h = await harness()
  tasks.length = 0
  try {
    const socket = await connect(h.url, { Origin: h.origin, Cookie: 'session=ok' }) as WebSocket
    const client = collect(socket)
    socket.send(JSON.stringify({ type: 'start' }))
    await client.next('ready')
    socket.send(JSON.stringify({ type: 'cancel' }))
    assert.equal(await client.closed, 1000)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(tasks[0]!.closed, true)
    assert.equal(h.usage[0]!.outcome, 'canceled')

    rejectUpstream = true
    const rejected = await connect(h.url, { Origin: h.origin, Cookie: 'session=ok' }) as WebSocket
    const failed = collect(rejected)
    rejected.send(JSON.stringify({ type: 'start' }))
    const error = await failed.next('error')
    assert.equal(error.code, 'speech_upstream_unavailable')
    assert.equal(await failed.closed, 1011)
    assert.match(h.errors[0]!.detail, /401/)
    assert.ok(!h.errors[0]!.detail.includes('test-key'))
  } finally {
    rejectUpstream = false
    await close(h)
  }
})

test('shutdown: closing speech sessions first lets server.close() call back while a recording is open', async () => {
  const h = await harness()
  const socket = await connect(h.url, { Origin: h.origin, Cookie: 'session=ok' }) as WebSocket
  const client = collect(socket)
  socket.send(JSON.stringify({ type: 'start' }))
  await client.next('ready')
  socket.send(new Uint8Array(3200))
  await h.stream.closeAll()
  const closedCallback = await Promise.race([
    new Promise<boolean>(resolve => h.server.close(() => resolve(true))),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
  ])
  assert.equal(closedCallback, true)
  assert.equal(await client.closed, 1001)
  assert.equal(h.usage[0]!.outcome, 'canceled')
  assert.equal(h.manager.activeCount, 0)
})

test('shutdown: new speech handshakes are refused once closing starts', async () => {
  const h = await harness()
  await h.stream.closeAll()
  try {
    assert.equal(await connect(h.url, { Origin: h.origin, Cookie: 'session=ok' }), 503)
  } finally {
    await new Promise(resolve => h.server.close(resolve))
  }
})
