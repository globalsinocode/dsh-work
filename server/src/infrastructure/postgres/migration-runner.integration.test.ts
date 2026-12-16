import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

import { createDatabase, type DatabaseClient } from './database.ts'
import { migrationChecksum, renamedMigrations, renamedMigrations20261202, renamedMigrations20261216, runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const migrationsDirectory = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work'
const actorId = 'U00008'

/** 按文件名排序的真实迁移文件（与 runMigrations 的识别规则一致）。 */
async function migrationFiles() {
  return (await readdir(migrationsDirectory))
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
}

/** 把指定版本之前的真实迁移复制到临时目录，模拟当时的已发布迁移集合。 */
async function copyMigrationsBefore(directory: string, before: string) {
  for (const file of await migrationFiles()) {
    if (file < before) await copyFile(resolve(migrationsDirectory, file), resolve(directory, file))
  }
}

async function migrationCount(database: DatabaseClient) {
  const [row] = await database<{ count: number }[]>`select count(*)::int as count from schema_migrations`
  return row?.count ?? 0
}

async function nullChecksumCount(database: DatabaseClient) {
  const [row] = await database<{ count: number }[]>`select count(*)::int as count from schema_migrations where checksum is null`
  return row?.count ?? 0
}

/** 断言 PostgreSQL 约束/外键违例（postgres.js PostgresError.code），可附带约束名断言。 */
function rejectsWithPgError(operation: Promise<unknown>, code: string, constraintPattern?: RegExp) {
  return assert.rejects(operation, (error: unknown) => {
    const pgError = error as { code?: string; constraint_name?: string }
    assert.equal(pgError.code, code, `期望 PostgreSQL 错误码 ${code}，实际：${(error as Error)?.message}`)
    if (constraintPattern) assert.match(pgError.constraint_name ?? '', constraintPattern)
    return true
  })
}

let db: ThrowawayDatabase
let directory: string
before(async () => {
  db = await createThrowawayDatabase({ namePrefix: 'dsh_migration_runner_test', migrate: false })
  directory = await mkdtemp(join(tmpdir(), 'dsh-migrations-'))
  await writeFile(join(directory, '0001_counter.sql'), 'create table counter (n integer not null);\ninsert into counter values (0);\n')
  await writeFile(join(directory, '0002_increment.sql'), 'update counter set n = n + 1;\n')
})
after(async () => {
  await db?.dispose()
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('concurrent starts apply each migration exactly once', async () => {
  // Separate pools stand in for separate service processes.
  const clients = Array.from({ length: 4 }, () => createDatabase({ url: db.url, maxConnections: 2 }))
  try {
    const results = await Promise.all(clients.map(client => runMigrations(client, directory)))
    for (const version of ['0001_counter.sql', '0002_increment.sql']) {
      assert.equal(results.flat().filter(item => item.version === version && item.applied).length, 1, version)
    }
  } finally { await Promise.all(clients.map(client => client.end())) }
  const [counter] = await db.client<{ n: number }[]>`select n from counter`
  assert.equal(counter?.n, 1)
  const rows = await db.client<{ version: string; checksum: string }[]>`select version, checksum from schema_migrations order by version`
  assert.deepEqual(rows.map(row => row.checksum), [
    migrationChecksum('create table counter (n integer not null);\ninsert into counter values (0);\n'),
    migrationChecksum('update counter set n = n + 1;\n'),
  ])
})

test('rows recorded before checksums are backfilled once, and an edited applied migration stops startup', async () => {
  await db.client`update schema_migrations set checksum = null where version = '0002_increment.sql'`
  await runMigrations(db.client, directory)
  const [row] = await db.client<{ checksum: string }[]>`select checksum from schema_migrations where version = '0002_increment.sql'`
  assert.equal(row?.checksum, migrationChecksum('update counter set n = n + 1;\n'))

  // Only line endings differ: not an edit.
  await writeFile(join(directory, '0002_increment.sql'), 'update counter set n = n + 1;\r\n')
  await runMigrations(db.client, directory)

  await writeFile(join(directory, '0002_increment.sql'), 'update counter set n = n + 100;\n')
  await assert.rejects(runMigrations(db.client, directory), /0002_increment\.sql 已执行过，但文件内容已被修改/)
  const [counter] = await db.client<{ n: number }[]>`select n from counter`
  assert.equal(counter?.n, 1, 'the edited text never runs')
})

test('a database that ran the old migration names is upgraded without re-running them (0136～0141 → 0143～0148, 0150～0153 → 0183～0186)', async () => {
  const upgraded = await createThrowawayDatabase({ namePrefix: 'dsh_migration_rename_test' })
  try {
    // 模拟执行过 v2026.12.01-01 的库：同样的迁移内容，以旧文件名记录。
    for (const [previous, current] of renamedMigrations) {
      await upgraded.client`update schema_migrations set version = ${previous} where version = ${current}`
    }
    const results = await runMigrations(upgraded.client)
    assert.deepEqual(results.filter(result => result.applied), [])
    const versions = (await upgraded.client<{ version: string }[]>`select version from schema_migrations`).map(row => row.version)
    for (const [previous, current] of renamedMigrations) {
      assert.ok(versions.includes(current), current)
      assert.ok(!versions.includes(previous), previous)
    }
  } finally {
    await upgraded.dispose()
  }
})

test('0183（原 0150）迁移在一次性库：新增父子/删除快照列、连接配置修订默认 1，既有知识库保持根库', async () => {
  const preMigrationDirectory = await mkdtemp(join(tmpdir(), 'dsh-migrations-before-0150-'))
  const upgraded = await createThrowawayDatabase({ namePrefix: 'dsh_migration_0150_test', migrate: false })
  const client = upgraded.client
  try {
    // 模拟该迁移之前的数据库：先执行它之前的全部迁移，再写入没有 parent_id/删除快照的存量数据。
    await copyMigrationsBefore(preMigrationDirectory, '0183_knowledge_base_hierarchy.sql')
    await runMigrations(client, preMigrationDirectory)
    await client`
      insert into org_departments (id, tenant_id, parent_id, name, path)
      values ('dept-0150-supply', ${tenantId}, ${`dept-root-${tenantId}`}, '供应链部', ${`/dept-root-${tenantId}/dept-0150-supply/`})
    `
    await client`
      insert into external_knowledge_connections (id, tenant_id, base_url)
      values ('connection-0150', ${tenantId}, 'https://weknora.example.test')
    `
    await client`
      insert into credential_refs (id, tenant_id, backend, external_ref, status, updated_by)
      values ('credential-0150', ${tenantId}, 'postgres-encrypted', 'credential-0150', 'configured', ${actorId})
    `
    await client`
      insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, status, created_by)
      values
        ('kb-0150-root', ${tenantId}, 'connection-0150', 'ext-kb-0150-root', '存量根库', 'dept-0150-supply', 'active', ${actorId}),
        ('kb-0150-deleted', ${tenantId}, 'connection-0150', 'ext-kb-0150-deleted', '存量已删库', 'dept-0150-supply', 'deleted', ${actorId})
    `

    const results = await runMigrations(client)
    assert.equal(results.find(result => result.version === '0183_knowledge_base_hierarchy.sql')?.applied, true)

    const columns = (await client<{ columnName: string }[]>`
      select column_name as "columnName" from information_schema.columns
       where table_schema = 'public' and table_name = 'external_knowledge_bases'
    `).map(column => column.columnName)
    const columnNames = new Set(columns)
    for (const name of [
      'parent_id', 'deleting_previous_status', 'deleting_connection_revision', 'deleting_connection_base_url',
      'deleting_connection_fingerprint', 'deleting_credential_ref', 'deleting_credential_version',
    ]) {
      assert.ok(columnNames.has(name), `external_knowledge_bases 缺少列 ${name}`)
    }
    assert.equal(columns.filter(name => name.startsWith('deleting_')).length, 6, '删除占位快照共 6 列')

    // 无旧数据回填：迁移前的知识库都是根库。
    const bases = await client<{ id: string; parentId: string | null }[]>`
      select id, parent_id as "parentId" from external_knowledge_bases where tenant_id = ${tenantId} order by id
    `
    assert.deepEqual([...bases], [
      { id: 'kb-0150-deleted', parentId: null },
      { id: 'kb-0150-root', parentId: null },
    ])

    const [revisionColumn] = await client<{ dataType: string; columnDefault: string | null; isNullable: string }[]>`
      select data_type as "dataType", column_default as "columnDefault", is_nullable as "isNullable"
        from information_schema.columns
       where table_schema = 'public' and table_name = 'external_knowledge_connections'
         and column_name = 'configuration_revision'
    `
    assert.equal(revisionColumn?.dataType, 'bigint')
    assert.equal(revisionColumn?.columnDefault, '1')
    assert.equal(revisionColumn?.isNullable, 'NO')
    const [connection] = await client<{ revision: number }[]>`
      select configuration_revision::int as revision from external_knowledge_connections where id = 'connection-0150'
    `
    assert.equal(connection?.revision, 1, '既有连接获得默认修订 1')

    // 完整删除快照可进入 deleting；非 deleting 状态不得残留快照。
    await client`
      update external_knowledge_bases
         set status = 'deleting', deleting_previous_status = 'active', deleting_connection_revision = 1,
             deleting_connection_base_url = 'sealed-base-url', deleting_connection_fingerprint = ${'a'.repeat(64)},
             deleting_credential_ref = 'credential-0150', deleting_credential_version = 1
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `
    const [deleting] = await client<{ status: string; previous: string; credentialVersion: number }[]>`
      select status, deleting_previous_status as previous, deleting_credential_version::int as "credentialVersion"
        from external_knowledge_bases where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `
    assert.deepEqual({ ...deleting }, { status: 'deleting', previous: 'active', credentialVersion: 1 })
    await client`
      update external_knowledge_bases
         set status = 'active', deleting_previous_status = null, deleting_connection_revision = null,
             deleting_connection_base_url = null, deleting_connection_fingerprint = null,
             deleting_credential_ref = null, deleting_credential_version = null
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `
    await rejectsWithPgError(client`
      update external_knowledge_bases set status = 'active', deleting_connection_revision = 1
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23514', /deleting_snapshot_check/)

    // status CHECK 含 deleting，但仍拒绝未知状态；deleting 缺少快照列被拒绝。
    await rejectsWithPgError(client`
      update external_knowledge_bases set status = 'archived' where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23514', /external_knowledge_bases_status_check/)
    await rejectsWithPgError(client`
      update external_knowledge_bases set status = 'deleting', deleting_previous_status = 'active'
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23514', /deleting_snapshot_check/)
    // deleting 只允许从 active 进入。
    await rejectsWithPgError(client`
      update external_knowledge_bases
         set status = 'deleting', deleting_previous_status = 'unavailable', deleting_connection_revision = 1,
             deleting_connection_base_url = 'sealed-base-url', deleting_connection_fingerprint = ${'a'.repeat(64)},
             deleting_credential_ref = 'credential-0150', deleting_credential_version = 1
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23514', /deleting_previous_status_check/)
    // 地址摘要只接受 64 位小写十六进制 SHA-256。
    for (const fingerprint of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
      await rejectsWithPgError(client`
        update external_knowledge_bases
           set status = 'deleting', deleting_previous_status = 'active', deleting_connection_revision = 1,
               deleting_connection_base_url = 'sealed-base-url', deleting_connection_fingerprint = ${fingerprint},
               deleting_credential_ref = 'credential-0150', deleting_credential_version = 1
         where tenant_id = ${tenantId} and id = 'kb-0150-root'
      `, '23514', /deleting_fingerprint_check/)
    }
    // 复合 FK：固定的受管凭据引用必须存在于 credential_refs(tenant_id, id)。
    await rejectsWithPgError(client`
      update external_knowledge_bases
         set status = 'deleting', deleting_previous_status = 'active', deleting_connection_revision = 1,
             deleting_connection_base_url = 'sealed-base-url', deleting_connection_fingerprint = ${'a'.repeat(64)},
             deleting_credential_ref = 'credential-0150-missing', deleting_credential_version = 1
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23503', /deleting_credential_ref_fk/)
    const [credentialFk] = await client<{ definition: string }[]>`
      select pg_get_constraintdef(c.oid) as definition
        from pg_constraint c
        join pg_class t on t.oid = c.conrelid
        join pg_class r on r.oid = c.confrelid
       where t.relname = 'external_knowledge_bases'
         and r.relname = 'credential_refs'
         and c.conname = 'external_knowledge_bases_deleting_credential_ref_fk'
         and c.contype = 'f'
    `
    assert.ok(credentialFk, '缺少指向 credential_refs 的复合 FK')
    assert.match(
      credentialFk.definition,
      /FOREIGN KEY \(tenant_id, deleting_credential_ref\) REFERENCES (public\.)?credential_refs\(tenant_id, id\)/,
    )

    // 父库自引用与跨租户父库被拒绝；同租户父库可挂子库。
    await rejectsWithPgError(client`
      update external_knowledge_bases set parent_id = 'kb-0150-root'
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23514', /parent_not_self/)
    await client`insert into tenants (id, name, status) values ('tenant-0150-other', '其他租户', 'active')`
    await client`
      insert into org_departments (id, tenant_id, parent_id, name, path)
      values ('dept-root-tenant-0150-other', 'tenant-0150-other', null, '其他租户', '/dept-root-tenant-0150-other/')
    `
    await client`
      insert into external_knowledge_connections (id, tenant_id, base_url)
      values ('connection-0150-other', 'tenant-0150-other', 'https://other.example.test')
    `
    await client`
      insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by)
      values ('kb-0150-other', 'tenant-0150-other', 'connection-0150-other', 'ext-kb-0150-other', '其他租户根库', 'dept-root-tenant-0150-other', ${actorId})
    `
    await rejectsWithPgError(client`
      update external_knowledge_bases set parent_id = 'kb-0150-other'
       where tenant_id = ${tenantId} and id = 'kb-0150-root'
    `, '23503', /parent_fk/)
    await client`
      insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by, parent_id)
      values ('kb-0150-child', ${tenantId}, 'connection-0150', 'ext-kb-0150-child', '存量根库子库', 'dept-0150-supply', ${actorId}, 'kb-0150-root')
    `

    // 父库部分索引只覆盖未删除行。
    const [parentIndex] = await client<{ definition: string }[]>`
      select indexdef as definition from pg_indexes
       where schemaname = 'public' and tablename = 'external_knowledge_bases'
         and indexname = 'external_knowledge_bases_parent_idx'
    `
    assert.ok(parentIndex, '缺少 parent_id 部分索引')
    assert.match(parentIndex.definition, /\(tenant_id, parent_id\)/)
    assert.match(parentIndex.definition, /where .*status.*<>.*'deleted'/i)
  } finally {
    await upgraded.dispose()
    await rm(preMigrationDirectory, { recursive: true, force: true })
  }
})

test('完整升级链：旧账本两次重命名后逐步升级到当前版本，校验和无 NULL', async () => {
  const legacyDirectory = await mkdtemp(join(tmpdir(), 'dsh-migrations-upgrade-20261201-'))
  const release1202Directory = await mkdtemp(join(tmpdir(), 'dsh-migrations-upgrade-20261202-'))
  const release1203Directory = await mkdtemp(join(tmpdir(), 'dsh-migrations-upgrade-20261203-'))
  const release1215Directory = await mkdtemp(join(tmpdir(), 'dsh-migrations-upgrade-20261215-'))
  const upgraded = await createThrowawayDatabase({ namePrefix: 'dsh_migration_upgrade_chain_test', migrate: false })
  const client = upgraded.client
  try {
    // v2026.12.01-01 的账本：仓库 0001～0135 + 下游自有迁移按旧名 0136～0141 记录。
    await copyMigrationsBefore(legacyDirectory, '0136_platform_settings.sql')
    for (const [previous, current] of renamedMigrations20261202) {
      await copyFile(resolve(migrationsDirectory, current), resolve(legacyDirectory, previous))
    }
    // 后续发布按当时的真实迁移集合执行。
    await copyMigrationsBefore(release1202Directory, '0149_usage_terminals.sql')
    await copyMigrationsBefore(release1203Directory, '0150')
    // v2026.12.15-03：0149 及以前 + 下游自有迁移按旧名 0150～0153 记录。
    await copyMigrationsBefore(release1215Directory, '0150')
    for (const [previous, current] of renamedMigrations20261216) {
      await copyFile(resolve(migrationsDirectory, current), resolve(release1215Directory, previous))
    }

    const legacyResults = await runMigrations(client, legacyDirectory)
    assert.equal(legacyResults.length, 142)
    assert.equal(await migrationCount(client), 142)
    // 生产账本另有 50 条 dev 时期版本（0082～0131）；按相同数量补入，账本口径与计划 §6.2 一致。
    for (let index = 0; index < 50; index += 1) {
      await client`
        insert into schema_migrations (version, checksum)
        values (${`0082_dev_only_${String(index).padStart(2, '0')}.sql`}, ${'0'.repeat(64)})
      `
    }
    assert.equal(await migrationCount(client), 192, '升级前生产账本 192 行')

    // 12-02-01：旧名 0136～0141 → 0143～0148，并应用上游 0136～0142，账本 199。
    const release1202Results = await runMigrations(client, release1202Directory)
    assert.deepEqual(
      release1202Results.filter(result => result.applied).map(result => result.version),
      [
        '0136_platform_settings.sql',
        '0137_dingtalk_parameters_revision.sql',
        '0138_runs_by_session_updated_index.sql',
        '0139_drop_duplicate_run_events_index.sql',
        '0140_run_attempts_manifest_columns.sql',
        '0141_mobile_app_sessions.sql',
        '0142_retention_purge_indexes.sql',
      ],
    )
    assert.equal(await migrationCount(client), 199)
    const ledger = new Set((await client<{ version: string }[]>`select version from schema_migrations`).map(row => row.version))
    for (const [previous, current] of renamedMigrations20261202) {
      assert.ok(!ledger.has(previous), `旧迁移名不应残留：${previous}`)
      assert.ok(ledger.has(current), `应包含新迁移名：${current}`)
    }
    assert.equal(await nullChecksumCount(client), 0)

    // 12-03-01：应用上游 0149_usage_terminals（可空终端列），账本 200。
    const release1203Results = await runMigrations(client, release1203Directory)
    assert.deepEqual(
      release1203Results.filter(result => result.applied).map(result => result.version),
      ['0149_usage_terminals.sql'],
    )
    assert.equal(await migrationCount(client), 200)
    const terminalColumns = await client<{ tableName: string; columnName: string; isNullable: string }[]>`
      select table_name as "tableName", column_name as "columnName", is_nullable as "isNullable"
        from information_schema.columns
       where table_schema = 'public'
         and ((table_name = 'product_events' and column_name = 'terminal')
           or (table_name = 'runs' and column_name = 'client_terminal'))
       order by table_name, column_name
    `
    assert.deepEqual([...terminalColumns], [
      { tableName: 'product_events', columnName: 'terminal', isNullable: 'YES' },
      { tableName: 'runs', columnName: 'client_terminal', isNullable: 'YES' },
    ])
    assert.equal(await nullChecksumCount(client), 0)

    // 12-15-03：按当时的旧名应用下游 0150～0153，账本 204。
    const release1215Results = await runMigrations(client, release1215Directory)
    assert.deepEqual(
      release1215Results.filter(result => result.applied).map(result => result.version),
      renamedMigrations20261216.map(([previous]) => previous),
    )
    assert.equal(await migrationCount(client), 204)

    // 部署中的旧平台允许这些历史活动，独立安装默认不生成它们。
    await client.unsafe(`
      alter table workspace_activity_events drop constraint workspace_activity_events_kind_check;
      alter table workspace_activity_events add constraint workspace_activity_events_kind_check
        check (kind in ('discussion_posted', 'member_mentioned', 'run_completed', 'run_failed'));
    `)
    const oldKinds = ['discussion_posted', 'member_mentioned', 'run_completed', 'run_failed']
    for (const kind of oldKinds) await client`
      insert into workspace_activity_events (id, tenant_id, workspace_id, kind, actor_user_id, object_type, object_id, dedupe_key)
      select ${'legacy-activity-'+kind}, ${tenantId}, id, ${kind}, ${actorId}, 'workspace', id, ${kind}
      from workspaces where tenant_id = ${tenantId} order by id limit 1
    `
    const readLegacyActivities = () => client`
      select id, kind, workspace_id, actor_user_id, safe_metadata from workspace_activity_events
      where id like 'legacy-activity-%' order by id
    `
    const activities = await readLegacyActivities()
    assert.equal(activities.length, oldKinds.length)

    // 当前版本：旧名 0150～0153 → 0183～0186（不重复执行），再应用尚未执行的迁移；全部迁移都有校验和。
    const ledgerBefore = new Set((await client<{ version: string }[]>`select version from schema_migrations`).map(row => row.version))
    const fullResults = await runMigrations(client)
    assert.deepEqual(await readLegacyActivities(), activities)
    const renamedTo = new Set(renamedMigrations20261216.map(([, current]) => current))
    const expected = (await migrationFiles()).filter(file => !ledgerBefore.has(file) && !renamedTo.has(file))
    assert.deepEqual(fullResults.filter(result => result.applied).map(result => result.version), expected)
    assert.equal(await migrationCount(client), 204 + expected.length)
    const finalLedger = new Set((await client<{ version: string }[]>`select version from schema_migrations`).map(row => row.version))
    for (const [previous, current] of renamedMigrations) {
      assert.ok(!finalLedger.has(previous), `旧迁移名不应残留：${previous}`)
      assert.ok(finalLedger.has(current), `应包含新迁移名：${current}`)
    }
    assert.equal(await nullChecksumCount(client), 0)
    const [parentColumn] = await client<{ columnName: string }[]>`
      select column_name as "columnName" from information_schema.columns
       where table_schema = 'public' and table_name = 'external_knowledge_bases' and column_name = 'parent_id'
    `
    assert.equal(parentColumn?.columnName, 'parent_id')
  } finally {
    await upgraded.dispose()
    await Promise.all([
      rm(legacyDirectory, { recursive: true, force: true }),
      rm(release1202Directory, { recursive: true, force: true }),
      rm(release1203Directory, { recursive: true, force: true }),
      rm(release1215Directory, { recursive: true, force: true }),
    ])
  }
})
