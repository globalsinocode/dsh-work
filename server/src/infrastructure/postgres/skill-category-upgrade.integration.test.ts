import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const tenantId = 'tenant-dsh-work'
const migrationsDirectory = resolve(import.meta.dirname, '../../../migrations')
const baseline = '0144_skill_category_taxonomy.sql'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let baselineDirectory = ''

before(async () => {
  baselineDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-skill-category-upgrade-'))
  for (const file of (await readdir(migrationsDirectory)).sort()) {
    if (file < baseline) await copyFile(resolve(migrationsDirectory, file), resolve(baselineDirectory, file))
  }
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_skill_category_upgrade', maxConnections: 3, migrate: false })
  database = throwaway.client
  await runMigrations(database, baselineDirectory)
  for (const [id, category] of [['skill-old-installed', '已安装 Skill'], ['skill-old-submission', '员工创建 Skill'], ['skill-valid', '办公与文档']]) {
    await database`
      insert into skills (id, tenant_id, key, name, category, description, owner_user_id, created_by, status)
      values (${id}, ${tenantId}, ${id}, ${id}, ${category}, '升级测试', 'U00008', 'U00008', 'draft')
    `
  }
})

after(async () => {
  await throwaway?.dispose()
  await rm(baselineDirectory, { recursive: true, force: true })
})

test('0144 + 0150：历史自由文本与旧清单分类都归默认分类', async () => {
  await runMigrations(database)
  const rows = await database<{ id: string; category: string }[]>`
    select id, category from skills where tenant_id = ${tenantId} and id like 'skill-%'
  `
  const byId = new Map(rows.map(row => [row.id, row.category]))
  assert.equal(byId.get('skill-old-installed'), '通用协作')
  assert.equal(byId.get('skill-old-submission'), '通用协作')
  // 插入时用的旧清单分类（0144 之前合法、0150 之后不在新清单）同样由 0150 兜底归默认分类。
  assert.equal(byId.get('skill-valid'), '通用协作')
  const [migration] = await database<{ version: string }[]>`
    select version from schema_migrations where version = ${baseline}
  `
  assert.equal(migration?.version, baseline)
})
