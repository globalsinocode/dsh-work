import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

let db: ThrowawayDatabase
before(async () => { db = await createThrowawayDatabase({ namePrefix: 'dsh_skill_activation_sources', maxConnections: 3 }) })
after(async () => { await db?.dispose() })

test('0152 installs additive source events without changing the legacy activation projection', async () => {
  const sql = db.client
  const [migration] = await sql<{ version: string }[]>`select version from schema_migrations where version = '0152_skill_activation_sources.sql'`
  assert.equal(migration?.version, '0152_skill_activation_sources.sql')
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
