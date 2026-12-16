import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 迁移 0163：删除“安全审计员”角色，持有人写入 role_consolidation_report。先迁到 0162 写入持有关系，再执行 0163。
const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work'
let database: ThrowawayDatabase | undefined
let baseline: string | undefined
after(async () => {
  await database?.dispose()
  if (baseline) await rm(baseline, { recursive: true, force: true })
})

test('0163 删除安全审计员角色及其持有关系，并逐人写入迁移报告', async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0163-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0163') await cp(join(migrations, file), join(baseline, file))
  }
  database = await createThrowawayDatabase({ namePrefix: 'dsh_0163', migrationsDirectory: baseline })
  const sql = database.client

  for (const id of ['U-au-reader', 'U-au-other']) {
    await sql`
      insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
      values (${id}, ${tenantId}, ${`local:${id}`}, ${id}, 'active', 'local', true)
    `
  }
  await sql`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, 'U-au-reader', 'role-auditor')`

  await runMigrations(sql, migrations)

  assert.equal((await sql`select 1 from roles where id = 'role-auditor'`).length, 0)
  assert.equal((await sql`select 1 from user_roles where role_id = 'role-auditor'`).length, 0)
  const employee = await sql`select 1 from user_roles where user_id = 'U-au-reader' and role_id = 'role-employee'`
  assert.equal(employee.length, 1, '员工角色不受影响')
  const [report] = await sql<{ kind: string; detail: { holders: number; holderUserIds: string[]; before: string[] } }[]>`
    select kind, detail from role_consolidation_report where subject_id = 'role-auditor' and detail->>'migration' = '0163'
  `
  assert.equal(report?.kind, 'role_removed')
  assert.equal(report?.detail.holders, 1)
  assert.deepEqual(report?.detail.holderUserIds, ['U-au-reader'])
  assert.deepEqual(report?.detail.before, ['admin:read', 'audit:read'])
})
