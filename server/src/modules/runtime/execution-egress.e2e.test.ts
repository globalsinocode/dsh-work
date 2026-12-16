import assert from 'node:assert/strict'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import type { EgressTarget } from '../../domain/execution-egress.ts'
import { resolveExecutionContainerUser } from './attempt-execution-containers.ts'
import { DockerExecutionBackend } from './docker-execution-backend.ts'
import { ExecutionEgress, type EgressStore } from './execution-egress-network.ts'

/**
 * 出站白名单 P1（Docker）：真实 Docker 上的内部网络、代理容器与执行容器。
 * 目标服务是宿主机局域网地址上的 HTTP 服务（Docker 网络地址段被代理拒绝，不能用容器作目标）。
 * 按需运行：设置 DSH_WORK_EXECUTION_E2E_IMAGE 为执行镜像（sha256 锁定）。
 */

const image = process.env.DSH_WORK_EXECUTION_E2E_IMAGE?.trim()
const lanAddress = Object.values(networkInterfaces()).flat()
  .find(address => address && address.family === 'IPv4' && !address.internal)?.address
const skip = !image ? 'DSH_WORK_EXECUTION_E2E_IMAGE is not set' : !lanAddress ? 'no LAN IPv4 address' : false

let root: string
let target: Server
let other: Server
let targetPort: number
let otherPort: number
let egress: ExecutionEgress
const backend = new DockerExecutionBackend()
const sessions: string[] = []
const imported = new Map<string, Array<{ result: string; reason: string | null; port: number | null }>>()
const containers: string[] = []

const store: EgressStore = {
  currentTargets: async () => [],
  recordSession: async input => { sessions.push(input.attemptId) },
  importConnections: async (attemptId, records) => {
    imported.set(attemptId, [...(imported.get(attemptId) ?? []), ...records.map(r => ({ result: r.result, reason: r.reason, port: r.port }))])
    return records.length
  },
}

function listen(server: Server): Promise<number> {
  return new Promise(done => server.listen(0, '0.0.0.0', () => done((server.address() as { port: number }).port)))
}

async function startAttempt(attemptId: string) {
  assert.ok(egress.grant({ attemptId, runId: `run-${attemptId}`, purpose: undefined }))
  const attachment = await egress.attach(attemptId)
  assert.ok(attachment, 'attach')
  const name = `dsh-exec-${Buffer.from(attemptId.padEnd(8, '0').slice(0, 8)).toString('hex')}`
  containers.push(name)
  await backend.startExecutionContainer({ name, image: image!, user: resolveExecutionContainerUser(), workspace: root, egress: attachment })
  return { name, attachment }
}

async function fetchIn(container: string, url: string, options: { proxy?: string; timeoutMs?: number } = {}) {
  const script = [
    'import os, sys, urllib.request, urllib.error',
    'proxy = sys.argv[2]',
    'opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy})) if proxy else urllib.request.build_opener()',
    'try:',
    '    body = opener.open(sys.argv[1], timeout=20).read()',
    '    print("ok", len(body))',
    'except urllib.error.HTTPError as e:',
    '    print("http", e.code, e.headers.get("X-Egress-Reason"))',
    'except Exception as e:',
    '    print("error", type(e).__name__)',
  ].join('\n')
  const result = await backend.exec(container, {
    argv: ['python3', '-I', '-c', script, url, options.proxy ?? ''], cwd: root, maxOutputBytes: 4096, timeoutMs: options.timeoutMs ?? 30_000,
  }, new AbortController().signal)
  return result.stdout.trim()
}

before(async () => {
  if (skip) return
  root = await realpath(await mkdtemp(join(tmpdir(), 'egress-e2e-')))
  target = createServer((request, response) => {
    if (request.url === '/slow') {
      response.writeHead(200)
      const timer = setInterval(() => response.write('x'), 200)
      setTimeout(() => { clearInterval(timer); response.end() }, 15_000)
      response.on('close', () => clearInterval(timer))
      return
    }
    response.end('hello')
  })
  other = createServer((_request, response) => response.end('other'))
  targetPort = await listen(target)
  otherPort = await listen(other)
  egress = new ExecutionEgress({
    image: image!, user: resolveExecutionContainerUser(), directory: join(root, 'egress'),
    scriptDirectory: resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../config/egress-proxy'),
    store, uploadLimitBytes: () => 1024 * 1024, hostPorts: [targetPort],
  })
  const availability = await egress.start()
  assert.deepEqual(availability, { available: true, reason: null })
  await egress.setTargets([{ host: lanAddress!, ports: [targetPort] }] satisfies EgressTarget[])
})

after(async () => {
  if (skip) return
  for (const name of containers) await backend.remove(name).catch(() => undefined)
  for (const attemptId of ['a', 'b', 'c']) await egress.detach(attemptId)
  egress.close()
  const { runCommand } = await import('./docker-execution-backend.ts')
  await runCommand('docker', ['rm', '-f', 'dsh-egress-proxy'], 15_000)
  target.close()
  other.close()
  await rm(root, { recursive: true, force: true })
})

test('白名单目标经代理可达，其他端口被拒绝，不经代理连不出去', { skip }, async () => {
  const { name } = await startAttempt('a')
  assert.equal(await fetchIn(name, `http://${lanAddress}:${targetPort}/`), 'ok 5')
  assert.equal(await fetchIn(name, `http://${lanAddress}:${otherPort}/`), 'http 403 not_in_allowlist')
  // 直接连接（清空代理变量）不可达
  const direct = await backend.exec(name, {
    argv: ['python3', '-I', '-c', `import socket; s=socket.socket(); s.settimeout(3)\ntry:\n s.connect(("${lanAddress}", ${targetPort})); print("leak")\nexcept OSError: print("blocked")`],
    cwd: root, maxOutputBytes: 1024, timeoutMs: 20_000,
  }, new AbortController().signal)
  assert.equal(direct.stdout.trim(), 'blocked')
  assert.deepEqual(sessions, ['a'])
})

test('别的 Attempt 的令牌在本 Attempt 网络中不可用', { skip }, async () => {
  const b = await startAttempt('b')
  const c = await startAttempt('c')
  // 用 b 的令牌、经 c 网络里的代理地址（同一代理容器在 c 网络中的 IP）
  const proxyInC = new URL(c.attachment.proxyUrl)
  const stolen = new URL(b.attachment.proxyUrl)
  stolen.host = proxyInC.host
  assert.equal(await fetchIn(c.name, `http://${lanAddress}:${targetPort}/`, { proxy: stolen.toString() }), 'http 403 wrong_network')
  assert.equal(await fetchIn(b.name, `http://${lanAddress}:${targetPort}/`), 'ok 5')
})

test('去掉端口后几秒内断开进行中的连接；Attempt 结束后导入日志', { skip }, async () => {
  const name = containers[0]!
  const started = Date.now()
  const pending = fetchIn(name, `http://${lanAddress}:${targetPort}/slow`, { timeoutMs: 40_000 })
  await new Promise(done => setTimeout(done, 1500))
  await egress.setTargets([{ host: lanAddress!, ports: [otherPort] }])
  const outcome = await pending
  assert.notEqual(outcome, `ok ${15_000 / 200}`, outcome)
  assert.ok(Date.now() - started < 8000, `cut after ${Date.now() - started} ms`)
  await backend.remove(name)
  await egress.detach('a')
  const records = imported.get('a') ?? []
  assert.ok(records.some(record => record.result === 'allowed'))
  assert.ok(records.some(record => record.result === 'denied' && record.reason === 'not_in_allowlist'))
  assert.ok(records.some(record => record.result === 'closed' && record.reason === 'port_removed'))
  assert.ok(!(await readdir(join(root, 'egress', 'log'))).includes('a.jsonl'))
})
