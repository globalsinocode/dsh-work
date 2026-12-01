import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import { registerSpeechRoutes, readAudio } from '../../http/workbench/speech-routes.ts'
import { Router } from '../../http/router.ts'
import type { RequestIdentity } from '../../modules/identity/types.ts'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { SpeechTranscriptionLimiter } from '../../modules/speech/speech-transcription-limiter.ts'

const tenantId = 'tenant-dsh-work'
const suffix = randomUUID().slice(0, 8)
const userId = `U-speech-limiter-${suffix}`
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_speech_limiter', maxConnections: 3 })
  database = throwaway.client
  await database`insert into tenants (id, name, status) values (${tenantId}, '测试租户', 'active') on conflict (id) do nothing`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${userId}, ${tenantId}, ${userId}, '限流测试', 'active')`
})

after(async () => {
  await throwaway?.dispose()
})

test('语音限流：限额拒绝与槽冲突都留下计数事实', async () => {
  const factUser = `U-speech-fact-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${factUser}, ${tenantId}, ${factUser}, '拒绝事实测试', 'active')`
  const slotLimiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10 })
  const active = await slotLimiter.acquire({ userId: factUser, ipKey: 'ip-fact' })
  await assert.rejects(slotLimiter.acquire({ userId: factUser, ipKey: 'ip-fact' }), /正在进行/)
  await slotLimiter.complete({ attemptId: active, userId: factUser, seconds: 0 })

  const rateLimiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 2, perIpPerMinute: 10 })
  await assert.rejects(rateLimiter.acquire({ userId: factUser, ipKey: 'ip-fact' }), /请求过于频繁/)
  const facts = await database<{ status: string; errorCode: string | null }[]>`
    select status, error_code as "errorCode" from speech_transcription_attempts
     where tenant_id = ${tenantId} and user_id = ${factUser} order by created_at
  `
  assert.deepEqual([...facts], [
    { status: 'succeeded', errorCode: null },
    { status: 'failed', errorCode: 'SPEECH_SLOT_CONFLICT' },
    { status: 'failed', errorCode: 'SPEECH_USER_RATE_LIMITED' },
  ])
})

test('语音限流：单用户在途槽位释放后可再次受理', async () => {
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 5, perIpPerMinute: 5 })
  const first = await limiter.acquire({ userId, ipKey: 'ip-a', bytes: 10 })
  await assert.rejects(limiter.acquire({ userId, ipKey: 'ip-a', bytes: 10 }), /正在进行/)
  await limiter.complete({ attemptId: first, userId, seconds: 0 })
  const second = await limiter.acquire({ userId, ipKey: 'ip-b', bytes: 10 })
  await limiter.complete({ attemptId: second, userId, seconds: 0, errorCode: 'SPEECH_TRANSCRIPTION_FAILED' })
  assert.ok(first)
})

test('语音限流：每分钟次数与 24 小时真实秒数上限返回 429', async () => {
  const limitedUser = `U-speech-limited-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${limitedUser}, ${tenantId}, ${limitedUser}, '限流测试二', 'active')`
  const perMinute = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 1, perIpPerMinute: 10 })
  const first = await perMinute.acquire({ userId: limitedUser, ipKey: 'ip-c' })
  await perMinute.complete({ attemptId: first, userId: limitedUser, seconds: 0, bytes: 10 })
  await assert.rejects(perMinute.acquire({ userId: limitedUser, ipKey: 'ip-c' }), (error: { status?: number }) => error.status === 429)

  const daily = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10, perUserDailySeconds: 2 })
  const second = await daily.acquire({ userId: limitedUser, ipKey: 'ip-d' })
  await daily.complete({ attemptId: second, userId: limitedUser, seconds: 2, bytes: 321 })
  const [recorded] = await database<{ seconds: number; bytes: number }[]>`
    select seconds, bytes from speech_transcription_attempts where tenant_id = ${tenantId} and id = ${second}
  `
  assert.deepEqual(recorded, { seconds: 2, bytes: 321 })
  await assert.rejects(daily.acquire({ userId: limitedUser, ipKey: 'ip-d' }), /今日语音转写时长已用完/)
})

test('语音限流：reserve 必须以活动槽 CAS 校验 attempt 与 user', async () => {
  const casUser = `U-speech-cas-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${casUser}, ${tenantId}, ${casUser}, 'CAS 测试', 'active')`
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10 })
  const attemptId = await limiter.acquire({ userId: casUser, ipKey: 'ip-cas' })
  await database`update speech_transcription_slots set attempt_id = null where tenant_id = ${tenantId} and user_id = ${casUser}`
  await assert.rejects(limiter.reserve({ attemptId, userId: casUser, seconds: 1, bytes: 10 }), /不再活动|已失效/)
  const [attempt] = await database<{ seconds: number | null; bytes: number; status: string }[]>`
    select seconds, bytes, status from speech_transcription_attempts where id = ${attemptId}
  `
  assert.deepEqual(attempt, { seconds: null, bytes: 0, status: 'pending' })
  await limiter.complete({ attemptId, userId: casUser, errorCode: 'STALE_ATTEMPT' })
})

test('语音限流：按真实时长预占时拒绝会越过 24 小时硬上限的请求并释放槽位', async () => {
  const quotaUser = `U-speech-quota-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${quotaUser}, ${tenantId}, ${quotaUser}, '硬上限测试', 'active')`
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10, perUserDailySeconds: 5 })
  const first = await limiter.acquire({ userId: quotaUser, ipKey: 'ip-quota' })
  await limiter.reserve({ attemptId: first, userId: quotaUser, seconds: 4, bytes: 100 })
  await limiter.complete({ attemptId: first, userId: quotaUser })

  const second = await limiter.acquire({ userId: quotaUser, ipKey: 'ip-quota' })
  await assert.rejects(limiter.reserve({ attemptId: second, userId: quotaUser, seconds: 2, bytes: 200 }), /今日语音转写时长已用完/)
  const [failed] = await database<{ status: string; seconds: number; bytes: number; errorCode: string }[]>`
    select status, seconds, bytes, error_code as "errorCode" from speech_transcription_attempts where id = ${second}
  `
  assert.deepEqual(failed, { status: 'failed', seconds: 0, bytes: 200, errorCode: 'SPEECH_DAILY_LIMIT_EXCEEDED' })
  const third = await limiter.acquire({ userId: quotaUser, ipKey: 'ip-other' })
  await limiter.complete({ attemptId: third, userId: quotaUser, seconds: 0 })
})

test('语音上传路由：读取请求体前取得槽位，超限与断连都会释放', async () => {
  const events: string[] = []
  const speech = {
    acquire: async () => { events.push('acquire'); return 'attempt-route' },
    release: async (input: { errorCode: string }) => { events.push(`release:${input.errorCode}`) },
    assertAvailable: async () => { events.push('available') },
    renew: async () => { events.push('renew') },
    transcribe: async () => { events.push('transcribe'); return { text: 'ok' } },
    status: async () => ({ enabled: true }),
  }
  const router = new Router({
    authenticateApi: async () => ({
      audience: 'workbench' as const, applicationId: 'app', sessionHash: 'hash', userId: 'U00001', subject: 'U00001',
      profile: { id: 'U00001', displayName: '测试员工' } as never, roleIds: [], permissions: [], dataScopes: [], authorizationVersion: 1,
      identityProvider: 'local-password' as const,
    }) as RequestIdentity,
  })
  registerSpeechRoutes(router, speech as never, { authorizeWorkbench: async () => undefined } as never)
  const server: Server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const tooLarge = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/workbench/v1/speech-transcriptions', headers: {
        'content-type': 'audio/webm', 'content-length': String(10 * 1024 * 1024 + 1),
      } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode ?? 0)) })
      req.on('error', reject)
      req.end()
    })
    assert.equal(tooLarge, 422)
    assert.deepEqual(events, ['available', 'acquire', 'release:SPEECH_UPLOAD_FAILED'])

    events.length = 0
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('等待断连释放超时')), 2_000)
      const socket = connect(port, '127.0.0.1', () => {
        socket.write([
          'POST /api/workbench/v1/speech-transcriptions HTTP/1.1',
          'Host: 127.0.0.1',
          'Content-Type: audio/webm',
          'Content-Length: 100',
          '', '',
        ].join('\r\n'))
        socket.write(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
        const waitForAcquire = () => {
          if (events.includes('acquire')) socket.destroy()
          else setImmediate(waitForAcquire)
        }
        waitForAcquire()
      })
      const waitForRelease = () => {
        if (events.some(event => event.startsWith('release:'))) {
          clearTimeout(timeout)
          resolve()
        } else setImmediate(waitForRelease)
      }
      waitForRelease()
    })
    assert.equal(events[0], 'available')
    assert.equal(events[1], 'acquire')
    assert.equal(events.at(-1), 'release:SPEECH_UPLOAD_FAILED')

    const aborted = new (await import('node:stream')).PassThrough() as unknown as import('node:http').IncomingMessage
    const reading = readAudio(aborted)
    aborted.emit('aborted')
    await assert.rejects(reading, /上传已中断/)

    const stalled = new (await import('node:stream')).PassThrough() as unknown as import('node:http').IncomingMessage
    await assert.rejects(readAudio(stalled, async () => undefined, 5, 20), /上传超时/)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('语音上传路由：配置不可用时不取得尝试也不消耗配额', async () => {
  let acquired = 0
  const speech = {
    assertAvailable: async () => { throw Object.assign(new Error('不可用'), { status: 503, code: 'dependency_unavailable' }) },
    acquire: async () => { acquired += 1; return 'unexpected' },
    renew: async () => undefined,
    release: async () => undefined,
    transcribe: async () => ({ text: 'unexpected' }),
    status: async () => ({ enabled: false }),
  }
  const router = new Router({ authenticateApi: async () => ({
    audience: 'workbench' as const, applicationId: 'app', sessionHash: 'hash', userId: 'U00001', subject: 'U00001',
    profile: { id: 'U00001', displayName: '测试员工' } as never, roleIds: [], permissions: [], dataScopes: [], authorizationVersion: 1,
    identityProvider: 'local-password' as const,
  }) as RequestIdentity })
  registerSpeechRoutes(router, speech as never, { authorizeWorkbench: async () => undefined } as never)
  const server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workbench/v1/speech-transcriptions`, {
      method: 'POST', headers: { 'content-type': 'audio/webm;codecs=opus' }, body: new Uint8Array([1]),
    })
    assert.equal(response.status, 503)
    assert.equal(acquired, 0)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('语音限流：同一 IP 的并发用户不会突破分钟上限', async () => {
  const users = Array.from({ length: 2 }, () => `U-speech-ip-${randomUUID().slice(0, 8)}`)
  for (const concurrentUser of users) {
    await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${concurrentUser}, ${tenantId}, ${concurrentUser}, 'IP 并发测试', 'active')`
  }
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 1 })
  const results = await Promise.allSettled(users.map(concurrentUser => limiter.acquire({ userId: concurrentUser, ipKey: 'same-ip' })))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const accepted = results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<string>
  const acceptedUser = users[results.indexOf(accepted)]!
  await limiter.complete({ attemptId: accepted.value, userId: acceptedUser, seconds: 0 })
})

test('语音限流：过期租约不能被 renew 复活', async () => {
  const expiredUser = `U-speech-expired-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${expiredUser}, ${tenantId}, ${expiredUser}, '过期续租测试', 'active')`
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10 })
  const attemptId = await limiter.acquire({ userId: expiredUser, ipKey: 'ip-expired' })
  await database`update speech_transcription_slots set lease_expires_at = now() - interval '1 second' where tenant_id = ${tenantId} and user_id = ${expiredUser}`
  await assert.rejects(limiter.renew({ attemptId, userId: expiredUser }), /已失效/)
})

test('语音限流：续租仅延长当前 attempt 且不超过上传总时限', async () => {
  const leaseUser = `U-speech-lease-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${leaseUser}, ${tenantId}, ${leaseUser}, '续租测试', 'active')`
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10, leaseSeconds: 1, maxUploadSeconds: 2 })
  const attemptId = await limiter.acquire({ userId: leaseUser, ipKey: 'ip-lease' })
  await limiter.renew({ attemptId, userId: leaseUser })
  await database`update speech_transcription_attempts set created_at = now() - interval '3 seconds' where id = ${attemptId}`
  await assert.rejects(limiter.renew({ attemptId, userId: leaseUser }), /上传超时|已失效/)
  const replacement = await limiter.acquire({ userId: leaseUser, ipKey: 'ip-replacement' })
  await limiter.complete({ attemptId: replacement, userId: leaseUser, seconds: 0 })
})

test('语音限流：迟到的完成不会释放后来取得的槽位', async () => {
  const staleUser = `U-speech-stale-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${staleUser}, ${tenantId}, ${staleUser}, '迟到释放测试', 'active')`
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10 })
  const stale = await limiter.acquire({ userId: staleUser, ipKey: 'ip-stale' })
  await database`update speech_transcription_slots set lease_expires_at = now() - interval '1 second' where tenant_id = ${tenantId} and user_id = ${staleUser}`
  const current = await limiter.acquire({ userId: staleUser, ipKey: 'ip-current' })

  await limiter.complete({ attemptId: stale, userId: staleUser, seconds: 0, errorCode: 'CLIENT_DISCONNECTED' })

  await assert.rejects(limiter.acquire({ userId: staleUser, ipKey: 'ip-third' }), /正在进行/)
  await limiter.complete({ attemptId: current, userId: staleUser, seconds: 0 })
})

test('语音限流：独立清理按 24 小时窗口并限制每批 5000 条', async () => {
  const cleanupUser = `U-speech-purge-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${cleanupUser}, ${tenantId}, ${cleanupUser}, '独立清理测试', 'active')`
  for (const [suffix, age] of [['expired', '49 hours'], ['kept', '47 hours']] as const) {
    await database`
      insert into speech_transcription_attempts (id, tenant_id, user_id, ip_key, bytes, seconds, status, created_at)
      values (${`purge-${cleanupUser}-${suffix}`}, ${tenantId}, ${cleanupUser}, 'old-ip', 1, 1, 'failed', now() - ${age}::interval)
    `
  }
  const limiter = new SpeechTranscriptionLimiter(database)
  assert.deepEqual(await limiter.purgeExpired(), { attempts: 1, slots: 0 })
  const source = (await import('../../modules/speech/speech-transcription-limiter.ts')).SpeechTranscriptionLimiter.prototype.purgeExpired.toString()
  assert.match(source, /limit.*cleanupBatchSize/s)
  assert.equal((limiter as unknown as { cleanupBatchSize: number }).cleanupBatchSize, 5000)
  const [remaining] = await database<{ count: number }[]>`
    select count(*)::int as count from speech_transcription_attempts where user_id = ${cleanupUser}
  `
  assert.equal(remaining?.count, 1)
})

test('语音限流：取得槽位不内联清理，独立维护才有界清理过期账本', async () => {
  const cleanupUser = `U-speech-cleanup-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${cleanupUser}, ${tenantId}, ${cleanupUser}, '清理测试', 'active')`
  for (let index = 0; index < 3; index += 1) {
    await database`
      insert into speech_transcription_attempts (id, tenant_id, user_id, ip_key, bytes, seconds, status, created_at)
      values (${`old-speech-${cleanupUser}-${index}`}, ${tenantId}, ${cleanupUser}, 'old-ip', 1, 1, 'failed', now() - interval '8 days')
    `
  }
  await database`
    insert into speech_transcription_slots (tenant_id, user_id, attempt_id, lease_expires_at)
    values (${tenantId}, ${cleanupUser}, ${`old-speech-${cleanupUser}-0`}, now() - interval '8 days')
  `
  const limiter = new SpeechTranscriptionLimiter(database, {
    perUserPerMinute: 10, perIpPerMinute: 10, cleanupBatchSize: 2, attemptRetentionDays: 7,
  })

  const current = await limiter.acquire({ userId: cleanupUser, ipKey: 'ip-cleanup' })

  const [old] = await database<{ count: number }[]>`
    select count(*)::int as count from speech_transcription_attempts
     where tenant_id = ${tenantId} and user_id = ${cleanupUser} and created_at < now() - interval '7 days'
  `
  assert.equal(old?.count, 3)
  await limiter.purgeExpired()
  const [afterPurge] = await database<{ count: number }[]>`
    select count(*)::int as count from speech_transcription_attempts
     where tenant_id = ${tenantId} and user_id = ${cleanupUser} and created_at < now() - interval '7 days'
  `
  assert.equal(afterPurge?.count, 1)
  await limiter.complete({ attemptId: current, userId: cleanupUser, seconds: 0 })
})
