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
const target = '0184_skill_category_business_taxonomy.sql'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let baselineDirectory = ''

before(async () => {
  baselineDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-skill-category-upgrade-'))
  for (const file of (await readdir(migrationsDirectory)).sort()) {
    if (file < target) await copyFile(resolve(migrationsDirectory, file), resolve(baselineDirectory, file))
  }
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_skill_category_upgrade', maxConnections: 3, migrate: false })
  database = throwaway.client
  await runMigrations(database, baselineDirectory)
  const fixtures = [
    ['skill-mapped', 'LightMES生产数据查询', '其他'],
    ['skill-office', '升级测试-办公', '办公与文档'],
    ['skill-analysis', '升级测试-分析', '数据与分析'],
    ['skill-other', '升级测试-其他', '其他'],
    ['skill-valid', '升级测试-规范', '品质管理'],
  ]
  for (const [id, name, category] of fixtures) {
    await database`
      insert into skills (id, tenant_id, key, name, category, description, owner_user_id, created_by, status)
      values (${id}, ${tenantId}, ${id}, ${name}, ${category}, '升级测试', 'U00008', 'U00008', 'draft')`
  }
})

after(async () => {
  await throwaway?.dispose()
  await rm(baselineDirectory, { recursive: true, force: true })
})

test('0184（原 0151）按生产映射和明文旧值表迁移 Skill 级分类，保持版本历史不变', async () => {
  await runMigrations(database)
  const rows = await database<{ id: string; category: string }[]>`
    select id, category from skills where tenant_id = ${tenantId} and id like 'skill-%'`
  const byId = new Map(rows.map(row => [row.id, row.category]))
  assert.equal(byId.get('skill-mapped'), 'MES 生产')
  assert.equal(byId.get('skill-office'), '文档办公')
  assert.equal(byId.get('skill-analysis'), 'MES 生产')
  assert.equal(byId.get('skill-other'), '通用协作')
  assert.equal(byId.get('skill-valid'), '品质管理')
  assert.deepEqual(new Set(byId.values()), new Set(['MES 生产', '文档办公', '通用协作', '品质管理']))
  const [migration] = await database<{ version: string }[]>`
    select version from schema_migrations where version = ${target}`
  assert.equal(migration?.version, target)
})
