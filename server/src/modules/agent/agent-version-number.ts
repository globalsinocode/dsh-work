import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { stateConflict } from '../../domain/request-errors.ts'

/**
 * Agent 版本号规则（重构方案第 6 项，2026-12-04 确认方案 A）。
 *
 * 版本号固定为 `major.minor.patch` 三段非负整数；每开一个新版本只递增 minor、patch 归零，
 * 新版本号以该 Agent 现有最大版本号为基准（不是来源版本，避免回滚后再编辑撞号）。
 * 版本号的比较与递增只在本文件定义：TS 侧用 `compareAgentVersions` / `nextAgentVersion`，
 * SQL 侧排序用 `agentVersionOrderDesc`，两者按同一规则逐段按数值比较。
 */
export type AgentVersionNumber = readonly [major: number, minor: number, patch: number]

export function parseAgentVersion(version: string): AgentVersionNumber {
  const parts = version.split('.')
  if (parts.length !== 3 || !parts.every(part => /^\d+$/.test(part))) {
    throw stateConflict(`Agent 版本号格式无效：${version}`)
  }
  const [major, minor, patch] = parts.map(Number) as [number, number, number]
  return [major, minor, patch]
}

/** 逐段按数值比较；a 较新返回正数。 */
export function compareAgentVersions(a: string, b: string): number {
  const left = parseAgentVersion(a)
  const right = parseAgentVersion(b)
  for (let index = 0; index < 3; index += 1) {
    const difference = left[index]! - right[index]!
    if (difference) return difference
  }
  return 0
}

/** 现有版本中的最大值递增 minor；没有现有版本时以 `fallback` 为基准。 */
export function nextAgentVersion(existing: readonly string[], fallback: string): string {
  const latest = existing.reduce((max, version) => compareAgentVersions(version, max) > 0 ? version : max, fallback)
  const [major, minor] = parseAgentVersion(latest)
  return `${major}.${minor + 1}.0`
}

/** SQL 排序片段：按版本号从新到旧，与 `compareAgentVersions` 同一规则。`column` 可带表别名，如 `av.version`。 */
export function agentVersionOrderDesc(sql: DatabaseClient | DatabaseTransaction, column = 'version') {
  const identifier = sql(column)
  return sql`split_part(${identifier}, '.', 1)::integer desc,
             split_part(${identifier}, '.', 2)::integer desc,
             split_part(${identifier}, '.', 3)::integer desc`
}
