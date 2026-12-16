import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 下游迁移 0187：先迁到 0186，写入旧“语音转写”的配置、密钥与尝试记录，再执行 0187。
const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work', actor = 'U00008'
let database: ThrowawayDatabase | undefined
let baseline: string | undefined
after(async () => {
  await database?.dispose()
  if (baseline) await rm(baseline, { recursive: true, force: true })
})

test('0187 清空旧语音转写的配置、密钥与尝试记录，不动其他凭据', async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0187-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0187') await cp(join(migrations, file), join(baseline, file))
  }
  database = await createThrowawayDatabase({ namePrefix: 'dsh_0187', migrationsDirectory: baseline })
  const sql = database.client
  const secret = (ref: string) => sql`
    insert into credential_secrets (tenant_id, credential_ref_id, algorithm, key_id, ciphertext, nonce, auth_tag, created_by, updated_by)
    values (${tenantId}, ${ref}, 'aes-256-gcm', 'k1', '\\x01'::bytea, ${Buffer.alloc(12)}, ${Buffer.alloc(16)}, ${actor}, ${actor})
  `
  await sql`
    insert into credential_refs (id, tenant_id, backend, external_ref, status, updated_by) values
      ('cred-speech', ${tenantId}, 'postgres-encrypted', 'speech-transcription', 'configured', ${actor}),
      ('cred-other', ${tenantId}, 'postgres-encrypted', 'other-connector', 'configured', ${actor})
  `
  await secret('cred-speech')
  await secret('cred-other')
  await sql`
    insert into speech_transcription_settings (tenant_id, base_url, model, credential_ref_id, credential_hint, updated_by)
    values (${tenantId}, 'https://asr.example.com/v1', 'whisper-1', 'cred-speech', '1234', ${actor})
  `
  await sql`
    insert into speech_transcription_attempts (id, tenant_id, user_id, ip_key, bytes, status)
    values ('sta-1', ${tenantId}, ${actor}, 'ip-hmac', 1024, 'succeeded')
  `
  await sql`
    insert into speech_transcription_slots (tenant_id, user_id, attempt_id, lease_expires_at)
    values (${tenantId}, ${actor}, 'sta-1', now() + interval '1 minute')
  `

  const results = await runMigrations(sql, migrations)
  assert.ok(results.some(result => result.version === '0187_purge_speech_transcription.sql' && result.applied))

  const count = async (table: string) => (await sql<{ n: number }[]>`select count(*)::int as n from ${sql(table)}`)[0]!.n
  assert.equal(await count('speech_transcription_settings'), 0)
  assert.equal(await count('speech_transcription_attempts'), 0)
  assert.equal(await count('speech_transcription_slots'), 0)
  const refs = await sql<{ id: string }[]>`select id from credential_refs where id in ('cred-speech', 'cred-other') order by id`
  assert.deepEqual(refs.map(row => row.id), ['cred-other'])
  const secrets = await sql<{ id: string }[]>`
    select credential_ref_id as id from credential_secrets where credential_ref_id in ('cred-speech', 'cred-other')
  `
  assert.deepEqual(secrets.map(row => row.id), ['cred-other'])
})
