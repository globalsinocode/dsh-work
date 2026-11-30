import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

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

test('语音限流：单用户在途槽位释放后可再次受理', async () => {
  const limiter = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 5, perIpPerMinute: 5 })
  const first = await limiter.acquire({ userId, ipKey: 'ip-a', bytes: 10 })
  await assert.rejects(limiter.acquire({ userId, ipKey: 'ip-a', bytes: 10 }), /正在进行/)
  await limiter.complete({ attemptId: first, userId, seconds: 0 })
  const second = await limiter.acquire({ userId, ipKey: 'ip-b', bytes: 10 })
  await limiter.complete({ attemptId: second, userId, seconds: 0, errorCode: 'SPEECH_TRANSCRIPTION_FAILED' })
  assert.ok(first)
})

test('语音限流：每分钟次数与 24 小时秒数上限返回 429', async () => {
  const limitedUser = `U-speech-limited-${randomUUID().slice(0, 8)}`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${limitedUser}, ${tenantId}, ${limitedUser}, '限流测试二', 'active')`
  const perMinute = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 1, perIpPerMinute: 10 })
  const first = await perMinute.acquire({ userId: limitedUser, ipKey: 'ip-c', bytes: 10 })
  await perMinute.complete({ attemptId: first, userId: limitedUser, seconds: 0 })
  await assert.rejects(perMinute.acquire({ userId: limitedUser, ipKey: 'ip-c', bytes: 10 }), (error: { status?: number }) => error.status === 429)

  const daily = new SpeechTranscriptionLimiter(database, { perUserPerMinute: 10, perIpPerMinute: 10, perUserDailySeconds: 60 })
  const second = await daily.acquire({ userId: limitedUser, ipKey: 'ip-d', bytes: 10 })
  await daily.complete({ attemptId: second, userId: limitedUser, seconds: 60 })
  await assert.rejects(daily.acquire({ userId: limitedUser, ipKey: 'ip-d', bytes: 10 }), /今日语音转写时长已用完/)
})
