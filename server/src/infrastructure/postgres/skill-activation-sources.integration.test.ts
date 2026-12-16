import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { readSkillActivationEvidence } from '../../modules/skill/skill-activation-evidence.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

let db: ThrowawayDatabase
before(async () => { db = await createThrowawayDatabase({ namePrefix: 'dsh_skill_activation_sources', maxConnections: 3 }) })
after(async () => { await db?.dispose() })

test('0185 (formerly 0152) installs additive source events without changing the legacy activation projection', async () => {
  const sql = db.client
  const [migration] = await sql<{ version: string }[]>`select version from schema_migrations where version = '0185_skill_activation_sources.sql'`
  assert.equal(migration?.version, '0185_skill_activation_sources.sql')
  const columns = await sql<{ name: string }[]>`
    select column_name as name from information_schema.columns
     where table_schema = 'public' and table_name = 'skill_runtime_activation_events' order by ordinal_position`
  assert.deepEqual(columns.map(row => row.name), [
    'id', 'tenant_id', 'run_id', 'attempt_id', 'skill_id', 'skill_version', 'source', 'content_sha256', 'created_at',
  ])
  const indexes = await sql<{ name: string }[]>`
    select indexname as name from pg_indexes where schemaname = 'public' and tablename = 'skill_runtime_activation_events' order by indexname`
  assert.ok(indexes.some(row => row.name === 'skill_runtime_activation_events_platform_once'))
  const [legacy] = await sql<{ tableName: string }[]>`
    select table_name as "tableName" from information_schema.tables where table_schema = 'public' and table_name = 'skill_runtime_activations'`
  assert.equal(legacy?.tableName, 'skill_runtime_activations')
})

const tenant = 'tenant-dsh-work'
const actor = 'U00008'
const skillId = 'skill-activation-source-fixture'
const skillVersion = '1.0.0'
const digest = 'a'.repeat(64)

async function attemptFixture() {
  const key = randomUUID()
  const sessionId = `admin-session-${key}`, runId = `run-${key}`, attemptId = `attempt-${key}`
  await db.client`insert into sessions (id, tenant_id, created_by, title, status, audience, workspace_id, agent_version_id)
    values (${sessionId}, ${tenant}, ${actor}, 'Activation source fixture', 'active', 'admin', null, null)`
  await db.client`insert into runs (id, tenant_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenant}, ${sessionId}, ${actor}, ${key}, 'queued')`
  await db.client`insert into run_attempts (id, tenant_id, run_id, attempt_no, manifest, manifest_sha256, model_route_snapshot, status)
    values (${attemptId}, ${tenant}, ${runId}, 1, '{}'::jsonb, ${digest}, '{}'::jsonb, 'succeeded')`
  await db.client`update runs set current_attempt_id = ${attemptId}, status = 'succeeded' where tenant_id = ${tenant} and id = ${runId}`
  return { runId, attemptId }
}

async function insertLegacy(runId: string, attemptId: string) {
  await db.client`insert into skill_runtime_activations
    (id, tenant_id, run_id, attempt_id, skill_id, skill_version, content_sha256)
    values (${`legacy-${randomUUID()}`}, ${tenant}, ${runId}, ${attemptId}, ${skillId}, ${skillVersion}, ${digest})`
}

async function insertEvent(runId: string, attemptId: string, source: 'platform_preactivation' | 'model_activation') {
  await db.client`insert into skill_runtime_activation_events
    (id, tenant_id, run_id, attempt_id, skill_id, skill_version, source, content_sha256)
    values (${`event-${randomUUID()}`}, ${tenant}, ${runId}, ${attemptId}, ${skillId}, ${skillVersion}, ${source}, ${digest})`
}

const read = (runId: string, attemptId: string) => readSkillActivationEvidence(db.client, {
  tenantId: tenant, runId, attemptId,
})

test('legacy activation is model evidence only when the Attempt has no source events', async () => {
  const { runId, attemptId } = await attemptFixture()
  await insertLegacy(runId, attemptId)
  assert.deepEqual((await read(runId, attemptId)).map(row => row.source), ['model_activation'])
})

test('a platform event suppresses the whole Attempt legacy fallback', async () => {
  const { runId, attemptId } = await attemptFixture()
  await insertLegacy(runId, attemptId)
  await insertEvent(runId, attemptId, 'platform_preactivation')
  const evidence = await read(runId, attemptId)
  assert.deepEqual(evidence.map(row => row.source), ['platform_preactivation'])
  assert.equal(evidence.some(row => row.source === 'model_activation'), false)
})

test('a model activation event is returned as model evidence', async () => {
  const { runId, attemptId } = await attemptFixture()
  await insertLegacy(runId, attemptId)
  await insertEvent(runId, attemptId, 'model_activation')
  const evidence = await read(runId, attemptId)
  assert.deepEqual(evidence.map(row => row.source), ['model_activation'])
  assert.equal(evidence[0]?.skillId, skillId)
  assert.equal(evidence[0]?.skillVersion, skillVersion)
})
