import { tenantId } from '../../domain/tenant.ts'
import { AGENT_CAPABILITIES } from '../../domain/agent-capabilities.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

type Sql = DatabaseClient | DatabaseTransaction

/** 平台默认能力：未批准时只是不检索，不阻断执行。 */
export const KNOWLEDGE_CAPABILITY = 'knowledge'

export type AgentCapabilityKind = 'skill' | 'mcp' | 'switch' | 'knowledge'

/** 权限分区中的一项能力（RO6，RO-S3）。 */
export interface AgentCapabilityItem {
  key: string
  kind: AgentCapabilityKind
  label: string
  approved: boolean
  /** 平台默认能力：未批准只是不装配，不阻断验证与执行。 */
  platformDefault: boolean
}

interface VersionCapabilities {
  agentSpec: { capabilities?: object } | null
  mcpScope: { mode?: string; connectorIds?: unknown } | null
}

const switchKeys = new Set<string>(AGENT_CAPABILITIES.map(capability => capability.key))

/** 版本声明的能力键（不含平台默认能力）。 */
export function declaredCapabilityKeys(version: VersionCapabilities): string[] {
  const capabilities = (version.agentSpec?.capabilities ?? {}) as Record<string, unknown>
  const keys = new Set<string>()
  const skills = Array.isArray(capabilities.skills) ? capabilities.skills : []
  for (const reference of skills) {
    if (typeof reference === 'string' && reference.trim()) keys.add(`skill:${reference.split('@')[0]}`)
  }
  if (version.mcpScope?.mode === 'selected' && Array.isArray(version.mcpScope.connectorIds)) {
    for (const id of version.mcpScope.connectorIds) if (typeof id === 'string' && id) keys.add(`mcp:${id}`)
  }
  for (const [key, value] of Object.entries(capabilities)) {
    if (switchKeys.has(key) && value === true) keys.add(`switch:${key}`)
  }
  return [...keys].sort()
}

export function capabilityKind(key: string): AgentCapabilityKind {
  if (key === KNOWLEDGE_CAPABILITY) return 'knowledge'
  return key.slice(0, key.indexOf(':')) as AgentCapabilityKind
}

export function capabilityRef(key: string) {
  return key.slice(key.indexOf(':') + 1)
}

export async function approvedCapabilityKeys(sql: Sql, agentId: string): Promise<string[]> {
  const rows = await sql<{ key: string }[]>`
    select capability_key as key from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id = ${agentId}
     order by capability_key
  `
  return rows.map(row => row.key)
}

/** 当前版本与工作草稿声明的能力，加上平台默认能力。 */
export async function agentDeclaredCapabilityKeys(sql: Sql, agentId: string): Promise<string[]> {
  const versions = await sql<VersionCapabilities[]>`
    select av.agent_spec as "agentSpec", av.mcp_scope as "mcpScope"
      from agent_versions av
      join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
     where av.tenant_id = ${tenantId} and av.agent_id = ${agentId}
       and (av.id = a.active_version_id or av.id = a.draft_version_id)
  `
  return [...new Set(versions.flatMap(declaredCapabilityKeys))].sort()
}

/** 权限分区的能力清单：声明的能力在前，最后是平台默认的“检索企业知识库”。 */
export async function listAgentCapabilities(sql: Sql, agentId: string): Promise<AgentCapabilityItem[]> {
  const declared = await agentDeclaredCapabilityKeys(sql, agentId)
  const approved = new Set(await approvedCapabilityKeys(sql, agentId))
  const labels = await capabilityLabels(sql, declared)
  return [
    ...declared.map(key => ({
      key, kind: capabilityKind(key), label: labels.get(key) ?? key, approved: approved.has(key), platformDefault: false,
    })),
    {
      key: KNOWLEDGE_CAPABILITY, kind: 'knowledge' as const, label: '检索企业知识库',
      approved: approved.has(KNOWLEDGE_CAPABILITY), platformDefault: true,
    },
  ]
}

/** 某个版本声明而 Agent 未批准的能力名称；为空表示可执行。 */
export async function unapprovedCapabilityLabels(sql: Sql, agentVersionId: string): Promise<string[]> {
  const [version] = await sql<(VersionCapabilities & { agentId: string })[]>`
    select agent_id as "agentId", agent_spec as "agentSpec", mcp_scope as "mcpScope"
      from agent_versions where tenant_id = ${tenantId} and id = ${agentVersionId}
  `
  if (!version) return []
  return unapprovedForDeclared(sql, version.agentId, declaredCapabilityKeys(version))
}

export async function unapprovedForDeclared(sql: Sql, agentId: string, declared: string[]): Promise<string[]> {
  if (!declared.length) return []
  const approved = new Set(await approvedCapabilityKeys(sql, agentId))
  const missing = declared.filter(key => !approved.has(key))
  if (!missing.length) return []
  const labels = await capabilityLabels(sql, missing)
  return missing.map(key => labels.get(key) ?? key)
}

/** Agent 版本所属 Agent 是否已批准“检索企业知识库”。 */
export function knowledgeApprovedSql(sql: Sql, agentVersionId: string) {
  return sql`
    exists (
      select 1 from agent_versions av
        join agent_capability_approvals aca on aca.tenant_id = av.tenant_id and aca.agent_id = av.agent_id
         and aca.capability_key = ${KNOWLEDGE_CAPABILITY}
       where av.tenant_id = ${tenantId} and av.id = ${agentVersionId}
    )
  `
}

export async function capabilityLabelsForKeys(sql: Sql, keys: string[]): Promise<Map<string, string>> {
  return capabilityLabels(sql, keys)
}

async function capabilityLabels(sql: Sql, keys: string[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>()
  const skillIds = keys.filter(key => key.startsWith('skill:')).map(capabilityRef)
  const connectorIds = keys.filter(key => key.startsWith('mcp:')).map(capabilityRef)
  if (skillIds.length) {
    const rows = await sql<{ id: string; name: string }[]>`
      select id, name from skills where tenant_id = ${tenantId} and id = any(${skillIds})
    `
    for (const row of rows) labels.set(`skill:${row.id}`, `${row.name}（Skill）`)
  }
  if (connectorIds.length) {
    const rows = await sql<{ id: string; name: string }[]>`
      select id, name from connectors where tenant_id = ${tenantId} and id = any(${connectorIds})
    `
    for (const row of rows) labels.set(`mcp:${row.id}`, `${row.name}（MCP）`)
  }
  for (const capability of AGENT_CAPABILITIES) labels.set(`switch:${capability.key}`, capability.label)
  for (const key of keys) {
    if (labels.has(key)) continue
    if (key.startsWith('skill:')) labels.set(key, `${capabilityRef(key)}（Skill）`)
    else if (key.startsWith('mcp:')) labels.set(key, `${capabilityRef(key)}（MCP）`)
  }
  return labels
}

/** 用新的批准集合替换旧集合；返回新增与撤销的键。 */
export async function replaceCapabilityApprovals(
  transaction: DatabaseTransaction,
  agentId: string,
  keys: string[],
  actorId: string,
): Promise<{ added: string[]; removed: string[] }> {
  const current = await approvedCapabilityKeys(transaction, agentId)
  const added = keys.filter(key => !current.includes(key))
  const removed = current.filter(key => !keys.includes(key))
  if (removed.length) {
    await transaction`
      delete from agent_capability_approvals
       where tenant_id = ${tenantId} and agent_id = ${agentId} and capability_key = any(${removed})
    `
  }
  if (added.length) {
    await transaction`
      insert into agent_capability_approvals ${transaction(added.map(key => ({
        tenant_id: tenantId, agent_id: agentId, capability_key: key, approved_by: actorId,
      })))}
      on conflict do nothing
    `
  }
  return { added, removed }
}
