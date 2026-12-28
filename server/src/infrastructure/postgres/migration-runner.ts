import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { DatabaseClient } from './database.ts'
import { upgradePreflightChecks } from './team-workspace-upgrade-baseline.ts'
import { stateConflict } from '../../domain/request-errors.ts'

const migrationPattern = /^\d{4}_[a-z0-9_]+\.sql$/

export interface AppliedMigration {
  version: string
  applied: boolean
}

/** Serializes migrations across processes that start against the same database. */
const migrationLockKey = 0x64736877 // 'dshw'

/** Line endings are normalized so a Windows checkout does not look like an edited migration. */
export function migrationChecksum(sqlText: string) {
  return createHash('sha256').update(sqlText.replaceAll('\r\n', '\n')).digest('hex')
}

/**
 * 改过名的迁移（旧文件名 → 新文件名）。执行器按文件名识别迁移，执行过旧名的数据库会把新名当成未执行的迁移
 * 再跑一次；启动时先把旧名记录改成新名（文件内容未变，校验和照常比对）。
 *
 * 2026-12-02：下游自有迁移与上游 0136～0142 撞号，重编号为 0143～0148（v2026.12.01-01 中为 0136～0141）。
 */
export const renamedMigrations20261202: ReadonlyArray<readonly [string, string]> = [
  ['0136_personal_knowledge_bases.sql', '0143_personal_knowledge_bases.sql'],
  ['0137_skill_category_taxonomy.sql', '0144_skill_category_taxonomy.sql'],
  ['0138_speech_transcription.sql', '0145_speech_transcription.sql'],
  ['0139_prompt_enhancements.sql', '0146_prompt_enhancements.sql'],
  ['0140_speech_transcription_limits.sql', '0147_speech_transcription_limits.sql'],
  ['0141_speech_transcription_policy_evidence.sql', '0148_speech_transcription_policy_evidence.sql'],
]

/**
 * 2026-12-16：下游自有迁移 0150～0153 与上游 0150～0153 撞号，重编号为 0183～0186（上游迁移止于 0182；
 * v2026.12.15-03 及更早版本中为 0150～0153）。
 */
export const renamedMigrations20261216: ReadonlyArray<readonly [string, string]> = [
  ['0150_knowledge_base_hierarchy.sql', '0183_knowledge_base_hierarchy.sql'],
  ['0151_skill_category_business_taxonomy.sql', '0184_skill_category_business_taxonomy.sql'],
  ['0152_skill_activation_sources.sql', '0185_skill_activation_sources.sql'],
  ['0153_knowledge_retrieval_observability.sql', '0186_knowledge_retrieval_observability.sql'],
]

export const renamedMigrations: ReadonlyArray<readonly [string, string]> = [
  ...renamedMigrations20261202,
  ...renamedMigrations20261216,
]

// 已发布的上游迁移缩窄了空间动态种类。原生产平台已经写入这些历史事件。
const upstreamWorkspaceActivityChecksums: Readonly<Record<string, string>> = {
  '0170_project_task_activity.sql': 'db8ff8b13355bf0a8416f72b76d54c1e6c96b0171c452e294b44d071e1ccf7e6',
  '0171_project_task_progress.sql': 'd89441748af72c75e38c20945c65b651e6d0c26dabe48e896101f861bb1c3910',
  '0195_group_auto_reply.sql': 'e2ceccbecd1c883605e0b318e9c1323b405ae5d658541ad2b0d1c3a54499108f',
}

function upgradeWorkspaceActivitySql(version: string, checksum: string, sql: string): string {
  if (upstreamWorkspaceActivityChecksums[version] !== checksum) return sql
  // 原文件与账本摘要保持不变，已安装的上游版本仍可读。仅在初次升级时扩展约束以保留原始活动。
  return sql.replace("  'brief_updated',", "  'discussion_posted', 'member_mentioned', 'run_completed', 'run_failed',\n  'brief_updated',")
}

export async function runMigrations(
  database: DatabaseClient,
  migrationsDirectory = resolve(import.meta.dirname, '../../../migrations'),
): Promise<AppliedMigration[]> {
  await database.begin(async (transaction) => {
    await transaction.unsafe('set local statement_timeout = 0; set local lock_timeout = 0')
    await transaction`select pg_advisory_xact_lock(${migrationLockKey})`
    await transaction.unsafe(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `)
    await transaction.unsafe('alter table schema_migrations add column if not exists checksum text')
    for (const [previous, current] of renamedMigrations) {
      await transaction`
        update schema_migrations set version = ${current}
         where version = ${previous}
           and not exists (select 1 from schema_migrations where version = ${current})
      `
    }
  })

  const files = (await readdir(migrationsDirectory))
    .filter((file) => migrationPattern.test(file))
    .sort()
  const results: AppliedMigration[] = []

  for (const version of files) {
    const sqlText = await readFile(resolve(migrationsDirectory, version), 'utf8')
    const checksum = migrationChecksum(sqlText)
    const [existing] = await database<{ checksum: string | null }[]>`
      select checksum from schema_migrations where version = ${version}
    `
    if (existing) {
      await verifyAppliedMigration(database, version, existing.checksum, checksum)
      results.push({ version, applied: false })
      continue
    }
    // AC-27：升级前置检查（例如 0022 依赖有效的 0013 个人空间基线）。失败时抛出并
    // 中止本次迁移，不写入 schema_migrations，杜绝「半升级」状态。
    const preflight = upgradePreflightChecks[version]
    if (preflight) await preflight(database)
    const applied = await database.begin(async (transaction) => {
      // 迁移可能长时间建索引或等待另一进程释放迁移锁：本事务不受连接池的语句/等锁超时限制。
      await transaction.unsafe('set local statement_timeout = 0; set local lock_timeout = 0')
      // Another process may have applied this version while we waited for the lock.
      await transaction`select pg_advisory_xact_lock(${migrationLockKey})`
      const [concurrent] = await transaction`select 1 from schema_migrations where version = ${version}`
      if (concurrent) return false
      await transaction.unsafe(upgradeWorkspaceActivitySql(version, checksum, sqlText))
      await transaction`insert into schema_migrations (version, checksum) values (${version}, ${checksum})`
      return true
    })
    results.push({ version, applied })
  }

  return results
}

/**
 * An applied migration must never change: the database already ran the old text.
 * Rows recorded before checksums existed are filled in once with the current text.
 */
async function verifyAppliedMigration(database: DatabaseClient, version: string, recorded: string | null, current: string) {
  if (recorded === null) {
    await database`update schema_migrations set checksum = ${current} where version = ${version} and checksum is null`
    return
  }
  if (recorded !== current) {
    throw stateConflict(`迁移 ${version} 已执行过，但文件内容已被修改。已执行的迁移不能修改，请恢复原文件并把变更写成新的迁移。`)
  }
}
