import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { OpenAiSpeechTranscription } from '../../modules/speech/openai-speech-transcription.ts'
import { PostgresSpeechTranscriptionSettings } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { SpeechTranscriptionLimiter } from '../../modules/speech/speech-transcription-limiter.ts'

const actor = 'U00008'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let speech: PostgresSpeechTranscriptionSettings

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_speech_settings', maxConnections: 3 })
  database = throwaway.client
  speech = new PostgresSpeechTranscriptionSettings(database, new PostgresEncryptedCredentialStore(database, {
    masterKeyBase64: randomBytes(32).toString('base64'),
  }), new SpeechTranscriptionLimiter(database, { perUserPerMinute: 100, perIpPerMinute: 100 }), options => {
    const client = new (class extends OpenAiSpeechTranscription {
      override async checkConnectivity() {
        const response = await fetch(options.baseUrl)
        if (!response.ok) throw new Error('connectivity failed')
      }
    })({ ...options, fetch: (url, init) => globalThis.fetch(url, init) })
    return client
  }, ['asr.example.com'])
})

after(async () => {
  await throwaway?.dispose()
})

test('语音转写配置：加密保存 Key、只返回末四位，启用后员工状态可用', async () => {
  const saved = await speech.save(actor, {
    displayName: '企业语音转写', baseUrl: 'https://asr.example.com/v1', model: 'whisper-1',
    apiKey: 'sk-asr-12345678', enabled: true, dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: true, approvalRef: 'DPA-1',
  })
  assert.equal(saved.configured, true)
  assert.equal(saved.enabled, true)
  assert.equal(saved.credentialHint, '5678')
  assert.equal(saved.credentialReadable, true)
  assert.equal(saved.approvedHost, 'asr.example.com')
  assert.equal((await speech.status()).enabled, false, 'must remain gated until a real connectivity check passes')
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(null, { status: 204 })
    assert.equal((await speech.check(actor)).lastCheckOk, true)
    assert.equal((await speech.status()).enabled, true)
  } finally { globalThis.fetch = originalFetch }
  const [secret] = await database<{ count: number }[]>`select count(*)::int as count from credential_secrets where tenant_id = 'tenant-dsh-work'`
  assert.equal(secret?.count, 1)

  const disabled = await speech.save(actor, { baseUrl: 'https://asr.example.com/v1', model: 'whisper-1', enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal((await speech.status()).enabled, false)
  assert.equal(disabled.credentialHint, '5678')
})

test('语音转写配置：部署白名单不能由管理员扩大', async () => {
  const guarded = new PostgresSpeechTranscriptionSettings(database, undefined, undefined, undefined, ['approved.example.com'])
  await assert.rejects(guarded.save(actor, {
    baseUrl: 'https://attacker.example.com/v1', approvedHost: 'attacker.example.com', model: 'm', enabled: false,
  }), /部署白名单/)
})

test('语音转写配置：批准主机必须生效且启用需要策略字段', async () => {
  await assert.rejects(speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', approvedHost: 'other.example.com', model: 'm', apiKey: 'key-123456', enabled: true,
    dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: true, approvalRef: 'DPA-2',
  }), /批准主机|不一致/)
  await database`delete from speech_transcription_settings where tenant_id = 'tenant-dsh-work'`
  await assert.rejects(speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', model: 'm', apiKey: 'key-123456', enabled: true,
  }), /数据地域|留存策略|训练用途|子处理方|zero-retention|批准引用/)
  await assert.rejects(speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', model: 'm', apiKey: 'key-123456', enabled: true,
    dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: false, approvalRef: 'DPA-5',
  }), /zero-retention/)
  const saved = await speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', model: 'm', apiKey: 'key-123456', enabled: true,
    dataRegion: 'cn', retentionPolicy: '30d', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: false, approvalRef: 'DPA-6',
  })
  assert.equal(saved.subprocessors, '供应商自营')
  assert.equal(saved.zeroRetentionVerified, false)
})

test('语音转写配置：检查会真实调用上游，失败保持员工端不可用', async () => {
  await speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', model: 'm', apiKey: 'key-123456', enabled: true,
    dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: true, approvalRef: 'DPA-3',
  })
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('', { status: 503 })
    const checked = await speech.check(actor)
    assert.equal(checked.lastCheckOk, false)
    assert.equal((await speech.status()).enabled, false)
  } finally { globalThis.fetch = originalFetch }
})

test('语音转写配置：启用时必须有 Key，私网地址被拒绝', async () => {
  await database`delete from speech_transcription_settings where tenant_id = 'tenant-dsh-work'`
  await database`delete from credential_refs where tenant_id = 'tenant-dsh-work' and id = 'credential-speech-asr-api-key'`
  await assert.rejects(speech.save(actor, { baseUrl: 'https://asr.example.com', model: 'm', enabled: true }), /必须填写 API Key/)
  await assert.rejects(speech.save(actor, { baseUrl: 'https://127.0.0.1', model: 'm', apiKey: 'key-123456', enabled: true }), /回环|私网|公网/)
})

test('语音转写：合法音频调用配置的 ASR，写入尝试并释放槽位', async () => {
  await speech.save(actor, {
    baseUrl: 'https://asr.example.com/v1', model: 'whisper-1', apiKey: 'asr-key-12345678', enabled: true,
    dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', subprocessors: '供应商自营', zeroRetentionVerified: true, approvalRef: 'DPA-4',
  })
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(null, { status: 204 })
    await speech.check(actor)
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://asr.example.com/v1/audio/transcriptions')
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer asr-key-12345678')
      const form = init?.body as FormData
      assert.equal(form.get('model'), 'whisper-1')
      return new Response(JSON.stringify({ text: '你好，世界' }), { headers: { 'content-type': 'application/json' } })
    }
    const result = await speech.transcribe({
      userId: actor,
      ipKey: 'hashed-ip',
      audio: mp4File(5_000),
      mimeType: 'audio/mp4;codecs=mp4a.40.2',
    })
    assert.equal(result.text, '你好，世界')
  } finally {
    globalThis.fetch = originalFetch
  }
  const [attempt] = await database<{ status: string; seconds: number; bytes: number }[]>`
    select status, seconds, bytes from speech_transcription_attempts where tenant_id = 'tenant-dsh-work' order by created_at desc limit 1
  `
  assert.equal(attempt?.status, 'succeeded')
  assert.equal(attempt?.seconds, 5)
  assert.equal(attempt?.bytes, mp4File(5_000).byteLength)
  const [slot] = await database<{ count: number }[]>`
    select count(*)::int as count from speech_transcription_slots where tenant_id = 'tenant-dsh-work'
  `
  assert.equal(slot?.count, 0)
})

function mp4File(durationMs: number): Uint8Array {
  const mvhd = new Uint8Array(20)
  writeUint32(mvhd, 12, 1_000)
  writeUint32(mvhd, 16, durationMs)
  return concat(box('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d])), box('moov', box('mvhd', mvhd)))
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const result = new Uint8Array(8 + payload.length)
  writeUint32(result, 0, result.length)
  for (let index = 0; index < 4; index += 1) result[4 + index] = type.charCodeAt(index)
  result.set(payload, 8)
  return result
}

function writeUint32(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff
  bytes[offset + 1] = (value >>> 16) & 0xff
  bytes[offset + 2] = (value >>> 8) & 0xff
  bytes[offset + 3] = value & 0xff
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}
