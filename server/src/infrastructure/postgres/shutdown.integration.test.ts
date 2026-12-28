/** 真实后端进程的停机：数据库正常时立即退出；数据库不再回应时也要在 launchd 强制结束之前自行退出。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { SHUTDOWN_DATABASE_DEADLINE_MS, SHUTDOWN_HARD_DEADLINE_MS } from '../../shutdown.ts'
import { proxiedDatabaseUrl } from './test-connection-proxy.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

describe('后端停机', { concurrency: true }, () => {
  let throwaway: ThrowawayDatabase
  before(async () => { throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_shutdown_test' }) })
  after(async () => { await throwaway.dispose() })

  /** 启动后端，执行 `beforeStop`，再发 SIGTERM；返回退出码、耗时与日志。 */
  async function stopServer(beforeStop: (base: string, stallDatabase: () => void) => Promise<void>) {
    const { proxy, url } = await proxiedDatabaseUrl(throwaway.url)
    const root = await mkdtemp(join(tmpdir(), 'dsh-shutdown-'))
    const base = `http://localhost:${await freePort()}`
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AI_HUB_') && key !== 'DSH_WORK_AUTH_MODE'))
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/main.ts'], {
      cwd: resolve(import.meta.dirname, '../../..'),
      env: {
        ...inherited, NODE_ENV: 'development', DSH_WORK_SESSION_SECRET: 'shutdown-test-session-secret-32-chars', DSH_WORK_COOKIE_SECURE: 'false',
        DSH_WORK_WORKBENCH_ORIGINS: base, DSH_WORK_ADMIN_ORIGINS: base, DSH_WORK_DATABASE_URL: url, DSH_WORK_DATA_ROOT: root,
        DSH_RUNTIME_HOME: join(root, 'missing-dsh'), DSH_WORK_SERVER_PORT: new URL(base).port, DSH_WORK_SERVER_HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += String(chunk) })
    const exited = once(child, 'exit') as Promise<[number | null, string | null]>
    try {
      for (let waited = 0; !(await fetch(`${base}/health/ready`).then(response => response.ok, () => false)); waited += 50) {
        assert.ok(child.exitCode === null && waited < 20_000, `后端没有就绪：${log}`)
        await sleep(50)
      }
      await beforeStop(base, () => proxy.stallAll())
      const started = performance.now()
      child.kill('SIGTERM')
      const [code] = await Promise.race([exited, sleep(SHUTDOWN_HARD_DEADLINE_MS + 3_000, ['没有退出'] as const, { ref: false })])
      return { code, elapsed: performance.now() - started, log }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await exited
      }
      await proxy.close()
      await rm(root, { recursive: true, force: true })
    }
  }

  test('数据库正常：很快退出', async () => {
    const { code, elapsed, log } = await stopServer(async () => undefined)
    assert.equal(code, 0, log)
    assert.ok(elapsed < 5_000, `停机用了 ${Math.round(elapsed)} ms`)
    assert.doesNotMatch(log, /shutdown (not finished|step failed)|process\.failed/)
  })

  test('数据库不再回应，且有请求在等它：强制断开后收尾完成，以 0 退出', async () => {
    const { code, elapsed, log } = await stopServer(async (base, stallDatabase) => {
      stallDatabase()
      let answered = 0
      const login = () => fetch(`${base}/auth/workbench/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ username: 'nobody@example.invalid', password: 'Shutdown-test-1' }),
      })
      for (let index = 0; index < 8; index += 1) {
        for (const request of [login(), fetch(`${base}/health/ready`)]) void request.then(() => { answered += 1 }, () => undefined)
      }
      await sleep(200)
      assert.equal(answered, 0, '请求应当都在等数据库')
    })
    assert.equal(code, 0, log)
    assert.match(log, /forcing the database connections to end/)
    assert.match(log, /CONNECTION_DESTROYED/, '登录请求应当因强制断开而失败')
    assert.ok(elapsed < SHUTDOWN_DATABASE_DEADLINE_MS + 3_000, `停机用了 ${Math.round(elapsed)} ms`)
    assert.doesNotMatch(log, /process\.failed|; exiting/)
  })
})
