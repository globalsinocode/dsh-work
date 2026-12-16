import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 迁移 0157（RO-S2，验收 VIS-04）：先迁到 0156，写入按角色可见的旧数据，再执行 0157。
const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work', actor = 'U00008'
const root = `dept-root-${tenantId}`
let database: ThrowawayDatabase | undefined
let baseline: string | undefined
after(async () => {
  await database?.dispose()
  if (baseline) await rm(baseline, { recursive: true, force: true })
})

test('0157 把按角色可见换算为全体员工、部门与人员，并逐人写出差异报告', async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0157-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0157') await cp(join(migrations, file), join(baseline, file))
  }
  database = await createThrowawayDatabase({ namePrefix: 'dsh_0157', migrationsDirectory: baseline })
  const sql = database.client

  await sql`
    insert into roles (id, tenant_id, code, name, permissions, status) values
      ('role-mig-sales', ${tenantId}, 'mig-sales', '销售', '[]', 'active'),
      ('role-mig-direct', ${tenantId}, 'mig-direct', '直授', '[]', 'active'),
      ('role-mig-off', ${tenantId}, 'mig-off', '停用', '[]', 'disabled')
  `
  await sql`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-mig-sales', ${tenantId}, ${root}, '销售部', ${`/${root}/dept-mig-sales/`}),
      ('dept-mig-east', ${tenantId}, 'dept-mig-sales', '华东组', ${`/${root}/dept-mig-sales/dept-mig-east/`})
  `
  await sql`
    insert into org_department_grants (id, tenant_id, department_id, role_id, include_descendants, granted_by)
    values ('grant-mig-sales', ${tenantId}, 'dept-mig-sales', 'role-mig-sales', true, ${actor})
  `
  // a：销售部成员，已展开部门角色；b：直接持有角色；c：华东组新成员，部门角色尚未展开。
  for (const id of ['U-mig-a', 'U-mig-b', 'U-mig-c', 'U-mig-off']) {
    await sql`
      insert into users (id, tenant_id, external_subject, display_name, department_id, status)
      values (${id}, ${tenantId}, ${`test:${id}`}, ${id}, 'test', ${id === 'U-mig-off' ? 'disabled' : 'active'})
    `
    await sql`insert into user_roles (tenant_id, user_id, role_id, source_key) values (${tenantId}, ${id}, 'role-employee', 'local') on conflict do nothing`
  }
  await sql`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary) values
      (${tenantId}, 'dept-mig-sales', 'U-mig-a', true), (${tenantId}, 'dept-mig-east', 'U-mig-c', true)
  `
  await sql`
    insert into user_roles (tenant_id, user_id, role_id, source_key) values
      (${tenantId}, 'U-mig-a', 'role-mig-sales', 'department:grant-mig-sales'),
      (${tenantId}, 'U-mig-b', 'role-mig-direct', 'local'),
      (${tenantId}, 'U-mig-off', 'role-mig-direct', 'local') on conflict do nothing
  `
  const agent = async (id: string, roles: string[]) => sql`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, visible_role_ids)
    values (${id}, ${tenantId}, ${id}, '迁移 0157 的合成数据。', '', ${actor}, ${actor}, 'published', ${sql.json(roles)})
  `
  await agent('agent-mig-all', ['role-employee', 'role-mig-sales'])
  await agent('agent-mig-sales', ['role-mig-sales'])
  await agent('agent-mig-direct', ['role-mig-direct'])
  await agent('agent-mig-off', ['role-mig-off'])
  await agent('agent-mig-none', [])
  const skill = async (id: string, roles: string[] | null) => sql`
    insert into skills (id, tenant_id, key, name, category, description, owner_user_id, created_by, status, visible_role_ids)
    values (${id}, ${tenantId}, ${id}, ${id}, '测试', '迁移 0157 的合成数据。', ${actor}, ${actor}, 'published', ${roles === null ? null : sql.json(roles)})
  `
  await skill('skill-mig-default', null)
  await skill('skill-mig-sales', ['role-mig-sales'])

  await runMigrations(sql, migrations)

  const grants = await sql<{ resourceId: string; subject: string }[]>`
    select resource_id as "resourceId",
           subject_type || coalesce(':' || subject_id, '') || case when subject_type = 'department' and not include_descendants then ':only' else '' end as subject
      from resource_visibility_grants
     where tenant_id = ${tenantId} and resource_id like '%-mig-%'
     order by resource_id, subject
  `
  assert.deepEqual(grants.map(row => `${row.resourceId} ${row.subject}`), [
    'agent-mig-all all',
    'agent-mig-direct user:U-mig-b',
    'agent-mig-sales department:dept-mig-sales',
    'skill-mig-default all',
    'skill-mig-sales department:dept-mig-sales',
  ])

  // c 在华东组（销售部含下级）但旧规则下还没有销售角色：迁移后多出，写入报告。
  // 种子里的平台管理员不持有员工角色，“全体员工”后也能用：同样如实写入报告。其余人前后一致。
  const report = await sql<{ userId: string; resourceId: string; change: string }[]>`
    select user_id as "userId", resource_id as "resourceId", change
      from resource_visibility_migration_report
     where tenant_id = ${tenantId} and resource_id like '%-mig-%'
     order by user_id, resource_id
  `
  assert.deepEqual(report.map(row => `${row.userId} ${row.resourceId} ${row.change}`), [
    'U-mig-c agent-mig-sales gained',
    'U-mig-c skill-mig-sales gained',
    'U00008 agent-mig-all gained',
  ])
})
