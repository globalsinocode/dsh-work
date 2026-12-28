import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { AgentSpec } from './agent-spec.ts'
import type { PublishStatus } from '../../domain/types.ts'
import { acceptedAdminPermissions } from '../../domain/admin-permissions.ts'
import { loadLocalAdminPermissions } from '../authorization/admin-actor.ts'
import { visibleToUserSql } from '../authorization/resource-visibility.ts'
import { GROUP_ASSISTANT_AGENT_ID } from '../runtime/builtin-tools.ts'

/**
 * 员工侧的 Agent 目录：工作台可用 Agent、项目空间「添加 Agent」候选。两者共用同一可见口径：
 * Agent 已发布、当前版本已发布、执行身份有效、请求人有效且在 Agent 的可见范围内。
 */

/** Platform-seeded default assistant (0003 seed): ordered first and auto-joined by new team workspaces. */
export const DEFAULT_WORKBENCH_AGENT_ID = 'agent-dsh-work-assistant'

/**
 * 内置群助手（迁移 0172 预置，0194 由“规划助手”改名）：只在项目空间中拆解项目、解答问题、推荐 AI 同事，
 * 随新空间自动加入；不进入员工的 AI 同事目录（单聊里没有项目任务工具，用不上）。
 */
export { GROUP_ASSISTANT_AGENT_ID }

export interface WorkbenchAgentDefinition {
  id: string
  name: string
  description: string
  welcomeMessage: string
  version: string
  examplePrompts: string[]
  /** 当前启用版本开启了“可创建 Skill”：Skill 广场的“创建 Skill”入口据此找到 Skill 创建专家（功能规则 5.6）。 */
  canCreateSkills: boolean
  /** 开启推荐的 AI 同事会把创建 Skill 转给专门的同事，“创建 Skill”入口据此避开它。 */
  canRecommendAgents: boolean
}

/** 工作台 Agent 加上解析运行版本需要的当前版本信息（不对外返回）。 */
export interface WorkbenchAgentEntry extends WorkbenchAgentDefinition {
  activeVersionId: string
  /** 当前版本的能力部分（Skill 引用与开关）；不取指令正文，列表不需要。 */
  capabilities: AgentSpec['capabilities']
}

export interface WorkspaceAgentCandidate {
  id: string
  name: string
  description: string
  activeVersion: {
    id: string
    version: string
    status: PublishStatus
  }
}

/** 员工可用 Agent 的公共条件（别名 a = agents、av = 当前版本）：可见范围按部门与人员实时计算（RO-S2）。 */
function availableToUser(database: DatabaseClient, userId: string) {
  return database`
    join execution_principals ep on ep.tenant_id = a.tenant_id and ep.agent_id = a.id
      and ep.kind = 'agent' and ep.status = 'active'
    join users u on u.tenant_id = a.tenant_id and u.id = ${userId} and u.status = 'active'
   where a.tenant_id = ${tenantId} and a.status = 'published'
     and av.status = 'published'
     and ${visibleToUserSql(database, 'agent', 'a.id', userId)}
  `
}

export async function listWorkbenchAgentEntries(
  database: DatabaseClient,
  userId: string,
  sessionRoleIds?: string[],
): Promise<WorkbenchAgentEntry[]> {
  void sessionRoleIds
  return database<WorkbenchAgentEntry[]>`
    select a.id, av.agent_spec #>> '{metadata,name}' as name, av.agent_spec #>> '{metadata,description}' as description,
           av.agent_spec #>> '{catalog,welcomeMessage}' as "welcomeMessage",
           av.version, av.agent_spec #> '{catalog,examplePrompts}' as "examplePrompts",
           coalesce((av.agent_spec #>> '{capabilities,skillCreation}')::boolean, false) as "canCreateSkills",
           coalesce((av.agent_spec #>> '{capabilities,agentRecommendation}')::boolean, false) as "canRecommendAgents",
           av.id as "activeVersionId", av.agent_spec -> 'capabilities' as "capabilities"
      from agents a
      join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
      ${availableToUser(database, userId)}
       and a.id <> ${GROUP_ASSISTANT_AGENT_ID}
     order by case when a.id = ${DEFAULT_WORKBENCH_AGENT_ID} then 0 else 1 end,
              a.updated_at desc, a.id
  `
}

export function toWorkbenchAgent(entry: WorkbenchAgentEntry): WorkbenchAgentDefinition {
  const { activeVersionId: _activeVersionId, capabilities: _capabilities, ...agent } = entry
  return agent
}

export async function listWorkspaceAgentCandidates(
  database: DatabaseClient,
  workspaceId: string,
  requesterUserId: string,
  sessionRoleIds?: string[],
): Promise<WorkspaceAgentCandidate[]> {
  void sessionRoleIds
  const rows = await database<{
    id: string
    name: string
    description: string
    versionId: string
    version: string
    versionStatus: PublishStatus
  }[]>`
    select a.id, av.agent_spec #>> '{metadata,name}' as name, av.agent_spec #>> '{metadata,description}' as description,
           av.id as "versionId", av.version, av.status as "versionStatus"
      from agents a
      join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
      ${availableToUser(database, requesterUserId)}
       and a.allow_workspace_join = true
       and not exists (
         select 1 from workspace_agent_members wam
          where wam.tenant_id = a.tenant_id and wam.workspace_id = ${workspaceId}
            and wam.agent_id = a.id and wam.status <> 'removed'
       )
     order by a.updated_at desc
  `
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    description: row.description,
    activeVersion: { id: row.versionId, version: row.version, status: row.versionStatus },
  }))
}

/** 某个 Agent 会用到的 MCP Connector（MCP 员工个人授权方案 5.2）。 */
export interface AgentMcpUsage {
  agentId: string
  name: string
  connectorIds: string[]
}

/**
 * 员工的运行可能用到哪些 MCP Connector：可用 Agent 的当前版本、本人个人会话与定时任务仍固定着的旧版本，
 * 以及本人可发布验证的 Agent 的待发布版本与仍在验证的版本（UA7；验证后草稿再改，旧案例仍可重跑）。群助手只在项目空间运行，不加载个人授权，不计入。
 */
export async function listAgentMcpUsage(database: DatabaseClient, userId: string): Promise<AgentMcpUsage[]> {
  const permissions = await loadLocalAdminPermissions(database, userId)
  const canValidate = acceptedAdminPermissions('agent', 'write').some(code => permissions.includes(code))
  const rows = await database<AgentMcpUsage[]>`
    with used as (
      select a.id as agent_id, av.agent_spec #>> '{metadata,name}' as name, uv.mcp_scope
        from agents a
        join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
        join agent_versions uv on uv.tenant_id = a.tenant_id and uv.agent_id = a.id
        ${availableToUser(database, userId)}
         and a.id <> ${GROUP_ASSISTANT_AGENT_ID}
         and (
           uv.id = av.id
           or exists (
             select 1 from sessions s
               join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id and w.workspace_type = 'personal'
              where s.tenant_id = a.tenant_id and s.agent_version_id = uv.id
                and s.created_by = ${userId} and s.status = 'active'
           )
           or exists (
             select 1 from agent_automations aa
               join workspaces w on w.tenant_id = aa.tenant_id and w.id = aa.workspace_id and w.workspace_type = 'personal'
              where aa.tenant_id = a.tenant_id and aa.agent_version_id = uv.id
                and aa.owner_user_id = ${userId} and aa.status <> 'disabled'
           )
         )
      union all
      select a.id, dv.agent_spec #>> '{metadata,name}', dv.mcp_scope
        from agents a
        join agent_versions dv on dv.tenant_id = a.tenant_id and dv.id = a.draft_version_id
       where ${canValidate}::boolean and a.tenant_id = ${tenantId}
      union all
      select a.id, vv.agent_spec #>> '{metadata,name}', vv.mcp_scope
        from agents a
        join agent_validations v on v.tenant_id = a.tenant_id and v.agent_id = a.id and v.status in ('running', 'completed')
        join agent_versions vv on vv.tenant_id = v.tenant_id and vv.id = v.agent_version_id
       where ${canValidate}::boolean and a.tenant_id = ${tenantId}
    )
    select used.agent_id as "agentId", min(used.name) as name, array_agg(distinct connector.value) as "connectorIds"
      from used cross join lateral jsonb_array_elements_text(used.mcp_scope -> 'connectorIds') connector(value)
     where used.mcp_scope ->> 'mode' = 'selected'
     group by used.agent_id
     order by 2, 1
  `
  return [...rows]
}
