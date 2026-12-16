import { tenantId } from '../../domain/tenant.ts'
import { normalizeCapabilityFlags, capabilityFlagsFromSpec, type AgentCapabilityFlags } from '../../domain/agent-capabilities.ts'
import type postgres from 'postgres'

import type {
  AgentDefinition,
  AgentDraftConfiguration,
  AgentMcpScope,
  AgentVersionRecord,
  AgentVersionStatus,
  PublishStatus,
} from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { unavailableSkillTools } from '../runtime/builtin-tools.ts'
import { agentSpecFromConfiguration, assertAgentSpecContent, type AgentSpec } from './agent-spec.ts'
import { normalizeAgentMcpScope } from '../tool/agent-mcp-scope.ts'
import { RequestError, invalidRequest } from '../../domain/request-errors.ts'
import { describeVisibility, readVisibility } from '../authorization/resource-visibility.ts'

/**
 * Agent 与版本行的读取列、行映射和配置规范化：Agent 服务、验证服务与工作台查询共用。
 * 定义字段只从 agent_spec 读取；mcp_scope 是平台字段，仍为版本列。
 */

type Sql = DatabaseClient | DatabaseTransaction

const asJson = (value: unknown) => JSON.parse(JSON.stringify(value))

/** Agent 行：平台列 + 工作版本（有草稿时为草稿，否则为当前版本）的定义列；能力开关由 agent_spec 映射。 */
export interface AgentRow extends AgentCapabilityFlags {
  agentSpec: AgentSpec
  /** Status of the editable version row: a frozen candidate is no longer edited in place. */
  versionStatus: AgentVersionStatus
  /** Version the current pointer targets; null before the first publication. */
  activeVersion?: string | null
  id: string
  name: string
  description: string
  welcomeMessage: string
  owner: string
  department: string
  persistedStatus: PublishStatus
  activeVersionId: string | null
  draftVersionId: string | null
  versionId: string
  version: string
  systemPrompt: string
  /** Agent-level audience: roles that may ask this Agent for work. */
  /** 可见范围摘要（RO-S2），由 readAgentRows 填入。 */
  visibilityLabel?: string
  examplePrompts: string[]
  allowWorkspaceJoin: boolean
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  mcpScope: AgentMcpScope
  /** agents.revision：Agent 修改的乐观并发修订号。 */
  revision: number
  updatedAt: Date
}

export interface VersionRow extends AgentCapabilityFlags {
  id: string
  agentId: string
  agentSpec: AgentSpec
  version: string
  name: string
  description: string
  status: AgentVersionStatus
  createdAt: Date
  createdBy: string
  publishedAt: Date | null
  publishedBy: string | null
  sourceVersion: string | null
  summary: string
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  mcpScope: AgentMcpScope
}

export type NormalizedConfiguration = AgentDraftConfiguration & AgentCapabilityFlags

/** 版本定义列：各处读取共用，新增定义字段只改这里与 versionDefinitionValues。 */
export function versionDefinitionColumns(sql: Sql) {
  return sql`
    av.agent_spec #>> '{metadata,name}' as name,
    av.agent_spec #>> '{metadata,description}' as description,
    av.agent_spec #>> '{catalog,welcomeMessage}' as "welcomeMessage",
    av.agent_spec #> '{catalog,examplePrompts}' as "examplePrompts",
    av.agent_spec #>> '{instructions,body}' as "systemPrompt",
    (av.agent_spec #>> '{limits,maxOutputBytes}')::integer as "maxOutputBytes",
    (av.agent_spec #>> '{limits,maxToolCalls}')::integer as "maxToolCalls",
    (av.agent_spec #>> '{limits,timeoutSeconds}')::integer as "timeoutSeconds",
    av.agent_spec #> '{capabilities,skills}' as skills,
    av.mcp_scope as "mcpScope", av.agent_spec as "agentSpec"
  `
}

/** 由 agent_spec 补上能力开关（注册表遍历），供行映射与运行时装配使用。 */
export function withCapabilityFlags<Row extends { agentSpec: AgentSpec }>(row: Row): Row & AgentCapabilityFlags {
  return { ...row, ...capabilityFlagsFromSpec(row.agentSpec.capabilities) }
}

/** Agent 行查询：`filter` 以 `and …` 追加在租户条件之后，`tail` 追加排序或锁定子句。 */
export async function readAgentRows(sql: Sql, filter: postgres.Fragment, tail: postgres.Fragment): Promise<AgentRow[]> {
  const rows = await sql<Omit<AgentRow, keyof AgentCapabilityFlags>[]>`
    select a.id, ${versionDefinitionColumns(sql)},
           owner.display_name as owner, coalesce(owner.department_id, '未分配部门') as department,
           a.status as "persistedStatus", a.active_version_id as "activeVersionId",
           a.draft_version_id as "draftVersionId", av.id as "versionId", av.version,
           av.status as "versionStatus", active.version as "activeVersion",
           a.allow_workspace_join as "allowWorkspaceJoin",
           a.revision, a.updated_at as "updatedAt"
      from agents a
      join users owner on owner.tenant_id = a.tenant_id and owner.id = a.owner_user_id
      join agent_versions av on av.tenant_id = a.tenant_id
       and av.id = coalesce(a.draft_version_id, a.active_version_id)
      left join agent_versions active on active.tenant_id = a.tenant_id and active.id = a.active_version_id
     where a.tenant_id = ${tenantId} ${filter}
     ${tail}
  `
  const labels = await visibilityLabels(sql, rows.map(row => row.id))
  return rows.map(row => withCapabilityFlags({ ...row, visibilityLabel: labels.get(row.id) }))
}

/** Agent 可见范围的摘要文字（RO-S2）：全体员工、部门与人员；没有授权时为“未设置”。 */
export async function visibilityLabels(sql: Sql, agentIds: string[]): Promise<Map<string, string>> {
  const visibility = await readVisibility(sql, 'agent', agentIds)
  return new Map([...visibility.entries()].map(([id, value]) => [id,
    !value.all && !value.departments.length && !value.users.length ? '未设置' : describeVisibility(value)]))
}

/** 版本行：元数据 + 定义列。`filter` 以 `and …` 追加在租户条件之后。 */
export async function readVersionRows(sql: Sql, filter: postgres.Fragment): Promise<VersionRow[]> {
  const rows = await sql<Omit<VersionRow, keyof AgentCapabilityFlags>[]>`
    select av.id, av.agent_id as "agentId", av.version, av.status,
           av.created_at as "createdAt", creator.display_name as "createdBy",
           av.published_at as "publishedAt", publisher.display_name as "publishedBy",
           av.source_version as "sourceVersion", av.change_summary as summary,
           ${versionDefinitionColumns(sql)}
      from agent_versions av
      join users creator on creator.tenant_id = av.tenant_id and creator.id = av.created_by
      left join users publisher on publisher.tenant_id = av.tenant_id and publisher.id = av.published_by
     where av.tenant_id = ${tenantId} ${filter}
     order by av.created_at desc
  `
  return rows.map(withCapabilityFlags)
}

/** 写入版本定义的值：新建草稿与就地更新草稿共用。定义只存 agent_spec；mcp_scope 是平台字段，仍为版本列。 */
export function versionDefinitionValues(sql: Sql, configuration: NormalizedConfiguration, spec: AgentSpec) {
  return {
    mcp_scope: sql.json(asJson(configuration.mcpScope)),
    agent_spec: sql.json(asJson(spec)),
    change_summary: configuration.changeSummary,
  }
}

export function insertDraftVersion(transaction: DatabaseTransaction, input: {
  id: string; agentId: string; version: string; configuration: NormalizedConfiguration; spec: AgentSpec
  createdBy: string; sourceVersion: string | null
}) {
  const row = {
    id: input.id, tenant_id: tenantId, agent_id: input.agentId, version: input.version,
    ...versionDefinitionValues(transaction, input.configuration, input.spec),
    status: 'draft', created_by: input.createdBy, source_version: input.sourceVersion,
  }
  return transaction`insert into agent_versions ${transaction(row)}`
}

/**
 * 停用被丢下的候选版本：不是任何 Agent 的工作版本、也没有进行中或已完成验证的候选版本。
 * 内容仍不可变（触发器只允许 candidate → disabled 的状态变化），版本历史不再停留在“候选”。
 */
export function retireAbandonedCandidates(transaction: DatabaseTransaction, agentId: string) {
  return transaction`
    update agent_versions av set status = 'disabled'
     where av.tenant_id = ${tenantId} and av.agent_id = ${agentId} and av.status = 'candidate'
       and not exists (
         select 1 from agents a where a.tenant_id = av.tenant_id and a.id = av.agent_id and a.draft_version_id = av.id
       )
       and not exists (
         select 1 from agent_validations v
          where v.tenant_id = av.tenant_id and v.agent_version_id = av.id and v.status in ('running', 'completed')
       )
  `
}

export function normalizeConfiguration(
  input: AgentDraftConfiguration,
  owner: string,
  department: string,
): NormalizedConfiguration {
  const welcomeMessage = input.welcomeMessage.trim()
    || `你好，我是${input.name.trim() || '企业 Agent'}。${input.description.trim() || '我会协助你完成工作。'}`.slice(0, 120)
  return {
    ...input,
    name: input.name.trim(),
    description: input.description.trim(),
    owner,
    department,
    welcomeMessage,
    examplePrompts: unique(input.examplePrompts),
    systemPrompt: input.systemPrompt.trim(),
    ...(input.workInstructions !== undefined ? { workInstructions: input.workInstructions?.trim() ?? '' } : {}),
    skills: unique(input.skills),
    ...normalizeCapabilityFlags(input),
    mcpScope: normalizeAgentMcpScope(input.mcpScope),
    changeSummary: input.changeSummary.trim() || '更新 Agent 配置',
  }
}

export function assertConfiguration(input: NormalizedConfiguration) {
  if (!/^[a-z][a-z0-9-]{2,47}$/.test(input.id)) throw invalidRequest('Agent 标识格式不正确')
  // 定义字段与包入口共用同一规范化校验（AgentSpec 内容边界）。
  assertAgentSpecContent(agentSpecFromConfiguration(input, ''))
  // Drafts may start with no audience or business-data access. The release
  // gate requires an audience before the first trial; an Agent without data
  // grants is a basic Agent without platform business-data access.
  if (!input.examplePrompts.length) throw invalidRequest('必须配置至少一个示例问题')
}

export function toAgentDefinition(row: AgentRow): AgentDefinition {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    owner: row.owner,
    department: row.department,
    visibility: row.visibilityLabel ?? '未设置',
    allowWorkspaceJoin: row.allowWorkspaceJoin,
    // 管理状态优先于草稿外观：停用中的 Agent 即使有待发布草稿也显示「已停用」，
    // 否则停用被草稿掩盖且无法从列表重新启用。
    status: row.persistedStatus === 'disabled' ? 'disabled' : row.draftVersionId ? 'draft' : row.persistedStatus,
    version: row.version,
    activeVersion: row.activeVersion ?? null,
    pendingVersionStatus: row.draftVersionId && (row.versionStatus === 'draft' || row.versionStatus === 'candidate')
      ? row.versionStatus : null,
    welcomeMessage: row.welcomeMessage,
    examplePrompts: row.examplePrompts,
    systemPrompt: row.systemPrompt,
    workInstructions: row.agentSpec.workProcedures?.body ?? '',
    maxOutputBytes: row.maxOutputBytes,
    maxToolCalls: row.maxToolCalls,
    timeoutSeconds: row.timeoutSeconds,
    skills: row.skills,
    capabilities: normalizeCapabilityFlags(row),
    mcpScope: normalizeAgentMcpScope(row.mcpScope),
    updatedAt: row.updatedAt.toISOString(),
    revision: String(row.revision),
  }
}

export function toVersionRecord(row: VersionRow): AgentVersionRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    version: row.version,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    ...(row.publishedAt ? { publishedAt: row.publishedAt.toISOString() } : {}),
    ...(row.publishedBy ? { publishedBy: row.publishedBy } : {}),
    ...(row.sourceVersion ? { sourceVersion: row.sourceVersion } : {}),
    summary: row.summary,
    name: row.name,
    description: row.description,
    welcomeMessage: row.welcomeMessage,
    examplePrompts: row.examplePrompts,
    systemPrompt: row.systemPrompt,
    workInstructions: row.agentSpec.workProcedures?.body ?? '',
    maxOutputBytes: row.maxOutputBytes,
    maxToolCalls: row.maxToolCalls,
    timeoutSeconds: row.timeoutSeconds,
    skills: row.skills,
    capabilities: normalizeCapabilityFlags(row),
    mcpScope: normalizeAgentMcpScope(row.mcpScope),
  }
}

export function assertAgentMutationRevision(row: Pick<AgentRow, 'revision'>, expectedRevision?: string) {
  if (expectedRevision && String(row.revision) !== expectedRevision) {
    throw new RequestError(409, 'state_conflict', 'Agent 配置已变化（可能已被其他管理员或流程修改），请刷新后重新编辑')
  }
}

export function unique(values: string[]) {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))]
}

export function mergeSkillReferences(base: string[], additional: string[]) {
  const references = new Map<string, string>()
  for (const reference of [...base, ...additional]) {
    const normalized = reference.trim()
    const { id } = parseReference(normalized)
    references.set(id, normalized)
  }
  return [...references.values()]
}

function parseReference(reference: string) {
  const separator = reference.lastIndexOf('@')
  if (separator <= 0 || separator === reference.length - 1) {
    throw invalidRequest(`工具引用必须锁定版本：${reference}`)
  }
  return { id: reference.slice(0, separator), version: reference.slice(separator + 1) }
}

/**
 * 把合并后的 Skill 引用（同一 Skill 只留一个版本，会话选用优先）分成只由 AI 同事固定的与员工在会话中选用的。
 * 员工选用的引用即使 AI 同事也固定了，也归入选用。
 */
export function splitSkillReferences(merged: string[], additional: string[]) {
  const chosen = new Set(additional.map(reference => reference.trim()))
  return { pinnedOnly: merged.filter(reference => !chosen.has(reference)), selected: merged.filter(reference => chosen.has(reference)) }
}

/** 按 `id@version` 去重，保留首次出现的顺序。 */
export function uniqueSkills<T extends { id: string; version: string }>(skills: T[]): T[] {
  const seen = new Set<string>()
  return skills.filter(skill => {
    const key = `${skill.id}@${skill.version}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Skill（含依赖）需要的内置工具必须能由该 Agent 提供；保存校验与运行快照共用，运行快照传入已解析的结果。 */
export function assertSkillToolsAvailable(runtimeSkills: Array<{ tools: string[] }>, flags: AgentCapabilityFlags) {
  const problems = unavailableSkillTools(runtimeSkills.flatMap(skill => skill.tools), flags)
  if (problems.length) {
    throw authorizationDenied(`所选 Skill 需要的工具不可用：${problems.join('、')}`, { status: 422, code: 'invalid_request', suggestion: '按提示调整输入内容或文件后重新提交。' })
  }
}
