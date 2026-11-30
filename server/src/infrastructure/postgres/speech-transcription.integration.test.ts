import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { PostgresSpeechTranscriptionSettings } from '../../modules/speech/postgres-speech-transcription-settings.ts'

const actor = 'U00008'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let speech: PostgresSpeechTranscriptionSettings

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_speech_settings', maxConnections: 3 })
  database = throwaway.client
  speech = new PostgresSpeechTranscriptionSettings(database, new PostgresEncryptedCredentialStore(database, {
    masterKeyBase64: randomBytes(32).toString('base64'),
  }))
})

after(async () => {
  await throwaway?.dispose()
})

test('语音转写配置：加密保存 Key、只返回末四位，启用后员工状态可用', async () => {
  const saved = await speech.save(actor, {
    displayName: '企业语音转写', baseUrl: 'https://asr.example.com/v1', model: 'whisper-1',
    apiKey: 'sk-asr-12345678', enabled: true, dataRegion: 'cn', retentionPolicy: 'zero', trainingUse: 'no', approvalRef: 'DPA-1',
  })
  assert.equal(saved.configured, true)
  assert.equal(saved.enabled, true)
  assert.equal(saved.credentialHint, '5678')
  assert.equal(saved.credentialReadable, true)
  assert.equal(saved.approvedHost, 'asr.example.com')
  assert.equal((await speech.status()).enabled, true)
  const [secret] = await database<{ count: number }[]>`select count(*)::int as count from credential_secrets where tenant_id = 'tenant-dsh-work'`
  assert.equal(secret?.count, 1)

  const disabled = await speech.save(actor, { baseUrl: 'https://asr.example.com/v1', model: 'whisper-1', enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal((await speech.status()).enabled, false)
  assert.equal(disabled.credentialHint, '5678')
})

test('语音转写配置：启用时必须有 Key，私网地址被拒绝', async () => {
  await database`delete from speech_transcription_settings where tenant_id = 'tenant-dsh-work'`
  await database`delete from credential_refs where tenant_id = 'tenant-dsh-work' and id = 'credential-speech-asr-api-key'`
  await assert.rejects(speech.save(actor, { baseUrl: 'https://asr2.example.com', model: 'm', enabled: true }), /必须填写 API Key/)
  await assert.rejects(speech.save(actor, { baseUrl: 'https://127.0.0.1', model: 'm', apiKey: 'key-123456', enabled: true }), /回环|私网/)
})
