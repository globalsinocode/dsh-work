import { LOCAL_PERMISSIONS } from '../identity/types.ts'
import { tenantId } from '../../domain/tenant.ts'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { loadGrantCeiling, requireAdminModuleActor } from '../authorization/admin-actor.ts'
import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { RequestError, invalidRequest, notFound } from '../../domain/request-errors.ts'
import { appendAgentAudit } from './agent-audit.ts'
import type { ResourceVisibility } from '../../domain/types.ts'
import { isVisibleToUser, normalizeVisibility, readNormalizedVisibility, readOneVisibility, replaceVisibility, visibilityDiff, visibilityWidened } from '../authorization/resource-visibility.ts'
import {
  KNOWLEDGE_CAPABILITY, approvedCapabilityKeys, capabilityRef, listAgentCapabilities, replaceCapabilityApprovals,
  type AgentCapabilityItem,
} from '../authorization/agent-capability-approvals.ts'

const MAX_ENTRIES = 100

/**
 * Agent 的权限（RO-S2、RO-S3）：谁能用它（可见范围）、它能用哪些能力（能力批准）。
 * 都属于 Agent 而非版本，修改立即生效，不触发重新验证。
 */
export interface AgentAccess {
  agentId: string
  /** Optimistic concurrency token of the whole access setting (agents.access_revision). */
  revision: number
  principalId: string
  principalStatus: 'active' | 'disabled'
  /** 谁能用它（RO-S2）：全体员工，或部门与人员。 */
  visibility: ResourceVisibility
  /** 它能用哪些能力（RO-S3）：当前版本与工作草稿声明的能力，加上平台默认能力。 */
  capabilities: AgentCapabilityItem[]
  routines: Array<{
    id: string; name: string; status: string; schedule: Record<string, unknown>
    recipientUserId: string; recipientName: string
  }>
}

export interface UpdateAgentAccessInput {
  agentId: string
  actor: string
  expectedRevision: number
  visibility: unknown
  /** 批准的能力键；只覆盖清单中列出的能力，不传时保留现有批准。 */
  approvedCapabilities?: unknown
  principalStatus?: 'active' | 'disabled'
}

export class PostgresAgentAccessService {
  private readonly database: DatabaseClient

  constructor(database: DatabaseClient) {
    this.database = database
  }

  async getAccess(agentId: string): Promise<AgentAccess> {
    const [row] = await this.database<{
      agentId: string; principalId: string; principalStatus: 'active' | 'disabled'; revision: number
    }[]>`
      select a.id as "agentId",
             ep.id as "principalId", ep.status as "principalStatus", a.access_revision as revision
        from agents a
        join execution_principals ep on ep.tenant_id = a.tenant_id and ep.kind = 'agent' and ep.agent_id = a.id
       where a.tenant_id = ${tenantId} and a.id = ${agentId}
    `
    if (!row) throw notFound(`Agent 不存在：${agentId}`)
    const routines = await this.database<AgentAccess['routines']>`
      select r.id, r.name, r.status, r.schedule, r.recipient_user_id as "recipientUserId",
             u.display_name as "recipientName"
        from agent_routines r
        join users u on u.tenant_id = r.tenant_id and u.id = r.recipient_user_id
       where r.tenant_id = ${tenantId} and r.agent_id = ${agentId} and r.status <> 'disabled'
       order by r.created_at
    `
    return {
      agentId: row.agentId,
      revision: row.revision,
      principalId: row.principalId,
      principalStatus: row.principalStatus,
      visibility: await readOneVisibility(this.database, 'agent', row.agentId),
      capabilities: await listAgentCapabilities(this.database, row.agentId),
      routines,
    }
  }

  async updateAccess(input: UpdateAgentAccessInput): Promise<AgentAccess> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'agent', 'write')
    const visibility = await normalizeVisibility(this.database, input.visibility, 'Agent 可见范围')
    const requested = input.approvedCapabilities === undefined ? undefined : readList(input.approvedCapabilities, '能力批准')
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw invalidRequest('缺少权限修订号，请刷新后重试')
    }
    if (input.principalStatus !== undefined && !['active', 'disabled'].includes(input.principalStatus)) {
      throw invalidRequest('执行身份状态无效')
    }
    await this.database.begin(async transaction => {
      const [principal] = await transaction<{ id: string; status: 'active' | 'disabled'; revision: number }[]>`
        select ep.id, ep.status, a.access_revision as revision
          from execution_principals ep
          join agents a on a.tenant_id = ep.tenant_id and a.id = ep.agent_id
         where ep.tenant_id = ${tenantId} and ep.kind = 'agent' and ep.agent_id = ${input.agentId}
         for update of ep, a
      `
      if (!principal) throw notFound(`Agent 不存在：${input.agentId}`)
      if (principal.revision !== input.expectedRevision) {
        throw new RequestError(409, 'AGENT_ACCESS_REVISION_CONFLICT', 'Agent 权限已被修改，请刷新后重试')
      }
      const current = await approvedCapabilityKeys(transaction, input.agentId)
      let approved = current
      if (requested) {
        const listed = (await listAgentCapabilities(transaction, input.agentId)).map(item => item.key)
        const unknown = requested.filter(key => !listed.includes(key))
        if (unknown.length) throw invalidRequest(`能力批准包含当前版本未声明的能力：${unknown.join('、')}`)
        // 只覆盖清单中列出的能力；旧版本声明过的批准保留，回滚后仍然有效。
        approved = [...new Set([...current.filter(key => !listed.includes(key)), ...requested])].sort()
      }
      const currentVisibility = await readNormalizedVisibility(transaction, 'agent', input.agentId)
      const status = input.principalStatus ?? principal.status
      const added = approved.filter(key => !current.includes(key))
      // 授出不超过自身：新增的批准逐项复核；扩大可见范围或重新启用执行身份时复核全部批准。只收窄不受限制。
      const reopened = visibilityWidened(currentVisibility, visibility) || (principal.status === 'disabled' && status === 'active')
      await assertCapabilitiesWithinActor(transaction, actor.id, reopened ? approved : added)
      await transaction`
        update agents set access_revision = access_revision + 1, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.agentId}
      `
      await replaceVisibility(transaction, 'agent', input.agentId, visibility, actor.id)
      const capabilities = await replaceCapabilityApprovals(transaction, input.agentId, approved, actor.id)
      // 撤销批准或改变执行身份状态时推进授权版本，排队与执行中的 Attempt 在执行前复核。
      if (status !== principal.status || capabilities.removed.length) {
        await transaction`
          update execution_principals
             set status = ${status}, authorization_version = authorization_version + 1, updated_at = now()
           where tenant_id = ${tenantId} and id = ${principal.id}
        `
      }
      const changes = {
        visibility: visibilityDiff(currentVisibility, visibility),
        capabilities,
        ...(status !== principal.status ? { principalStatus: { from: principal.status, to: status } } : {}),
      }
      await appendAgentAudit(transaction, {
        actorId: actor.id, action: 'agent.access.update', agentId: input.agentId,
        detail: '更新权限', context: changes,
      })
    })
    return this.getAccess(input.agentId)
  }
}

/**
 * 授出不超过自身（功能规则第 8、13 节）：非平台管理员只能批准自己也能使用的能力。
 * Skill 须在操作人的可见范围内；“检索企业知识库”须操作人自己能检索（有员工端准入，RO-S5b）。平台管理员不受约束。
 * 返回操作人可以批准的那部分能力键。
 */
export async function grantableCapabilityKeys(
  sql: DatabaseClient | DatabaseTransaction,
  actorId: string,
  keys: string[],
): Promise<string[]> {
  if (!keys.length) return []
  const ceiling = await loadGrantCeiling(sql, actorId)
  if (ceiling.platformAdmin) return [...keys]
  const allowed: string[] = []
  for (const key of keys) {
    if (key.startsWith('skill:') && !await isVisibleToUser(sql, 'skill', capabilityRef(key), actorId)) continue
    if (key === KNOWLEDGE_CAPABILITY && !ceiling.permissions.includes(LOCAL_PERMISSIONS.workbenchUse)) continue
    allowed.push(key)
  }
  return allowed
}

export async function assertCapabilitiesWithinActor(
  sql: DatabaseClient | DatabaseTransaction,
  actorId: string,
  keys: string[],
) {
  const allowed = new Set(await grantableCapabilityKeys(sql, actorId, keys))
  const denied = keys.find(key => !allowed.has(key))
  if (!denied) return
  throw authorizationDenied(denied === KNOWLEDGE_CAPABILITY ? '不能批准自己不可用的企业知识库检索' : '不能批准自己不可用的 Skill')
}

/**
 * 开启即批准（RO6，2026-12-08 修订）：编辑人保存草稿时，本次新开启的能力中自己也能使用的直接批准；
 * 自己无权使用的保持待批准，由平台管理员在能力页批准。只新增批准、不撤销，写 `agent.access.auto_approve` 审计。
 */
export async function autoApproveCapabilities(
  transaction: DatabaseTransaction,
  agentId: string,
  actorId: string,
  keys: string[],
): Promise<string[]> {
  if (!keys.length) return []
  const current = new Set(await approvedCapabilityKeys(transaction, agentId))
  const missing = keys.filter(key => !current.has(key))
  const added = (await grantableCapabilityKeys(transaction, actorId, missing)).sort()
  if (!added.length) return []
  await replaceCapabilityApprovals(transaction, agentId, [...current, ...added].sort(), actorId)
  // 批准集合变了：推进权限修订，已打开的权限或能力页按旧修订保存时返回冲突，不会把刚批准的能力当作撤销。
  await transaction`
    update agents set access_revision = access_revision + 1, updated_at = now()
     where tenant_id = ${tenantId} and id = ${agentId}
  `
  await appendAgentAudit(transaction, {
    actorId, action: 'agent.access.auto_approve', agentId, detail: '开启即批准', context: { added },
  })
  return added
}

/** Agent 已批准的全部能力（用于主动任务接收人、发布与启用等开放 Agent 能力的操作复核）。 */
export async function assertAgentCapabilityWithinActor(sql: DatabaseClient | DatabaseTransaction, actorId: string, agentId: string) {
  const [row] = await sql<{ id: string }[]>`
    select id from agents where tenant_id = ${tenantId} and id = ${agentId}
  `
  if (!row) throw notFound(`Agent 不存在：${agentId}`)
  await assertCapabilitiesWithinActor(sql, actorId, await approvedCapabilityKeys(sql, agentId))
}

function readList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES
    || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 128)) {
    throw invalidRequest(`${label}参数无效`)
  }
  return [...new Set(value.map(item => (item as string).trim()))].sort()
}
