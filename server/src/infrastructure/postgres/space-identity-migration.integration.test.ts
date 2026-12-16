import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 迁移 0173：协管人与只读成员转为成员。库里已有这两类成员时，update 会触发 workspace_members 上的
// 延迟约束触发器，随后的 alter table 不能带着待执行的触发事件运行。先迁到 0172 写入成员，再执行 0173。
const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work'
let database: ThrowawayDatabase | undefined
let baseline: string | undefined
after(async () => {
  await database?.dispose()
  if (baseline) await rm(baseline, { recursive: true, force: true })
})

test('0173 在已有协管人与只读成员时把他们转为成员', async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0173-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0173') await cp(join(migrations, file), join(baseline, file))
  }
  database = await createThrowawayDatabase({ namePrefix: 'dsh_0173', migrationsDirectory: baseline })
  const sql = database.client

  const workspaceId = 'W-0173-team'
  for (const id of ['U-0173-owner', 'U-0173-admin', 'U-0173-viewer']) {
    await sql`
      insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
      values (${id}, ${tenantId}, ${`local:${id}`}, ${id}, 'active', 'local', true)
    `
  }
  await sql`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${workspaceId}, ${tenantId}, '0173 团队空间', '', 'team', 'U-0173-owner', 'active')
  `
  for (const [userId, role] of [['U-0173-owner', 'owner'], ['U-0173-admin', 'admin'], ['U-0173-viewer', 'viewer']]) {
    await sql`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${workspaceId}, ${userId}, ${role}, 'U-0173-owner')
    `
  }
  const [before] = await sql<{ team_auth_revision: number }[]>`select team_auth_revision from workspaces where id = ${workspaceId}`

  await runMigrations(sql, migrations)

  const roles = await sql<{ user_id: string; member_role: string }[]>`
    select user_id, member_role from workspace_members where workspace_id = ${workspaceId} order by user_id
  `
  assert.deepEqual(
    roles.map((row) => [row.user_id, row.member_role]),
    [['U-0173-admin', 'member'], ['U-0173-owner', 'owner'], ['U-0173-viewer', 'member']],
  )
  const [afterwards] = await sql<{ team_auth_revision: number }[]>`select team_auth_revision from workspaces where id = ${workspaceId}`
  assert.equal(Number(afterwards?.team_auth_revision), Number(before?.team_auth_revision) + 1)
})
