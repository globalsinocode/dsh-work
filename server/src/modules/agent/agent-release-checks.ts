import { tenantId } from '../../domain/tenant.ts'
import { capabilityFlagsFromSpec, type AgentCapabilityFlags } from '../../domain/agent-capabilities.ts'
import type { AgentMcpScope, AgentVersionStatus } from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { declaredCapabilityKeys, unapprovedForDeclared } from '../authorization/agent-capability-approvals.ts'
import { describeVisibility, isEmptyVisibility, readNormalizedVisibility, readOneVisibility } from '../authorization/resource-visibility.ts'
import type { PostgresSkillService } from '../skill/postgres-skill-service.ts'
import type { McpScopePort } from '../tool/postgres-mcp-connector-service.ts'
import { unavailableSkillTools } from '../runtime/builtin-tools.ts'
import { canonicalJson } from '../runtime/canonical-json.ts'
import { normalizeAgentMcpScope } from '../tool/agent-mcp-scope.ts'
import type { AgentSpec } from './agent-spec.ts'
import type { PostgresAgentService } from './postgres-agent-service.ts'

type Sql = DatabaseClient | DatabaseTransaction

export interface ReleaseCheck {
  id: 'audience' | 'capabilities' | 'principal' | 'dependencies' | 'authorization' | 'mcp' | 'cases'
  label: string
  passed: boolean
  detail: string
  /** 不阻断验证的提示，例如有能力在验证范围之外。 */
  warning?: string
}

/** 验证与发布需要的版本内容：能力开关按注册表从 agent_spec 读出。 */
export interface VersionShape extends AgentCapabilityFlags {
  id: string
  agentId: string
  version: string
  status: AgentVersionStatus
  skills: string[]
  examplePrompts: string[]
  mcpScope: AgentMcpScope | null
  agentSpec: AgentSpec
}

export async function loadVersion(sql: Sql, versionId: string): Promise<VersionShape | undefined> {
  const [row] = await sql<Omit<VersionShape, keyof AgentCapabilityFlags>[]>`
    select id, agent_id as "agentId", version, status, agent_spec #> '{capabilities,skills}' as skills,
           agent_spec #> '{catalog,examplePrompts}' as "examplePrompts", mcp_scope as "mcpScope", agent_spec as "agentSpec"
      from agent_versions where tenant_id = ${tenantId} and id = ${versionId}
  `
  return row ? { ...row, ...capabilityFlagsFromSpec(row.agentSpec.capabilities) } : undefined
}

/**
 * 两个版本的行为是否相同：只有员工端展示内容（catalog：欢迎语、示例问题）不同。
 * 名称与说明不算展示内容（推荐其他 AI 同事时会用到），仍需验证。
 */
export function sameBehavior(left: Pick<VersionShape, 'agentSpec' | 'mcpScope'>, right: Pick<VersionShape, 'agentSpec' | 'mcpScope'>) {
  const behavior = (version: Pick<VersionShape, 'agentSpec' | 'mcpScope'>) => {
    const { catalog: _catalog, metadata, ...rest } = version.agentSpec
    const { version: _version, ...identity } = metadata
    return canonicalJson({ ...rest, metadata: identity, mcpScope: normalizeAgentMcpScope(version.mcpScope) })
  }
  return behavior(left) === behavior(right)
}

/**
 * 验证前检查与发布复核共用的唯一实现：可见范围、能力授权、执行身份、Skill 依赖、能力所需工具、MCP 范围、验证案例。
 * 发布时在加锁的事务内传入事务连接调用。
 */
export async function evaluateReleaseChecks(
  deps: { agents: PostgresAgentService; skills?: PostgresSkillService; mcp?: McpScopePort },
  sql: Sql,
  agentId: string,
  version: VersionShape,
): Promise<ReleaseCheck[]> {
  const visibility = await readNormalizedVisibility(sql, 'agent', agentId)
  const principal = await deps.agents.getAgentExecutionPrincipal(agentId, sql)
  const missing = deps.skills ? await deps.skills.unpublishedReferences(version.skills) : []
  let authorizationError: string | undefined
  // 能力授权（RO-S3）：版本声明的能力须全部已批准；平台默认的“检索企业知识库”不阻断。
  const unapproved = await unapprovedForDeclared(sql, agentId, declaredCapabilityKeys(version))
  try {
    if (deps.skills && !missing.length) {
      const runtimeSkills = await deps.skills.resolveRuntimeSkills(version.skills)
      const problems = unavailableSkillTools(runtimeSkills.flatMap(skill => skill.tools), version)
      if (problems.length) authorizationError = `所选 Skill 需要的工具不可用：${problems.join('、')}`
    }
  } catch (error) {
    authorizationError = error instanceof Error ? error.message : String(error)
  }
  let mcpError: string | undefined
  if (version.mcpScope?.mode === 'selected') {
    try {
      if (!deps.mcp) throw new Error('MCP Connector 服务未接入')
      await deps.mcp.resolveConnections(version.mcpScope)
    } catch (error) {
      mcpError = error instanceof Error ? error.message : String(error)
    }
  }
  const examples = version.examplePrompts.filter(item => item.trim())
  const audienceError = isEmptyVisibility(visibility) ? '请选择谁能用这个 Agent' : undefined
  return [
    { id: 'audience', label: '可见范围', passed: !audienceError, detail: audienceError ?? describeVisibility(await readOneVisibility(sql, 'agent', agentId)) },
    {
      id: 'capabilities', label: '能力授权', passed: !unapproved.length,
      detail: unapproved.length ? `待批准：${unapproved.join('、')}` : '声明的能力都已批准',
    },
    {
      id: 'principal', label: '执行身份', passed: principal.status === 'active',
      detail: principal.status === 'active' ? '执行身份有效' : '执行身份已停用',
    },
    {
      id: 'dependencies', label: '能力依赖', passed: !missing.length,
      detail: missing.length ? `不可用：${missing.join('、')}` : '所有 Skill 均为可用的已发布版本',
    },
    {
      id: 'authorization', label: '能力所需工具', passed: !authorizationError,
      detail: authorizationError ?? '所选 Skill 需要的工具都可用',
    },
    {
      id: 'mcp', label: 'MCP 范围', passed: !mcpError,
      detail: mcpError ?? (version.mcpScope?.mode === 'none' || !version.mcpScope ? '不使用 MCP' : '可用；验证中不执行 MCP 调用'),
    },
    {
      id: 'cases', label: '验证案例', passed: examples.length > 0,
      detail: examples.length ? `${examples.length} 条示例问题` : '至少需要 1 条员工端示例问题',
    },
  ]
}

/** 未通过的检查拼成一句说明；没有则返回 undefined。 */
export function failedChecksMessage(checks: ReleaseCheck[], prefix: string): string | undefined {
  const failed = checks.filter(check => !check.passed)
  return failed.length ? `${prefix}：${failed.map(check => `${check.label}（${check.detail}）`).join('；')}` : undefined
}
