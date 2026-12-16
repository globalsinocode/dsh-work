import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AttemptExecutionContainers } from './attempt-execution-containers.ts'
import { buildExecutionContainerArguments, egressEnvironment } from './docker-execution-backend.ts'
import type { ContainerCommand, ContainerCommandResult, ExecutionBackend, ExecutionContainerSpec } from './execution-backend.ts'
import { parseEgressLog, type EgressAttachment } from './execution-egress-network.ts'

const image = `exec@sha256:${'c'.repeat(64)}`
const secret = 'a'.repeat(64)
const proxyUrl = `http://egress:${secret}@172.30.0.2:3128`

test('有出站授权的执行容器接入自己的内部网络、带代理变量，上游 DNS 不可达', () => {
  const spec = { name: `dsh-exec-${'1'.repeat(16)}`, image, user: '501:20', workspace: '/ws' }
  const plain = buildExecutionContainerArguments(spec, { memorySwap: false, apparmor: false })
  assert.equal(plain[plain.indexOf('--network') + 1], 'none')
  assert.ok(!plain.some(arg => arg.startsWith('HTTPS_PROXY')))

  const args = buildExecutionContainerArguments({ ...spec, egress: { network: `dsh-egress-${'2'.repeat(16)}`, proxyUrl } }, { memorySwap: false, apparmor: false })
  assert.equal(args[args.indexOf('--network') + 1], `dsh-egress-${'2'.repeat(16)}`)
  assert.equal(args[args.indexOf('--dns') + 1], '127.0.0.1')
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) assert.ok(args.includes(`${name}=${proxyUrl}`), name)
  assert.ok(args.includes('NO_PROXY=') && args.includes('no_proxy='))
  assert.throws(() => buildExecutionContainerArguments({ ...spec, egress: { network: 'bridge', proxyUrl } }, { memorySwap: false, apparmor: false }), /出站网络名称无效/)
  assert.throws(() => egressEnvironment('http://evil.example:3128'), /出站代理地址无效/)
})

test('代理日志：按 id 读取，跳过不合规的行，字段截断', () => {
  const id = 'f'.repeat(32)
  const text = [
    JSON.stringify({ id, started_at: 1_700_000_000, ended_at: 1_700_000_001.5, host: 'ferry.corp.example', port: 443, ip: '10.0.0.8', bytes_up: 12, bytes_down: 34, result: 'allowed', reason: null }),
    JSON.stringify({ id: 'not-hex', started_at: 1, ended_at: 2, result: 'allowed' }),
    JSON.stringify({ id: 'e'.repeat(32), started_at: 1, ended_at: 2, result: 'weird' }),
    '{broken',
    JSON.stringify({ id: 'd'.repeat(32), started_at: 1, ended_at: 2, host: 'x'.repeat(400), port: 'x', bytes_up: -1, result: 'denied', reason: 'not_in_allowlist' }),
    '',
  ].join('\n')
  const records = parseEgressLog(text)
  assert.equal(records.length, 2)
  assert.deepEqual(records[0], {
    recordId: id, host: 'ferry.corp.example', port: 443, ip: '10.0.0.8', bytesUp: 12, bytesDown: 34,
    result: 'allowed', reason: null, startedAt: new Date(1_700_000_000_000), endedAt: new Date(1_700_000_001_500),
  })
  assert.equal(records[1]!.host!.length, 253)
  assert.equal(records[1]!.port, null)
  assert.equal(records[1]!.bytesUp, 0)
})

class FakeBackend implements ExecutionBackend {
  readonly started: ExecutionContainerSpec[] = []
  readonly removed: string[] = []
  quiesceResults: boolean[] = []
  async inspectImage() {}
  async inspectExecutionImage() { return [] }
  async inspectPythonPackages() { return [] }
  async detectFeatures() {}
  async removeOrphans() {}
  startPythonSandbox(): never { throw new Error('not used') }
  async startExecutionContainer(spec: ExecutionContainerSpec) { this.started.push(spec); return { keeperPid: 7 } }
  async quiesce() { return this.quiesceResults.shift() ?? true }
  async exec(): Promise<ContainerCommandResult> {
    return { exitCode: 0, stdout: '', stderr: '', truncated: false, timedOut: false }
  }
  async stop() {}
  async remove(name: string) { this.removed.push(name) }
}

function fakeEgress(attachment: EgressAttachment | null) {
  const calls: string[] = []
  return {
    calls,
    port: {
      hasGrant: (attemptId: string) => attemptId.startsWith('granted'),
      attach: async (attemptId: string) => { calls.push(`attach:${attemptId}`); return attachment },
      detach: async (attemptId: string) => { calls.push(`detach:${attemptId}`) },
    },
  }
}

const noUsage = {
  measure: async () => ({ bytes: 0, entries: 0, truncated: false }),
  freeSpace: async () => ({ freeBytes: 1e12, totalBytes: 2e12, low: false }),
}

function bash(): ContainerCommand {
  return { argv: ['bash', '-c', 'curl -sS https://ferry.corp.example'], cwd: '/ws', maxOutputBytes: 1024, timeoutMs: 1000, mayLeaveProcesses: true }
}

test('出站网络在第一条命令前接入一次，重建的容器接回同一网络，结束时先删容器再断开', async () => {
  const backend = new FakeBackend()
  const attachment = { network: `dsh-egress-${'3'.repeat(16)}`, proxyUrl }
  const egress = fakeEgress(attachment)
  const containers = new AttemptExecutionContainers(backend, { image, user: '501:20', egress: egress.port, usage: noUsage })
  const signal = new AbortController().signal
  await containers.exec('granted-1', '/ws', bash(), signal)
  backend.quiesceResults = [false]
  await containers.exec('granted-1', '/ws', bash(), signal)
  await containers.exec('granted-1', '/ws', bash(), signal)
  assert.equal(backend.started.length, 2, '不能确认静止的容器被删除后重建')
  assert.ok(backend.started.every(spec => spec.egress?.network === attachment.network))
  assert.deepEqual(egress.calls, ['attach:granted-1'])
  await containers.release('granted-1')
  assert.deepEqual(egress.calls, ['attach:granted-1', 'detach:granted-1'])
  assert.equal(backend.removed.length, 2)
})

test('没有授权或接入失败时按 --network none 执行', async () => {
  const backend = new FakeBackend()
  const egress = fakeEgress(null)
  const containers = new AttemptExecutionContainers(backend, { image, user: '501:20', egress: egress.port, usage: noUsage })
  const signal = new AbortController().signal
  await containers.exec('plain-1', '/ws/a', bash(), signal)
  await containers.exec('granted-2', '/ws/b', bash(), signal)
  assert.ok(backend.started.every(spec => spec.egress === undefined))
  assert.deepEqual(egress.calls, ['attach:granted-2'])
  // 只对话、没有执行命令的 Attempt 结束时也要删除授权（令牌）
  await containers.release('granted-never-ran')
  assert.ok(egress.calls.includes('detach:granted-never-ran'))
})
