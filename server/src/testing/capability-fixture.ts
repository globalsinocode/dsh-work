import { tenantId } from '../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../infrastructure/postgres/database.ts'
import { KNOWLEDGE_CAPABILITY, agentDeclaredCapabilityKeys, declaredCapabilityKeys } from '../modules/authorization/agent-capability-approvals.ts'

type Sql = DatabaseClient | DatabaseTransaction

/**
 * 测试夹具（RO-S3）：批准 Agent 当前版本与工作草稿声明的全部能力，以及“检索企业知识库”，
 * 相当于管理员在“权限”中点了「全部批准」。不传 agentId 时处理租户内全部 Agent。
 */
export async function approveAgentCapabilities(sql: Sql, agentId?: string, options: { knowledge?: boolean } = {}) {
  const agents = agentId ? [agentId] : (await sql<{ id: string }[]>`
    select id from agents where tenant_id = ${tenantId}
  `).map(row => row.id)
  for (const id of agents) {
    const keys = await agentDeclaredCapabilityKeys(sql, id)
    if (options.knowledge ?? true) keys.push(KNOWLEDGE_CAPABILITY)
    if (!keys.length) continue
    await sql`
      insert into agent_capability_approvals ${sql(keys.map(key => ({
        tenant_id: tenantId, agent_id: id, capability_key: key, approved_by: null,
      })))}
      on conflict do nothing
    `
  }
}

/** 撤销 Agent 的一项批准（模拟管理员在“权限”中取消勾选），并推进执行身份的授权版本。 */
export async function revokeAgentCapability(sql: Sql, agentId: string, key: string) {
  await sql`
    delete from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id = ${agentId} and capability_key = ${key}
  `
  await sql`
    update execution_principals set authorization_version = authorization_version + 1, updated_at = now()
     where tenant_id = ${tenantId} and kind = 'agent' and agent_id = ${agentId}
  `
}

/** 批准某个 Agent 版本声明的全部能力与“检索企业知识库”（直接写入版本的测试夹具用）。 */
export async function approveVersionCapabilities(sql: Sql, versionId: string) {
  const [version] = await sql<{ agentId: string; agentSpec: { capabilities?: object } | null; mcpScope: { mode?: string; connectorIds?: unknown } | null }[]>`
    select agent_id as "agentId", agent_spec as "agentSpec", mcp_scope as "mcpScope"
      from agent_versions where tenant_id = ${tenantId} and id = ${versionId}
  `
  if (!version) throw new Error(`Agent 版本不存在：${versionId}`)
  const keys = [...declaredCapabilityKeys(version), KNOWLEDGE_CAPABILITY]
  await sql`
    insert into agent_capability_approvals ${sql(keys.map(key => ({
      tenant_id: tenantId, agent_id: version.agentId, capability_key: key, approved_by: null,
    })))}
    on conflict do nothing
  `
}
