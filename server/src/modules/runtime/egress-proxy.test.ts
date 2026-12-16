import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer, Socket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * 出站代理程序（执行容器出站白名单方案 5.2）的本机测试：用宿主机 python3 运行代理，
 * 回环地址上的回声服务作为白名单目标（`--test-allow-loopback` 只在这里使用）。
 */

const PROXY = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../config/egress-proxy/egress_proxy.py')

let root: string
let proxy: ChildProcess
let proxyPort: number
let echo: Server
let echoPort: number
let otherPort: number
const tokens = new Map<string, string>()

async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value))
}

async function setAllowlist(targets: Array<{ host: string; ports: number[] }>) {
  await writeJson(join(root, 'allowlist.json'), { targets })
  // 代理按修改时间重载；同一毫秒内连续写入时修改时间可能不变
  await new Promise(done => setTimeout(done, 20))
}

async function issueToken(name: string, overrides: Record<string, unknown> = {}) {
  const secret = `secret-${name}-${Math.random().toString(36).slice(2)}`
  tokens.set(name, secret)
  const digest = createHash('sha256').update(secret).digest('hex')
  await writeJson(join(root, 'tokens', `${digest}.json`), {
    attempt_id: `attempt-${name}`,
    subnet: '127.0.0.0/8',
    expires_at: Date.now() / 1000 + 3600,
    snapshot: [{ host: 'localhost', ports: [echoPort] }],
    upload_limit_bytes: 1024 * 1024,
    ...overrides,
  })
  return { secret, path: join(root, 'tokens', `${digest}.json`) }
}

function connect(target: string, secret?: string): Promise<{ status: number; reason: string | null; socket: Socket }> {
  return new Promise((done, fail) => {
    const socket = new Socket()
    let buffer = ''
    socket.once('error', fail)
    socket.connect(proxyPort, '127.0.0.1', () => {
      const auth = secret ? `Proxy-Authorization: Basic ${Buffer.from(`egress:${secret}`).toString('base64')}\r\n` : ''
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`)
    })
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1')
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.off('data', onData)
      const status = Number(buffer.slice(9, 12))
      const reason = /X-Egress-Reason: (\S+)/.exec(buffer)?.[1] ?? null
      done({ status, reason, socket })
    }
    socket.on('data', onData)
  })
}

async function roundTrip(socket: Socket, payload: string): Promise<string> {
  return new Promise(done => {
    socket.once('data', chunk => done(chunk.toString()))
    socket.write(payload)
  })
}

function closed(socket: Socket): Promise<void> {
  return new Promise(done => {
    if (socket.destroyed) return done()
    socket.once('close', () => done())
  })
}

async function logLines(name: string): Promise<Array<Record<string, unknown>>> {
  // 日志在连接结束后写入
  for (let i = 0; i < 50; i++) {
    const text = await readFile(join(root, 'log', `attempt-${name}.jsonl`), 'utf8').catch(() => '')
    if (text.trim()) return text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    await new Promise(done => setTimeout(done, 50))
  }
  return []
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'egress-proxy-'))
  await mkdir(join(root, 'tokens'))
  await mkdir(join(root, 'log'))
  echo = createServer(socket => socket.on('data', chunk => socket.write(chunk)))
  await new Promise<void>(done => echo.listen(0, '127.0.0.1', done))
  echoPort = (echo.address() as { port: number }).port
  const other = createServer(socket => socket.end())
  await new Promise<void>(done => other.listen(0, '127.0.0.1', done))
  otherPort = (other.address() as { port: number }).port
  other.close()
  await setAllowlist([{ host: 'localhost', ports: [echoPort] }])
  proxy = spawn('python3', ['-I', '-B', PROXY, '--dir', root, '--listen', '127.0.0.1:0', '--test-allow-loopback'], { stdio: ['ignore', 'pipe', 'inherit'] })
  proxyPort = await new Promise<number>((done, fail) => {
    proxy.stdout!.once('data', chunk => done((JSON.parse(chunk.toString()) as { listening: number }).listening))
    proxy.once('exit', code => fail(new Error(`proxy exited ${code}`)))
  })
})

after(async () => {
  proxy.kill()
  echo.close()
  await rm(root, { recursive: true, force: true })
})

test('没有令牌返回 407', async () => {
  const { status, reason, socket } = await connect(`localhost:${echoPort}`)
  assert.equal(status, 407)
  assert.equal(reason, 'invalid_token')
  socket.destroy()
})

test('白名单中的主机与端口放行，记录字节数', async () => {
  const { secret } = await issueToken('ok')
  const { status, socket } = await connect(`localhost:${echoPort}`, secret)
  assert.equal(status, 200)
  assert.equal(await roundTrip(socket, 'hello'), 'hello')
  socket.end()
  const [line] = await logLines('ok')
  assert.equal(line!.result, 'allowed')
  assert.equal(line!.host, 'localhost')
  assert.equal(line!.bytes_up, 5)
  assert.equal(line!.bytes_down, 5)
})

test('不在白名单、只在当前白名单而不在快照中都拒绝', async () => {
  const { secret } = await issueToken('deny')
  const other = await connect(`localhost:${otherPort}`, secret)
  assert.equal(other.status, 403)
  assert.equal(other.reason, 'not_in_allowlist')
  other.socket.destroy()
  await setAllowlist([{ host: 'localhost', ports: [echoPort, otherPort] }])
  const added = await connect(`localhost:${otherPort}`, secret)
  assert.equal(added.reason, 'not_in_allowlist')
  added.socket.destroy()
  await setAllowlist([{ host: 'localhost', ports: [echoPort] }])
  const lines = await logLines('deny')
  assert.ok(lines.every(line => line.result === 'denied'))
})

test('来源地址不属于令牌的 Attempt 网络时拒绝', async () => {
  const { secret } = await issueToken('net', { subnet: '10.0.0.0/8' })
  const { status, reason, socket } = await connect(`localhost:${echoPort}`, secret)
  assert.equal(status, 403)
  assert.equal(reason, 'wrong_network')
  socket.destroy()
})

test('去掉端口立即断开现有连接，原因为 port_removed', async () => {
  const { secret } = await issueToken('port', { snapshot: [{ host: 'localhost', ports: [echoPort, otherPort] }] })
  await setAllowlist([{ host: 'localhost', ports: [echoPort, otherPort] }])
  const { socket } = await connect(`localhost:${echoPort}`, secret)
  await setAllowlist([{ host: 'localhost', ports: [otherPort] }])
  await closed(socket)
  const [line] = await logLines('port')
  assert.equal(line!.result, 'closed')
  assert.equal(line!.reason, 'port_removed')
  await setAllowlist([{ host: 'localhost', ports: [echoPort] }])
})

test('令牌删除（Attempt 结束）立即断开', async () => {
  const { secret, path } = await issueToken('ended')
  const { socket } = await connect(`localhost:${echoPort}`, secret)
  await unlink(path)
  await closed(socket)
  const [line] = await logLines('ended')
  assert.equal(line!.reason, 'attempt_ended')
})

test('上行超过上限时断开，之后的连接被拒绝', async () => {
  const { secret } = await issueToken('limit', { upload_limit_bytes: 10 })
  const { socket } = await connect(`localhost:${echoPort}`, secret)
  socket.write('x'.repeat(64))
  await closed(socket)
  const next = await connect(`localhost:${echoPort}`, secret)
  assert.equal(next.status, 403)
  assert.equal(next.reason, 'upload_limit')
  next.socket.destroy()
  const lines = await logLines('limit')
  assert.equal(lines[0]!.reason, 'upload_limit')
})

test('解析结果落在禁止地址段时拒绝', async () => {
  await writeJson(join(root, 'config.json'), { blocked_cidrs: ['127.0.0.0/8', '::1/128'] })
  await new Promise(done => setTimeout(done, 20))
  const { secret } = await issueToken('blocked')
  const { status, reason, socket } = await connect(`localhost:${echoPort}`, secret)
  assert.equal(status, 403)
  assert.equal(reason, 'resolved_blocked')
  socket.destroy()
  await unlink(join(root, 'config.json'))
})

test('转发的 HTTP 请求头计入上行上限', async () => {
  await setAllowlist([{ host: 'localhost', ports: [echoPort] }])
  const { secret } = await issueToken('header', { upload_limit_bytes: 10 })
  const socket = new Socket()
  await new Promise<void>(done => socket.connect(proxyPort, '127.0.0.1', done))
  const auth = Buffer.from(`egress:${secret}`).toString('base64')
  socket.write(`GET http://localhost:${echoPort}/a-long-path HTTP/1.1\r\nHost: localhost\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`)
  socket.resume()
  await closed(socket)
  const [line] = await logLines('header')
  assert.equal(line!.reason, 'upload_limit')
})
