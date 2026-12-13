import { tenantId } from '../../domain/tenant.ts'
import type { AgentCapabilityField } from '../../domain/agent-capabilities.ts'
import type { AgentVersionStatus } from '../../domain/types.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { PostgresSkillService, RuntimeSkillConfiguration } from '../skill/postgres-skill-service.ts'
import type { CoveringSkill } from '../skill/builtin-skills.ts'
import type { McpScopePort } from '../tool/postgres-mcp-connector-service.ts'
import { agentBuiltinToolNames, parseBuiltinToolReference } from '../runtime/builtin-tools.ts'
import type { McpConnectionSnapshot, RuntimeManifest } from '../runtime/runtime-types.ts'
import { normalizeAgentMcpScope } from '../tool/agent-mcp-scope.ts'
import { assembleAgentInstructions, type AgentSpec } from './agent-spec.ts'
import { dependencyUnavailable, notFound } from '../../domain/request-errors.ts'
import {
  assertSkillToolsAvailable, mergeSkillReferences, splitSkillReferences, unique, uniqueSkills,
  versionDefinitionColumns, withCapabilityFlags, type VersionRow,
} from './agent-rows.ts'

/**
 * 真实 Agent 的工具审批模式固定为 `never`，不是 Agent 配置项。
 * 持久化等待已于 2026-11-23 移出 PF-07：外部应用写入以所用凭据的权限为准，需要按员工判断写入的应用改用员工个人授权，
 * 当前没有需要人工审批的业务动作（见 docs/development/agent-platform-capabilities.v2.json 的 `removed`）。
 * 出现需要人工审批的业务动作时重新设计，并作为新能力进入门禁。
 */
export const AGENT_APPROVAL_MODE = 'never' as const

export interface RuntimeAgentSnapshot {
  versionId: string
  /** 用于装配某个 Agent 专用的平台内置 Skill。 */
  agentId?: string
  /** Identity supplied by the platform directory, never the governance owner. */
  principalId?: string
  principalAuthorizationVersion?: number
  modelRequirements: AgentSpec['model']['requirements']
  systemPrompt: string
  skills: string[]
  skillInstructions: RuntimeSkillConfiguration[]
  /** 本次全部 Skill（含依赖）及其“覆盖内置场景”（只有 Agent 固定与会话选择的 Skill 有），派发时据此去掉被覆盖或同名的平台内置 Skill。 */
  coveringSkills: CoveringSkill[]
  /** Agent 固定引用、但执行镜像缺少其 Python 依赖而本次不装配的 Skill（2026-11-04 依赖登记）。 */
  unavailableSkills?: Array<{ reference: string; name: string; missing: string[] }>
  /** 本 Agent 装配的内置工具名称（注册表默认工具、开启的联网搜索、Skill 需要的 Python 执行）。 */
  runtimeTools: string[]
  /** Agent 版本是否开启项目任务管理；实际工具由派发时按运行场景装配。 */
  projectTasksEnabled: boolean
  /** Agent 版本是否可推荐其他 AI 同事；实际工具由派发时按运行场景装配。 */
  agentRecommendationEnabled: boolean
  /** Agent 版本是否可创建 Skill（功能规则 5.6）；实际工具由派发时按运行场景装配。 */
  skillCreationEnabled: boolean
  /** Agent 版本是否可向员工提问（功能规则 2.5）；实际工具由派发时按运行场景装配。 */
  askUserEnabled: boolean
  /** Agent 版本是否复杂任务先出计划（功能规则 2.6）；实际工具由派发时按运行场景装配。 */
  planningEnabled: boolean
  /** PF-03 currently usable tenant MCP Connectors, fixed in the Attempt snapshot. */
  mcpConnections: McpConnectionSnapshot[]
  /**
   * 写入 Manifest 的审批模式。`getRuntimeSnapshot` 恒为 `AGENT_APPROVAL_MODE`（不可配置）；
   * 其余取值只供 PF-04 持久化等待的回归测试替身使用。
   */
  approvalMode: 'always' | 'risk_based' | 'never'
  /** Agent-level audience; execution roles come from the authorization decision. */
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
}

type SnapshotRow = Pick<VersionRow, 'name' | 'description' | 'welcomeMessage' | 'examplePrompts' | 'systemPrompt'
  | 'maxOutputBytes' | 'maxToolCalls' | 'timeoutSeconds' | 'skills' | 'mcpScope' | 'agentSpec'> & {
  versionId: string
  agentId: string
  principalId: string
  principalAuthorizationVersion: number
  versionStatus: AgentVersionStatus
  modelRequirements: AgentSpec['model']['requirements']
}

/** 本次运行的场景，决定是否加载员工个人授权的 MCP Connector（MCP 员工个人授权方案 5.4）。 */
export interface RuntimeSnapshotRunContext {
  purpose?: RuntimeManifest['purpose']
  workspaceId: string
}

/** 派发 Attempt 时的 Agent 运行快照：版本定义、Skill（含依赖）、内置工具与 MCP 连接。 */
export async function buildRuntimeSnapshot(
  deps: { database: DatabaseClient; skillService?: PostgresSkillService; mcp?: McpScopePort },
  versionId: string,
  additionalSkillReferences: string[] = [],
  run?: RuntimeSnapshotRunContext,
): Promise<RuntimeAgentSnapshot> {
  const { database, skillService, mcp } = deps
  const [found] = await database<Omit<SnapshotRow, AgentCapabilityField>[]>`
    select av.id as "versionId", av.agent_id as "agentId", ep.id as "principalId",
           ep.authorization_version as "principalAuthorizationVersion",
           ${versionDefinitionColumns(database)},
           av.status as "versionStatus",
           coalesce(av.agent_spec #> '{model,requirements}', '[]'::jsonb) as "modelRequirements"
      from agent_versions av
      join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
      join execution_principals ep on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id
        and ep.kind = 'agent' and ep.status = 'active'
     where av.tenant_id = ${tenantId} and av.id = ${versionId}
  `
  if (!found) throw notFound(`Agent Version 不存在或 Agent 执行身份已停用：${versionId}`)
  const row = withCapabilityFlags(found)
  const skills = mergeSkillReferences(row.skills, additionalSkillReferences)
  // 主查询已要求执行身份为 active，不再另查执行身份。
  // 依赖登记（2026-11-04）：执行镜像缺少 Python 依赖时，Agent 固定引用的 Skill 本次不装配并告知模型，
  // 其余照常运行；员工在会话中直接选用的 Skill 缺依赖时拒绝本次运行。
  // 按合并后的列表拆分（同一 Skill 只保留一个版本，会话选用的版本优先）；员工在会话中选用的引用即使 AI 同事也固定了，
  // 也按“直接选用”处理。
  const unavailableSkills: Array<{ reference: string; name: string; missing: string[] }> = []
  const { pinnedOnly, selected } = splitSkillReferences(skills, additionalSkillReferences)
  // Skill 与 Skill 版本都须已发布（一次查询）；解析结果按版本缓存包内容，状态每次实时查。
  if (skillService) await skillService.assertPublishedReferences(skills)
  const skillInstructions = skillService
    ? uniqueSkills([
        ...await skillService.resolveRuntimeSkills(pinnedOnly, { dependencyGaps: 'omit', omitted: unavailableSkills }),
        ...await skillService.resolveRuntimeSkills(selected),
      ])
    : []
  // 只校验本次实际装配的 Skill（含依赖）：缺 Python 依赖而被跳过的固定 Skill 不进入运行，不再检查其工具；
  // 会话选用的 Skill 缺依赖时上面已直接拒绝，先于工具校验报错。
  assertSkillToolsAvailable(skillInstructions, row)
  // 内置工具按注册表装配：默认工具、Agent 开启的联网搜索与读取网页、Skill 需要的 Python 执行。
  // Runtime 停用清单在创建 Attempt 时扣除。
  const skillExecutionTools = skillInstructions.flatMap(skill => skill.tools)
    .flatMap(reference => parseBuiltinToolReference(reference)?.name === 'python_execute' ? ['python_execute'] : [])
  const runtimeTools = unique([...agentBuiltinToolNames(row), ...skillExecutionTools])
  const mcpConnections = await resolveMcpConnections(mcp, row.mcpScope, () => loadsPersonalMcp(database, run))
  const runtimeSkills = skillService
    ? skillInstructions.map(skill => `${skill.id}@${skill.version}`)
    : skills
  const rootIds = new Set(skills.map(reference => reference.slice(0, reference.lastIndexOf('@'))))
  const covered = skillService ? await skillService.readCoveredBuiltinScenarios([...rootIds]) : new Map<string, string[]>()
  // 依赖 Skill 也参与同名判断（避免 Manifest 目录重名），但只有 Agent 固定与会话选择的 Skill 能按场景覆盖。
  const coveringSkills: CoveringSkill[] = skillInstructions.map(skill => ({
    reference: `${skill.id}@${skill.version}`,
    name: skill.name ?? skill.id,
    scenarios: rootIds.has(skill.id) ? covered.get(skill.id) ?? [] : [],
    modelInvocable: !skill.disableModelInvocation,
  }))
  const systemPrompt = assembleAgentInstructions(row.agentSpec)
  const { agentSpec: _agentSpec, versionStatus: _versionStatus, ...snapshot } = row
  return {
    ...snapshot, systemPrompt, skills: runtimeSkills, skillInstructions, coveringSkills, unavailableSkills,
    runtimeTools, mcpConnections, approvalMode: AGENT_APPROVAL_MODE,
  }
}

async function resolveMcpConnections(
  mcp: McpScopePort | undefined,
  scope: VersionRow['mcpScope'] | undefined,
  personal: () => Promise<boolean>,
): Promise<McpConnectionSnapshot[]> {
  if (normalizeAgentMcpScope(scope).mode === 'none') return []
  if (!mcp) throw dependencyUnavailable('MCP Connector 服务未接入')
  return mcp.resolveConnections(scope, { personal: await personal() })
}

/**
 * MCP 员工个人授权方案 5.4：只在结果只给发起人本人的运行中加载个人授权的 Connector——
 * 个人空间的员工对话与定时任务，以及发布验证（UA7，用操作人自己的授权）。项目空间运行（UA2）、
 * 主动任务（UA3）、管理助手与系统运行不加载。
 */
export async function loadsPersonalMcp(database: DatabaseClient, run: RuntimeSnapshotRunContext | undefined): Promise<boolean> {
  if (!run) return false
  if (run.purpose === 'agent-release-trial') return true
  if (run.purpose !== undefined && run.purpose !== 'automation') return false
  const [workspace] = await database<{ workspaceType: string }[]>`
    select workspace_type as "workspaceType" from workspaces where tenant_id = ${tenantId} and id = ${run.workspaceId}
  `
  return workspace?.workspaceType === 'personal'
}
