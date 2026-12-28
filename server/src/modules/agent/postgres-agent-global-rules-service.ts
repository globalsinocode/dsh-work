import { randomUUID } from 'node:crypto'

import {
  assertGlobalRuleLimits,
  normalizeRuleContent,
  normalizeRuleName,
  platformRulesSha256,
  type AgentGlobalRule,
  type GlobalRuleWarning,
  type PlatformRules,
} from '../../domain/agent-global-rules.ts'
import { isAuthorizationDenial } from '../../domain/authorization-errors.ts'
import { RequestError, accessDenied, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { requireAdminModuleActor, requirePlatformAdminOnly } from '../authorization/admin-actor.ts'

const PLATFORM_ADMIN_ONLY = '全局规则只有平台管理员可以修改'

interface RuleRow {
  id: string
  name: string
  content: string
  enabled: boolean
}

/** 保存前的内容检查（GR9）：密钥拒绝保存，个人信息与企业词表只提示。 */
export type GlobalRuleInspector = (text: string) => Promise<{ secret: boolean; warnings: GlobalRuleWarning[] }>

/**
 * 全局规则（docs/design/global-rules-plan.md）：查看按 Agent 模块查看权限，修改只认平台管理员（GR2）。
 * 每次修改在同一事务内先锁修订号，再核对上限、写入并审计；审计不记正文。
 */
export class PostgresAgentGlobalRulesService {
  private readonly database: DatabaseClient
  private readonly inspect: GlobalRuleInspector

  constructor(database: DatabaseClient, inspect: GlobalRuleInspector) {
    this.database = database
    this.inspect = inspect
  }

  async list(actorId: string): Promise<AgentGlobalRule[]> {
    await denyAsAccess(requireAdminModuleActor(this.database, actorId, 'agent', 'read'))
    const rows = await this.database<(RuleRow & { updatedByName: string | null; updatedAt: Date })[]>`
      select r.id, r.name, r.content, r.enabled, u.display_name as "updatedByName", r.updated_at as "updatedAt"
        from agent_global_rules r
        left join users u on u.tenant_id = r.tenant_id and u.id = r.updated_by
       where r.tenant_id = ${tenantId}
       order by r.position, r.id
    `
    return rows.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
  }

  /** 当前管理员能否修改（只用于页面显示按钮；修改时服务层仍复核）。 */
  async canEdit(actorId: string): Promise<boolean> {
    return requirePlatformAdminOnly(this.database, actorId).then(() => true, error => {
      if (isAuthorizationDenial(error)) return false
      throw error
    })
  }

  /** 执行侧：已启用规则按顺序的快照，不经权限判定。一条语句读取，修订号与内容总是同一时刻的。 */
  async snapshot(): Promise<PlatformRules | null> {
    const rows = await this.database<{ id: string; content: string; revision: number }[]>`
      select r.id, r.content, v.revision
        from agent_global_rules r
        join agent_global_rules_revisions v on v.tenant_id = r.tenant_id
       where r.tenant_id = ${tenantId} and r.enabled
       order by r.position, r.id
    `
    if (!rows.length) return null
    const items = rows.map(({ id, content }) => ({ id, content }))
    return { revision: rows[0]!.revision, sha256: platformRulesSha256(items), items }
  }

  async create(input: { name: unknown; content: unknown }, actorId: string, traceId: string): Promise<{ id: string; warnings: GlobalRuleWarning[] }> {
    await this.requireEditor(this.database, actorId)
    const name = normalizeRuleName(input.name)
    const content = normalizeRuleContent(input.content)
    const warnings = await this.check(name, content)
    const id = `agent-rule-${randomUUID()}`
    await this.change(actorId, async (sql, rules, revision) => {
      assertGlobalRuleLimits([...rules, { content, enabled: true }])
      await sql`
        insert into agent_global_rules (tenant_id, id, name, content, enabled, position, created_by, updated_by)
        select ${tenantId}, ${id}, ${name}, ${content}, true, coalesce(max(position), 0) + 1, ${actorId}, ${actorId}
          from agent_global_rules where tenant_id = ${tenantId}
      `
      await audit(sql, actorId, traceId, 'create', id, { name, enabled: true, revision, content_sha256: digest(id, content) })
    })
    return { id, warnings }
  }

  async update(id: string, input: { name?: unknown; content?: unknown; enabled?: unknown }, actorId: string, traceId: string): Promise<{ id: string; warnings: GlobalRuleWarning[] }> {
    await this.requireEditor(this.database, actorId)
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalidRequest('启用状态无效')
    const name = input.name === undefined ? undefined : normalizeRuleName(input.name)
    const content = input.content === undefined ? undefined : normalizeRuleContent(input.content)
    if (name === undefined && content === undefined && input.enabled === undefined) throw invalidRequest('没有要修改的内容')
    const warnings = name === undefined && content === undefined ? [] : await this.check(name ?? '', content ?? '')
    await this.change(actorId, async (sql, rules, revision) => {
      const before = rules.find(rule => rule.id === id)
      if (!before) throw notFound('规则不存在或已被删除')
      const after: RuleRow = { id, name: name ?? before.name, content: content ?? before.content, enabled: (input.enabled as boolean | undefined) ?? before.enabled }
      assertGlobalRuleLimits(rules.map(rule => rule.id === id ? after : rule))
      await sql`
        update agent_global_rules set name = ${after.name}, content = ${after.content}, enabled = ${after.enabled}, updated_by = ${actorId}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${id}
      `
      const action = name === undefined && content === undefined ? (after.enabled ? 'enable' : 'disable') : 'update'
      await audit(sql, actorId, traceId, action, id, { name: after.name, enabled: after.enabled, revision, content_sha256: digest(id, after.content) })
    })
    return { id, warnings }
  }

  async remove(id: string, actorId: string, traceId: string): Promise<void> {
    await this.change(actorId, async (sql, rules, revision) => {
      const before = rules.find(rule => rule.id === id)
      if (!before) throw notFound('规则不存在或已被删除')
      await sql`delete from agent_global_rules where tenant_id = ${tenantId} and id = ${id}`
      await audit(sql, actorId, traceId, 'delete', id, { name: before.name, revision, content_sha256: digest(id, before.content) })
    })
  }

  /** `ids`：全部规则的新顺序；与当前规则不一致（别人刚增删）时拒绝。 */
  async reorder(ids: unknown, actorId: string, traceId: string): Promise<void> {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') || new Set(ids).size !== ids.length) throw invalidRequest('规则顺序无效')
    await this.change(actorId, async (sql, rules, revision) => {
      if (ids.length !== rules.length || !rules.every(rule => ids.includes(rule.id))) throw stateConflict('规则刚被其他管理员修改，请刷新后重新排序')
      await sql`
        update agent_global_rules r set position = o.position
          from unnest(${ids as string[]}::text[]) with ordinality as o(id, position)
         where r.tenant_id = ${tenantId} and r.id = o.id
      `
      await audit(sql, actorId, traceId, 'reorder', tenantId, { rule_ids: ids, revision })
    })
  }

  private async change(actorId: string, apply: (sql: DatabaseTransaction, rules: RuleRow[], revision: number) => Promise<void>): Promise<void> {
    await this.database.begin(async sql => {
      await this.requireEditor(sql, actorId)
      const [row] = await sql<{ revision: number }[]>`
        insert into agent_global_rules_revisions as v (tenant_id, revision) values (${tenantId}, 1)
        on conflict (tenant_id) do update set revision = v.revision + 1
        returning revision
      `
      const rules = await sql<RuleRow[]>`
        select id, name, content, enabled from agent_global_rules where tenant_id = ${tenantId} order by position, id
      `
      await apply(sql, [...rules], row!.revision)
    })
  }

  private requireEditor(sql: DatabaseClient | DatabaseTransaction, actorId: string) {
    return denyAsAccess(requirePlatformAdminOnly(sql, actorId, PLATFORM_ADMIN_ONLY))
  }

  /** 名称会写进审计，与内容一起查。 */
  private async check(name: string, content: string): Promise<GlobalRuleWarning[]> {
    const result = await this.inspect(`${name}\n${content}`)
    if (result.secret) throw new RequestError(422, 'DATA_POLICY_BLOCKED', '规则含有密钥，不能保存', '删除密钥后重新保存。')
    return result.warnings
  }
}

function digest(id: string, content: string): string {
  return platformRulesSha256([{ id, content }])
}

async function audit(sql: DatabaseTransaction, actorId: string, traceId: string, action: string, objectId: string, context: Record<string, unknown>) {
  await sql`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values (${`audit-${randomUUID()}`}, ${tenantId}, 'user', ${actorId}, ${`agent.global_rule.${action}`}, 'agent_global_rule', ${objectId}, 'success', ${traceId}, ${sql.json(context as never)})
  `
}

async function denyAsAccess<T>(check: Promise<T>): Promise<T> {
  return check.catch(error => {
    throw isAuthorizationDenial(error) ? accessDenied(error instanceof Error ? error.message : '无权执行该操作') : error
  })
}
