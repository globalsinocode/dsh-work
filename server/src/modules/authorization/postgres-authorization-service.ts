import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { unavailableSkillTools } from '../runtime/builtin-tools.ts'
import { capabilityFlagsFromSpec, type AgentCapabilityField, type AgentCapabilityFlags } from '../../domain/agent-capabilities.ts'
import { redactSensitiveText } from '../../security/safe-observability.ts'
import { authorizationDenied, workspaceAccessDenied } from '../../domain/authorization-errors.ts'
import { normalizeWorkspaceId } from '../../domain/workspace-id.ts'
import { installedSkillReferences, type KnownBuiltinSkill } from '../../domain/builtin-skill-ref.ts'
import { loadLocalAdminPermissions, requireAdminAccessActor, requireAdminModuleActor } from './admin-actor.ts'
import { adminModuleForPurpose, type AdminLevel, type AdminModule } from '../../domain/admin-permissions.ts'
import { resolveAudienceCeiling, type AudienceCeiling } from './agent-audience-ceiling.ts'
import { capabilityLabelsForKeys, declaredCapabilityKeys, unapprovedCapabilityLabels } from './agent-capability-approvals.ts'
import { grantMatchesUserSql, isVisibleToUser } from './resource-visibility.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { invalidRequest, notFound } from '../../domain/request-errors.ts'
import { readVerifiedIdentityToken } from '../../domain/verified-identity.ts'


export interface IdentityRow {
  id: string
  roleIds: string[]
  permissions: string[]
}

/** agent_spec 中授权需要的部分：Skill 引用与能力开关。 */
type SpecCapabilities = { capabilities: { skills: string[] } }

/** 能力开关由 agent_spec 按注册表映射，Skill 所需工具据此判断（agent-capabilities.ts）。 */
interface AgentAuthorizationRow extends AgentCapabilityFlags {
  agentId: string
  versionId: string
  skillReferences: string[]
}

interface CapabilityVersion {
  reference: string
  versionId: string
  toolReferences?: string[]
}

export interface RuntimeAuthorizationDecision {
  userId: string
  workspaceId: string | null
  executorPrincipalId: string
  executorAuthorizationVersion: number
  roleIds: string[]
  permissions: string[]
  dataScopes: string[]
  agentVersionId: string
}

/**
 * 自动任务的授权上限（AG-03）：启用时批准的范围快照。
 *
 * 这是显式的「求交」上限，不是 dataScopes 那种并集输入——有效权限 =
 * 当前授权 ∩ 上限。后来涨权不扩大旧任务，被撤销的范围立即掉出交集。
 * `undefined` 字段表示该维度不设上限；空数组表示该维度不允许任何值。
 */
export interface RuntimeScopeCeiling {
  roleIds?: string[]
  dataScopes?: string[]
}

/** AE-05: autonomous work is authorized as the Agent, with a separate result recipient. */
export interface AgentRoutineAuthorizationInput {
  agentVersionId: string
  workspaceId: string
  recipientUserId: string
  scopeCeiling: RuntimeScopeCeiling
  additionalSkillReferences?: string[]
}

export interface SessionAuthorizationContext {
  roleIds: string[]
  dataScopes: string[]
}

/** 空间身份（设计方案 14.6）：创建人与成员，权限相同，归档、恢复与转交仅创建人。 */
export type TeamMemberRole = 'owner' | 'member'

/**
 * Track selector for team-workspace authorization (batch 3 / 3-T1).
 *
 * `execution` (the default everywhere) keeps the pre-batch-3 semantics: the
 * team workspace must be `status = 'active'`, so an archived workspace denies
 * every write, run and SSE execution gate.
 *
 * `read` is the NEW read track (归档 = 只读保留): sessions, files, artifacts
 * and historical runs stay readable by CURRENT members of an archived
 * workspace. It is deliberately opt-in per call site — a caller that forgets
 * to pass it keeps failing closed instead of silently widening a write path.
 */
export type TeamAccessPurpose = 'execution' | 'read'

export interface TeamRoleOptions {
  purpose?: TeamAccessPurpose
}

export interface TeamReadAccessOptions {
  /**
   * When true the read track also accepts an archived workspace. Only the
   * shared read gate (`canReadWorkspaceObject`) and the SSE per-batch check
   * may set it; execution callers must never do so.
   */
  allowArchived?: boolean
}

/** Stream-access cache stays well under these bounds; both are safety caps. */
const STREAM_ACCESS_CACHE_SWEEP_THRESHOLD = 512
const STREAM_ACCESS_CACHE_MAX_ENTRIES = 4_096

export class PostgresAuthorizationService {
  private readonly database: DatabaseClient
  private readonly streamAccessTtlMs: number
  /**
   * In-process read-access cache for team-workspace SSE delivery (1A-T5,
   * confirmed decision: in-process cache + revision invalidation; the
   * revocation rules are in docs/development/feature-rules.md §3.8). Entries are
   * keyed by workspace+viewer and hold the workspace's team_auth_revision at
   * check time: a revision change invalidates immediately, otherwise the
   * cached grant is trusted for a short TTL so the 250ms SSE poll does not
   * re-run full authorization on every batch.
   */
  private readonly teamReadAccessCache = new Map<string, { revision: number; authFingerprint: string; checkedAt: number }>()
  /** 并发在途去重（Singleflight，0 TTL）：相同参数的并发运行期复权合并为一次查库，完成后立即清除。 */
  private readonly inflightRuntimeAuth = new Map<string, Promise<RuntimeAuthorizationDecision>>()
  private readonly knownBuiltinSkill?: KnownBuiltinSkill

  constructor(
    database: DatabaseClient,
    options: {
      streamAccessTtlMs?: number
      /** 平台内置 Skill 注册表；执行前复核只对其中登记的内置 Skill 跳过 Skill 授权。 */
      knownBuiltinSkill?: KnownBuiltinSkill
    } = {},
  ) {
    this.database = database
    this.streamAccessTtlMs = options.streamAccessTtlMs ?? 10_000
    this.knownBuiltinSkill = options.knownBuiltinSkill
  }

  /** 执行前复核的附加 Skill：去掉注册表确认的内置 Skill，其余（含冒用前缀的引用）照常复核。 */
  installedSkillReferences(skills: ReadonlyArray<{ id: string; version: string }> | undefined): string[] {
    return installedSkillReferences(skills, this.knownBuiltinSkill)
  }

  async authorizeWorkbench(input: {
    userId: string
    workspaceId?: string | null
    roleIds?: string[]
    dataScopes?: string[]
    /**
     * Read-track only (3-T1): when true, team membership is accepted on an
     * archived workspace. Defaults to false so every execution path and every
     * caller that does not explicitly opt in keeps the active-only semantics.
     */
    allowArchived?: boolean
  }) {
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const allowArchived = input.allowArchived === true
    try {
      // 带 workspaceId 的读/写路由不得把纯空白 id 归一成 personal 后放行：
      // 读接口若回退到个人空间会触发个人空间创建（写副作用）。空串/standalone
      // 仍按既有语义表示“未指定”（个人空间），只拒绝非空但纯空白的显式 id。
      if (typeof input.workspaceId === 'string' && input.workspaceId.length > 0 && input.workspaceId.trim() === '') {
        throw workspaceAccessDenied()
      }
      const verified = readVerifiedIdentityToken(input, input.userId, input.roleIds)
      if (verified) {
        if (!verified.permissions.includes('workbench:use')) {
          throw authorizationDenied('当前用户没有员工工作台使用权限')
        }
        const workspaceType = workspaceId
          ? await this.requireWorkspaceMembership(input.userId, workspaceId, allowArchived)
          : null
        const dataScopes = await this.resolveDataScopes(verified, workspaceId, input.dataScopes)
        return { ...verified, workspaceId, workspaceType, dataScopes }
      }
      if (!workspaceId) {
        const identity = await this.requireIdentity(input.userId, input.roleIds)
        if (!identity.permissions.includes('workbench:use')) {
          throw authorizationDenied('当前用户没有员工工作台使用权限')
        }
        const dataScopes = await this.resolveDataScopes(identity, null, input.dataScopes)
        return { ...identity, workspaceId: null, workspaceType: null, dataScopes }
      }
      // 有 workspaceId 且无单请求令牌时，合并用户/角色校验与空间成员校验为 1 条 SQL。
      const { identity, workspaceType } = await this.loadIdentityAndWorkspace(
        input.userId,
        workspaceId,
        allowArchived,
        input.roleIds,
      )
      if (!identity.permissions.includes('workbench:use')) {
        throw authorizationDenied('当前用户没有员工工作台使用权限')
      }
      if (!workspaceType) {
        throw authorizationDenied('工作空间不存在、已归档或当前用户不是成员')
      }
      const dataScopes = await this.resolveDataScopes(identity, workspaceId, input.dataScopes)
      return { ...identity, workspaceId, workspaceType, dataScopes }
    } catch (error) {
      await this.recordDecision(input.userId, workspaceId ?? 'standalone', 'authorization.workbench', 'blocked', error)
      throw error
    }
  }

  async authorizeRuntime(input: {
    userId: string
    workspaceId?: string | null
    agentVersionId: string
    roleIds?: string[]
    dataScopes?: string[]
    additionalSkillReferences?: string[]
    /** 员工在会话中选择的根 Skill（`id@version`）：按员工当前角色复核 Skill 可见范围。 */
    selectedSkillReference?: string | null
    /**
     * 自动任务与主动任务的授权上限：与当前授权求交后生效。交集后的角色与数据
     * 范围同时参与可见性、必需 Scope、工具授权检查，并写入返回的
     * decision（随后进入 Manifest）。缺省表示不设上限（交互路径现状）。
     */
    scopeCeiling?: RuntimeScopeCeiling
  }): Promise<RuntimeAuthorizationDecision> {
    return this.runSingleflightRuntimeAuth('runtime', input, async () => {
      try {
        // 授权通过不再逐次写 success 审计：一个 Run 受理到执行会复权约 30 次，
        // 这类行曾占 audit_events 的 76%。通过的证据由 run.create 审计与 Manifest
        // 中的授权快照承担；这里只记录被拦截的决策。
        return await this.authorizeRuntimeDecision(input)
      } catch (error) {
        await this.recordDecision(input.userId, input.agentVersionId, 'authorization.runtime', 'blocked', error)
        throw error
      }
    })
  }

  async authorizeAgentRoutine(input: AgentRoutineAuthorizationInput): Promise<RuntimeAuthorizationDecision> {
    const { agent, skillVersions } = await this.assertAgentDependencyClosure(
      input.agentVersionId, input.additionalSkillReferences ?? [],
    )
    const principal = await this.requireAgentPrincipalGrants(input.agentVersionId)
    const roleIds = principal.roleIds.filter(role => input.scopeCeiling.roleIds?.includes(role))
    const dataScopes = principal.dataScopes.filter(scope => input.scopeCeiling.dataScopes?.includes(scope))
    const workspaceType = await this.workspaceTypeOf(input.workspaceId)
    if (!workspaceType) throw authorizationDenied('主动任务工作空间不存在或已归档')
    // The recipient is only a disclosure boundary. It cannot supply execution
    // roles or scopes, and its current read entitlement must cover the output.
    const recipient = await this.authorizeWorkbench({
      userId: input.recipientUserId, workspaceId: input.workspaceId,
    })
    void recipient
    const permissions = await this.permissionsForRoles(roleIds)
    if (workspaceType === 'team') {
      const [member] = await this.database<{ status: string }[]>`
        select status from workspace_agent_members
         where tenant_id = ${tenantId} and workspace_id = ${input.workspaceId}
           and agent_id = ${agent.agentId}
      `
      if (member?.status !== 'available') throw authorizationDenied('Agent 未加入或已停用该团队空间')
      await this.requireWorkspaceCapabilities(input.workspaceId, {
        agent: [{ reference: input.agentVersionId, versionId: input.agentVersionId }],
        skill: skillVersions,
      })
    }
    return {
      userId: input.recipientUserId,
      workspaceId: input.workspaceId,
      executorPrincipalId: principal.id,
      executorAuthorizationVersion: principal.authorizationVersion,
      roleIds,
      permissions,
      dataScopes,
      agentVersionId: input.agentVersionId,
    }
  }

  async assertAgentRoutineRun(manifest: RuntimeManifest): Promise<RuntimeAuthorizationDecision> {
    if (manifest.purpose !== 'agent-routine' || !manifest.agent_version_id || !manifest.workspace_id) {
      throw authorizationDenied('Agent 主动任务清单无效')
    }
    const [source] = await this.database<{
      agentVersionId: string; workspaceId: string; recipientUserId: string;
      status: string;
      principalId: string; configRevision: string; executionRevision: string
    }[]>`
      select routine.agent_version_id as "agentVersionId", routine.workspace_id as "workspaceId",
             routine.recipient_user_id as "recipientUserId",
             routine.status, task.initiated_by_principal_id as "principalId",
             routine.confirmed_config_revision as "configRevision",
             execution.execution_config->>'configRevision' as "executionRevision"
        from runs run
        join tasks task on task.tenant_id = run.tenant_id and task.id = run.task_id
        join agent_routines routine on routine.tenant_id = task.tenant_id and routine.id = task.source_ref
        join agent_routine_executions execution on execution.tenant_id = run.tenant_id
          and execution.run_id = run.id and execution.routine_id = routine.id
       where run.tenant_id = ${tenantId} and run.id = ${manifest.run_id}
         and task.id = ${manifest.task_id} and task.source_type = 'agent_routine'
         and execution.admission_status = 'accepted'
    `
    if (!source || source.status !== 'enabled'
      || source.agentVersionId !== manifest.agent_version_id
      || source.workspaceId !== manifest.workspace_id
      || source.recipientUserId !== manifest.user_context.user_id
      || source.configRevision !== source.executionRevision) {
      throw authorizationDenied('Agent 主动任务已停用或执行配置已变化')
    }
    const decision = await this.authorizeAgentRoutine({
      agentVersionId: source.agentVersionId,
      workspaceId: source.workspaceId,
      recipientUserId: source.recipientUserId,
      scopeCeiling: { roleIds: [], dataScopes: [] },
      additionalSkillReferences: this.installedSkillReferences(manifest.skills),
    })
    if (!manifest.principal_context
      || source.principalId !== decision.executorPrincipalId
      || manifest.principal_context.initiated_by !== decision.executorPrincipalId
      || manifest.principal_context.executed_as !== decision.executorPrincipalId
      || manifest.principal_context.disclosure_user_id !== source.recipientUserId
      || manifest.user_context.role_ids.some(role => !decision.roleIds.includes(role))) {
      // 数据范围已停用（RO-S1）：旧快照中的 data_scopes 不再参与复核。
      throw authorizationDenied('Agent 主动任务执行身份或授权快照已失效')
    }
    return decision
  }

  /**
   * Runtime 授权决策本体，不直接写决策审计。将原先 8～11 条串行查询（身份、空间归属、
   * Agent 执行身份、Agent 版本、Skill 版本解析、能力审批、可见范围、可选 Skill 可见范围、
   * 团队能力授权与团队成员/Agent 成员状态）合并为 1 条综合 SQL。所有拒绝顺序与文案保持与原实现完全一致。
   */
  private async authorizeRuntimeDecision(
    input: {
      userId: string
      workspaceId?: string | null
      agentVersionId: string
      roleIds?: string[]
      dataScopes?: string[]
      additionalSkillReferences?: string[]
      selectedSkillReference?: string | null
      scopeCeiling?: RuntimeScopeCeiling
    },
    teamOptions?: {
      enforceTeamExecution: boolean
      requireAgentMember?: boolean
    },
  ): Promise<RuntimeAuthorizationDecision> {
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const requestedRoleIds = input.roleIds !== undefined ? unique(input.roleIds) : null
    const filterByRoleIds = requestedRoleIds !== null
    const roleFilterArray = requestedRoleIds ?? []
    const parsedSelectedSkillId = tryParseReferenceId(input.selectedSkillReference)
    const extraSkillRefs = (input.additionalSkillReferences ?? [])
      .map(ref => ref.trim())
      .filter(Boolean)

    type ResolvedSkillRow = {
      skillId: string
      version: string
      versionId: string
      toolReferences: string[]
    }

    type RuntimeSnapshotRow = {
      userActive: boolean
      userRoleIds: string[]
      userPermissions: string[]
      workspaceType: 'personal' | 'team' | null
      memberRole: TeamMemberRole | null
      principalId: string | null
      principalAgentId: string | null
      principalAuthVersion: number | null
      agentPublished: boolean
      agentSpec: (SpecCapabilities & { capabilities: Record<string, unknown> }) | null
      mcpScope: { mode?: string; connectorIds?: unknown } | null
      approvedCapabilities: string[]
      resolvedSkills: ResolvedSkillRow[]
      agentVisible: boolean
      selectedSkillExists: boolean
      selectedSkillVisible: boolean
      agentMemberStatus: string | null
      workspaceGrants: Array<{ capabilityType: 'agent' | 'skill'; capabilityVersionId: string }>
    }

    const [snapshot] = await this.database<RuntimeSnapshotRow[]>`
      with target_user as (
        select u.id,
               coalesce(authz."roleIds", '[]'::jsonb) as "roleIds",
               coalesce(authz.permissions, '[]'::jsonb) as permissions
          from users u
          left join lateral (
            select coalesce(jsonb_agg(distinct r.id) filter (where r.id is not null), '[]'::jsonb) as "roleIds",
                   coalesce(jsonb_agg(distinct permission.value) filter (where permission.value is not null), '[]'::jsonb) as permissions
              from user_roles ur
              join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
              left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
             where ur.tenant_id = u.tenant_id and ur.user_id = u.id
               and (ur.valid_until is null or ur.valid_until > now())
               and (not ${filterByRoleIds} or r.id = any(${roleFilterArray}::text[]))
          ) authz on true
         where u.tenant_id = ${tenantId} and u.id = ${input.userId} and u.status = 'active'
           and exists (select 1 from tenants t where t.id = u.tenant_id and t.status = 'active')
      ),
      target_workspace as (
        select w.id, w.workspace_type as type,
               case
                 when w.workspace_type = 'personal' and w.created_by = ${input.userId} then true
                 when w.workspace_type = 'team' and wm.user_id is not null then true
                 else false
               end as "isMember",
               wm.member_role as "memberRole"
          from workspaces w
          left join workspace_members wm
            on wm.tenant_id = w.tenant_id and wm.workspace_id = w.id and wm.user_id = ${input.userId}
         where ${workspaceId !== null}
           and w.tenant_id = ${tenantId} and w.id = ${workspaceId ?? ''} and w.status = 'active'
      ),
      target_agent as (
        select av.id as "versionId", av.agent_id as "agentId",
               av.status as "versionStatus", a.status as "agentStatus",
               av.agent_spec as "agentSpec", av.mcp_scope as "mcpScope",
               ep.id as "principalId", ep.authorization_version as "principalAuthVersion",
               ep.status as "principalStatus"
          from agent_versions av
          left join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
          left join execution_principals ep
            on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id and ep.kind = 'agent'
         where av.tenant_id = ${tenantId} and av.id = ${input.agentVersionId}
      ),
      requested_skill_refs as (
        select distinct trim(raw_ref) as ref
          from (
            select jsonb_array_elements_text(
              case
                when jsonb_typeof((select "agentSpec" #> '{capabilities,skills}' from target_agent)) = 'array'
                then (select "agentSpec" #> '{capabilities,skills}' from target_agent)
                else '[]'::jsonb
              end
            ) as raw_ref
            union all
            select unnest(${extraSkillRefs}::text[]) as raw_ref
          ) combined
         where trim(raw_ref) like '%@%'
      ),
      parsed_skill_refs as (
        select left(ref, length(ref) - position('@' in reverse(ref))) as skill_id,
               right(ref, position('@' in reverse(ref)) - 1) as version
          from requested_skill_refs
         where position('@' in reverse(ref)) > 1
           and length(ref) - position('@' in reverse(ref)) > 0
      )
      select exists(select 1 from target_user) as "userActive",
             coalesce((select "roleIds" from target_user), '[]'::jsonb) as "userRoleIds",
             coalesce((select permissions from target_user), '[]'::jsonb) as "userPermissions",
             (select type from target_workspace where "isMember") as "workspaceType",
             (select "memberRole" from target_workspace) as "memberRole",
             (select "principalId" from target_agent where "principalStatus" = 'active') as "principalId",
             (select "agentId" from target_agent where "principalStatus" = 'active') as "principalAgentId",
             (select "principalAuthVersion" from target_agent where "principalStatus" = 'active') as "principalAuthVersion",
             coalesce((
               select ("versionStatus" = 'published' and "agentStatus" = 'published' and "principalStatus" = 'active')
                 from target_agent
             ), false) as "agentPublished",
             (select "agentSpec" from target_agent) as "agentSpec",
             (select "mcpScope" from target_agent) as "mcpScope",
             coalesce(array(
               select aca.capability_key
                 from agent_capability_approvals aca
                where aca.tenant_id = ${tenantId}
                  and aca.agent_id = (select "agentId" from target_agent)
             ), '{}'::text[]) as "approvedCapabilities",
             coalesce((
               select jsonb_agg(jsonb_build_object(
                 'skillId', s.id,
                 'version', sv.version,
                 'versionId', sv.id,
                 'toolReferences', coalesce(sv.tool_refs, '[]'::jsonb)
               ))
                 from parsed_skill_refs psr
                 join skills s on s.tenant_id = ${tenantId} and s.id = psr.skill_id and s.status = 'published'
                 join skill_versions sv
                   on sv.tenant_id = s.tenant_id and sv.skill_id = s.id
                  and sv.version = psr.version and sv.status = 'published'
             ), '[]'::jsonb) as "resolvedSkills",
             exists (
               select 1 from resource_visibility_grants vg
                where vg.tenant_id = ${tenantId} and vg.resource_type = 'agent'
                  and vg.resource_id = (select "agentId" from target_agent)
                  and ${grantMatchesUserSql(this.database, 'vg', input.userId)}
             ) as "agentVisible",
             exists (
               select 1 from skills s
                where ${parsedSelectedSkillId !== null}
                  and s.tenant_id = ${tenantId} and s.id = ${parsedSelectedSkillId ?? ''}
             ) as "selectedSkillExists",
             exists (
               select 1 from resource_visibility_grants vg
                where ${parsedSelectedSkillId !== null}
                  and vg.tenant_id = ${tenantId} and vg.resource_type = 'skill'
                  and vg.resource_id = ${parsedSelectedSkillId ?? ''}
                  and ${grantMatchesUserSql(this.database, 'vg', input.userId)}
             ) as "selectedSkillVisible",
             (
               select wam.status
                 from workspace_agent_members wam
                where ${workspaceId !== null}
                  and wam.tenant_id = ${tenantId} and wam.workspace_id = ${workspaceId ?? ''}
                  and wam.agent_id = (select "agentId" from target_agent)
                order by case when wam.status = 'available' then 0 else 1 end, wam.created_at asc
                limit 1
             ) as "agentMemberStatus",
             coalesce((
               select jsonb_agg(jsonb_build_object(
                 'capabilityType', wcg.capability_type,
                 'capabilityVersionId', wcg.capability_version_id
               ))
                 from workspace_capability_grants wcg
                where ${workspaceId !== null}
                  and (select type from target_workspace where "isMember") = 'team'
                  and wcg.tenant_id = ${tenantId} and wcg.workspace_id = ${workspaceId ?? ''}
                  and wcg.capability_type in ('agent', 'skill')
             ), '[]'::jsonb) as "workspaceGrants"
    `

    if (!snapshot || !snapshot.userActive) {
      throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
    }
    if (!snapshot.userPermissions.includes('workbench:use')) {
      throw authorizationDenied('当前用户没有员工工作台使用权限')
    }
    if (workspaceId && !snapshot.workspaceType) {
      throw authorizationDenied('工作空间不存在、已归档或当前用户不是成员')
    }
    if (!snapshot.principalId || !snapshot.principalAgentId || snapshot.principalAuthVersion === null) {
      throw authorizationDenied('Agent 执行身份不存在或已停用')
    }

    const team = workspaceId !== null && snapshot.workspaceType === 'team'
    // 岗位角色与数据范围已停用（RO-S1/RO-S3）：principal.roleIds 与 principal.dataScopes 恒为空。
    const principalRoleIds: string[] = []
    const principalDataScopes: string[] = []
    const audienceRoleIds = team ? principalRoleIds : snapshot.userRoleIds
    const roleIds = audienceRoleIds.filter(id => principalRoleIds.includes(id)
      && (input.scopeCeiling?.roleIds === undefined || input.scopeCeiling.roleIds.includes(id)))
    const dataScopes = principalDataScopes.filter(scope => principalDataScopes.includes(scope)
      && (input.scopeCeiling?.dataScopes === undefined || input.scopeCeiling.dataScopes.includes(scope)))
    const permissions = await this.permissionsForRoles(roleIds)

    if (!snapshot.agentPublished || !snapshot.agentSpec) {
      throw authorizationDenied('Agent Version 不存在、未发布或 Agent 执行身份已停用')
    }
    const agentSkillReferences = Array.isArray(snapshot.agentSpec.capabilities?.skills)
      ? snapshot.agentSpec.capabilities.skills
      : []
    const agentFlags = capabilityFlagsFromSpec(snapshot.agentSpec.capabilities)
    const mergedSkillReferences = mergeSkillReferences(agentSkillReferences, input.additionalSkillReferences ?? [])
    const skillByKey = new Map(
      snapshot.resolvedSkills.map(row => [`${row.skillId}\u0000${row.version}`, row]),
    )
    const skillVersions: CapabilityVersion[] = mergedSkillReferences.map((reference) => {
      const { id, version } = parseReference(reference, 'Skill')
      const row = skillByKey.get(`${id}\u0000${version}`)
      if (!row) {
        throw authorizationDenied(`Skill 不存在、未发布或已停用：${reference}`, {
          status: 404,
          code: 'resource_not_found',
          suggestion: '返回列表确认对象仍存在，然后重新选择。',
        })
      }
      return { reference, versionId: row.versionId, toolReferences: row.toolReferences }
    })
    const declared = declaredCapabilityKeys({
      agentSpec: snapshot.agentSpec,
      mcpScope: snapshot.mcpScope,
    })
    if (declared.length) {
      const approved = new Set(snapshot.approvedCapabilities)
      const missing = declared.filter(key => !approved.has(key))
      if (missing.length) {
        const labels = await capabilityLabelsForKeys(this.database, missing)
        throw authorizationDenied(`Agent 有未批准的能力：${missing.map(key => labels.get(key) ?? key).join('、')}`)
      }
    }
    const missingSkillTools = unavailableSkillTools(skillVersions.flatMap(skill => skill.toolReferences ?? []), agentFlags)
    if (missingSkillTools.length) {
      throw authorizationDenied(`所选 Skill 需要的工具不可用：${missingSkillTools.join('、')}`, { status: 422, code: 'invalid_request', suggestion: '按提示调整输入内容或文件后重新提交。' })
    }

    if (!snapshot.agentVisible) {
      throw authorizationDenied('你不在所选 Agent 的可见范围内，不可使用')
    }
    if (input.selectedSkillReference) {
      const { id } = parseReference(input.selectedSkillReference, 'Skill ')
      if (!snapshot.selectedSkillExists) {
        throw authorizationDenied(`所选 Skill 不存在：${id}`)
      }
      if (!snapshot.selectedSkillVisible) {
        throw authorizationDenied('你不在所选 Skill 的可见范围内，不可使用')
      }
    }

    if (workspaceId && team) {
      validateWorkspaceCapabilities(snapshot.workspaceGrants, {
        agent: [{ reference: input.agentVersionId, versionId: input.agentVersionId }],
        skill: skillVersions,
      })
    }

    if (teamOptions?.enforceTeamExecution === true) {
      if (!snapshot.memberRole) throw authorizationDenied('当前用户已不是该团队空间成员')
      if (!snapshot.agentMemberStatus) {
        if (teamOptions.requireAgentMember === true) {
          throw authorizationDenied('Agent 未加入该团队空间，不能继续执行任务')
        }
      } else if (snapshot.agentMemberStatus !== 'available') {
        throw authorizationDenied('Agent 成员已停用或已移出该团队空间，不能继续执行任务')
      }
    }

    return {
      userId: input.userId,
      workspaceId,
      executorPrincipalId: snapshot.principalId,
      executorAuthorizationVersion: snapshot.principalAuthVersion,
      roleIds,
      permissions,
      dataScopes,
      agentVersionId: input.agentVersionId,
    }
  }

  /**
   * Execution-time re-check for team-workspace runs (1A-T5): the same
   * closure as authorizeRuntime plus the team membership predicate — a user
   * removed from the space cannot run or continue runs, so removal must stop
   * in-flight execution. Personal/standalone callers must skip this
   * method entirely and keep the existing path (AC-23).
   */
  async authorizeTeamRunExecution(input: {
    userId: string
    workspaceId: string
    agentVersionId: string
    roleIds?: string[]
    dataScopes?: string[]
    additionalSkillReferences?: string[]
    selectedSkillReference?: string | null
    scopeCeiling?: RuntimeScopeCeiling
    /** AG-03：自动任务必须显式绑定该空间的 Agent 成员；历史交互会话保留无成员行的兼容路径。 */
    requireAgentMember?: boolean
  }): Promise<RuntimeAuthorizationDecision> {
    return this.runSingleflightRuntimeAuth('team', input, async () => {
      try {
        return await this.authorizeRuntimeDecision(input, {
          enforceTeamExecution: true,
          requireAgentMember: input.requireAgentMember,
        })
      } catch (error) {
        await this.recordDecision(input.userId, input.agentVersionId, 'authorization.runtime', 'blocked', error)
        throw error
      }
    })
  }

  /**
   * 供 `assertCurrentExecutionAuthorization` 使用的前置上下文查询：1 条 SQL 同时读取
   * active 工作空间类型与会话所选根 Skill，随后仍经公开的 `authorizeRuntime` /
   * `authorizeTeamRunExecution` 完成复权（兼容测试代理拦截，同时将 14 条 SQL 压至 2 条）。
   */
  async resolveExecutionContext(
    workspaceId: string,
    sessionId?: string | null,
  ): Promise<{ workspaceType: 'personal' | 'team' | null; selectedSkillReference: string | null }> {
    const id = normalizeWorkspaceId(workspaceId)
    if (!id) return { workspaceType: null, selectedSkillReference: null }
    const [row] = await this.database<{
      workspaceType: 'personal' | 'team' | null
      selectedSkillReference: string | null
    }[]>`
      select
        (
          select w.workspace_type from workspaces w
           where w.tenant_id = ${tenantId} and w.id = ${id} and w.status = 'active'
        ) as "workspaceType",
        (
          select sv.skill_id || '@' || sv.version
            from sessions s
            join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.selected_skill_version_id
           where ${Boolean(sessionId)}
             and s.tenant_id = ${tenantId} and s.id = ${sessionId ?? ''}
        ) as "selectedSkillReference"
    `
    return {
      workspaceType: row?.workspaceType ?? null,
      selectedSkillReference: row?.selectedSkillReference ?? null,
    }
  }

  private runSingleflightRuntimeAuth(
    mode: 'runtime' | 'team',
    input: {
      userId: string
      workspaceId?: string | null
      agentVersionId: string
      roleIds?: string[]
      additionalSkillReferences?: string[]
      selectedSkillReference?: string | null
      scopeCeiling?: RuntimeScopeCeiling
      requireAgentMember?: boolean
    },
    execute: () => Promise<RuntimeAuthorizationDecision>,
  ): Promise<RuntimeAuthorizationDecision> {
    const key = JSON.stringify([
      mode,
      input.userId,
      normalizeWorkspaceId(input.workspaceId),
      input.agentVersionId,
      input.roleIds ? [...input.roleIds].sort() : null,
      input.additionalSkillReferences ? [...input.additionalSkillReferences].sort() : null,
      input.selectedSkillReference ?? null,
      input.scopeCeiling?.roleIds ? [...input.scopeCeiling.roleIds].sort() : null,
      input.scopeCeiling?.dataScopes ? [...input.scopeCeiling.dataScopes].sort() : null,
      input.requireAgentMember === true,
    ])
    const existing = this.inflightRuntimeAuth.get(key)
    if (existing) return existing
    const pending = execute().finally(() => {
      if (this.inflightRuntimeAuth.get(key) === pending) {
        this.inflightRuntimeAuth.delete(key)
      }
    })
    this.inflightRuntimeAuth.set(key, pending)
    return pending
  }

  /**
   * 后台主体校验（AG-03）：自动任务触发时重查「本人账号当前仍有效」——active + 租户 + 当前角色。
   *
   * 不逐次写审计——本方法按扫描周期高频调用，失败证据由调用方落在
   * automation_executions 的 reason 字段。
   */
  async resolveAutomationSubject(userId: string): Promise<IdentityRow> {
    return this.requireIdentity(userId)
  }

  /**
   * Read-only workspace type lookup that does NOT depend on the caller's
   * current membership (unlike resolveWorkspaceType) and is deliberately
   * ACTIVE-ONLY: `null` means "missing, archived, or otherwise not executable".
   *
   * Its callers are execution gates (execution-time re-check), so the
   * active-only predicate is load-bearing: batch 3 / 3-T1 kept it that way and
   * added `readableWorkspaceTypeOf` for read gates. Do NOT use this on a read
   * path — an archived workspace would resolve to null and read as absent.
   */
  async workspaceTypeOf(workspaceId: string | null | undefined): Promise<'personal' | 'team' | null> {
    return this.resolveWorkspaceTypeByStatus(workspaceId, 'active')
  }

  /**
   * Status-agnostic workspace type lookup for the READ track (batch 3 / 3-T1):
   * resolves the type whether the workspace is active or archived, so a read
   * gate can distinguish "archived" from "does not exist".
   *
   * Still status-filtered in the general sense — only the two known statuses
   * resolve; anything else (or a missing row) yields null, which read callers
   * must treat as a denial with the non-enumerable "not found" wording.
   */
  async readableWorkspaceTypeOf(workspaceId: string | null | undefined): Promise<'personal' | 'team' | null> {
    return this.resolveWorkspaceTypeByStatus(workspaceId, ['active', 'archived'])
  }

  private async resolveWorkspaceTypeByStatus(
    workspaceId: string | null | undefined,
    status: 'active' | Array<'active' | 'archived'>,
  ): Promise<'personal' | 'team' | null> {
    const id = normalizeWorkspaceId(workspaceId)
    if (!id) return null
    const statuses = Array.isArray(status) ? status : [status]
    const [row] = await this.database<{ type: 'personal' | 'team' }[]>`
      select w.workspace_type as type from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${id}
         and w.status in ${this.database(statuses)}
    `
    return row?.type ?? null
  }

  /**
   * Per-batch read-access verification for team-workspace SSE streams
   * (1A-T5): reads the workspace's team_auth_revision and only re-runs full
   * authorization on a cache miss, a revision change (immediate invalidation)
   * or TTL expiry. Throws when the viewer no longer has read access so the
   * stream can terminate before delivering the batch.
   *
   * 3-T1: this is the READ track, and the only caller is the shared read gate
   * (`canReadWorkspaceObject`), which passes `allowArchived: true` explicitly;
   * the default here stays active-only so a caller that forgets to decide keeps
   * the execution semantics and fails closed on an archived workspace.
   */
  async authorizeTeamReadAccess(
    workspaceId: string,
    userId: string,
    options: TeamReadAccessOptions & { ttlMs?: number } = {},
  ) {
    const allowArchived = options.allowArchived === true
    // 修订号查询必须带状态轨：否则归档前预热的缓存条目会在归档后继续放行默认
    // （执行）轨调用，使「省略参数即保持执行语义」的默认安全声明失效
    // （符合性评审 P2-1，实测 defaultAfterArchive=resolved）。
    // 评审中5：缓存有效性不再只看「空间修订号未变 + TTL 未到期」——探测
    // 查询同时返回用户/租户有效性与本地角色指纹（角色集合 + 各角色权限
    // 内容哈希 + valid_until 判定）。全局权限撤销、角色到期、角色权限
    // 编辑、租户停用都会改变指纹或使探测失败，不再被 TTL 放行。
    const [row] = await this.database<{ revision: number; authFingerprint: string }[]>`
      select w.team_auth_revision as revision,
             md5(coalesce((
               select string_agg(concat(ur.role_id, ':', r.id, ':', md5(coalesce(r.permissions::text, ''))), ','
                                order by ur.role_id)
                 from user_roles ur
                 join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
                where ur.tenant_id = ${tenantId} and ur.user_id = ${userId}
                  and (ur.valid_until is null or ur.valid_until > now())
             ), '')) as "authFingerprint"
        from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
         and ${allowArchived
           ? this.database.unsafe(`w.status in ('active', 'archived')`)
           : this.database.unsafe(`w.status = 'active'`)}
         -- 评审 M5：成员变更会 bump team_auth_revision 即时失效缓存，但用户级
         -- 停用不动修订号——把「用户仍活跃」并入探测条件，否则缓存条目最长
         -- 会把已停用用户的读权限再放行一个 TTL。
         and exists (
           select 1 from users u
            where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
         )
         and exists (
           select 1 from tenants t
            where t.id = ${tenantId} and t.status = 'active'
         )
    `
    if (!row) throw notFound('工作空间不存在、已归档或当前用户不可用')
    // Key includes tenant and the status track so a future multi-tenant
    // deployment cannot mix entries and, more importantly, an active-only
    // (execution) probe can never be satisfied by a cached archived-read
    // grant of the same viewer.
    const key = `${tenantId}:${workspaceId}:${userId}:${allowArchived ? 'archived' : 'active'}`
    const cached = this.teamReadAccessCache.get(key)
    if (cached
      && cached.revision === row.revision
      && cached.authFingerprint === row.authFingerprint
      && Date.now() - cached.checkedAt < (options.ttlMs ?? this.streamAccessTtlMs)) {
      return
    }
    await this.authorizeWorkbench({ userId, workspaceId, allowArchived })
    this.setStreamAccessCache(key, { revision: row.revision, authFingerprint: row.authFingerprint, checkedAt: Date.now() }, options.ttlMs ?? this.streamAccessTtlMs)
  }

  /**
   * Bounds the in-process stream-access cache. Entries expire by TTL but were
   * never evicted, so a long-lived process accumulated one entry per
   * (tenant, workspace, viewer) pair forever. Sweep expired entries once the
   * map grows past a threshold and hard-cap the size as a backstop; the cache
   * is only a latency optimization, so dropping entries is always safe.
   */
  private setStreamAccessCache(key: string, entry: { revision: number; authFingerprint: string; checkedAt: number }, ttlMs: number) {
    if (this.teamReadAccessCache.size >= STREAM_ACCESS_CACHE_SWEEP_THRESHOLD) {
      const now = Date.now()
      for (const [existingKey, existing] of this.teamReadAccessCache) {
        if (now - existing.checkedAt >= ttlMs) this.teamReadAccessCache.delete(existingKey)
      }
      if (this.teamReadAccessCache.size >= STREAM_ACCESS_CACHE_MAX_ENTRIES) {
        const oldest = this.teamReadAccessCache.keys().next()
        if (!oldest.done) this.teamReadAccessCache.delete(oldest.value)
      }
    }
    this.teamReadAccessCache.set(key, entry)
  }

  /**
   * Re-checks the agent's visibility (RO-S2) at write time (1A-T4): the
   * candidate picker filters by visibility, but a caller can submit an
   * agent id directly, so the add path must not rely on the picker for
   * authorization. Mirrors the authorizeRuntime check.
   */
  async assertAgentVersionVisibleToUser(agentVersionId: string, userId: string) {
    const agent = await this.requireAgentVersion(agentVersionId)
    if (!await isVisibleToUser(this.database, 'agent', agent.agentId, userId)) {
      throw authorizationDenied('你不在所选 Agent 的可见范围内，不可使用')
    }
    return agent
  }

  /**
   * Structural dependency validation shared by runtime authorization and the
   * team agent-member join/upgrade/enable flows (1A-T4): the agent version
   * must be published and must be able to provide every built-in tool its
   * selected skills require (web search must be enabled on the version). Returns
   * the loaded agent version and the resolved skill versions so callers can
   * build capability grant sources without duplicating the resolution logic.
   */
  /** 执行前复核用：会话创建时选择的根 Skill（创建后不再改变）；没有选择时为 null。 */
  async sessionSelectedSkillReference(sessionId: string): Promise<string | null> {
    const [row] = await this.database<{ reference: string | null }[]>`
      select sv.skill_id || '@' || sv.version as reference
        from sessions s
        join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.selected_skill_version_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
    `
    return row?.reference ?? null
  }

  /**
   * 批量校验指定团队空间（active 或 archived）对用户的读权并返回成员角色，
   * 供 `GET /tasks` 列表附带 `currentUserRole` 与失权过滤复用，替代逐空间查询。
   * 同时实时校验用户与租户 active 及 `workbench:use` 权限，保持与 `canReadWorkspaceObject` 一致。
   */
  async resolveReadableTeamRoles(
    workspaceIds: string[],
    userId: string,
  ): Promise<Map<string, TeamMemberRole>> {
    const ids = unique(workspaceIds)
    const result = new Map<string, TeamMemberRole>()
    if (ids.length === 0) return result
    const rows = await this.database<{ workspaceId: string; role: TeamMemberRole }[]>`
      select wm.workspace_id as "workspaceId", wm.member_role as role
        from workspace_members wm
        join workspaces w on w.tenant_id = wm.tenant_id and w.id = wm.workspace_id
       where wm.tenant_id = ${tenantId}
         and wm.user_id = ${userId}
         and wm.workspace_id = any(${ids})
         and w.workspace_type = 'team'
         and w.status in ('active', 'archived')
         and exists (
           select 1 from users u
             join tenants t on t.id = u.tenant_id and t.status = 'active'
            where u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
         )
         and exists (
           select 1 from user_roles ur
             join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
            where ur.tenant_id = wm.tenant_id and ur.user_id = wm.user_id
              and (ur.valid_until is null or ur.valid_until > now())
              and coalesce(r.permissions, '[]'::jsonb) ? 'workbench:use'
         )
    `
    for (const row of rows) result.set(row.workspaceId, row.role)
    return result
  }

  async assertAgentDependencyClosure(
    agentVersionId: string,
    additionalSkillReferences: string[] = [],
  ): Promise<{ agent: AgentAuthorizationRow; skillVersions: CapabilityVersion[] }> {
    const agent = await this.requireAgentVersion(agentVersionId)
    const skillVersions = await this.resolveSkillVersions(
      mergeSkillReferences(agent.skillReferences, additionalSkillReferences),
    )
    await this.assertCapabilitiesApproved(agentVersionId)
    const missingSkillTools = unavailableSkillTools(skillVersions.flatMap(skill => skill.toolReferences ?? []), agent)
    if (missingSkillTools.length) {
      throw authorizationDenied(`所选 Skill 需要的工具不可用：${missingSkillTools.join('、')}`, { status: 422, code: 'invalid_request', suggestion: '按提示调整输入内容或文件后重新提交。' })
    }
    return { agent, skillVersions }
  }

  /** 能力授权（RO-S3）：版本声明的能力须全部已批准，否则拒绝执行。 */
  private async assertCapabilitiesApproved(agentVersionId: string) {
    const unapproved = await unapprovedCapabilityLabels(this.database, agentVersionId)
    if (unapproved.length) throw authorizationDenied(`Agent 有未批准的能力：${unapproved.join('、')}`)
  }

  /** Includes draft trial Attempts, whose admin purpose skips normal Workspace authorization. */
  async requireActiveAgentPrincipal(agentVersionId: string): Promise<void> {
    const [row] = await this.database<{ id: string }[]>`
      select ep.id from agent_versions av
      join execution_principals ep on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id
       where av.tenant_id = ${tenantId} and av.id = ${agentVersionId}
         and ep.kind = 'agent' and ep.status = 'active'
    `
    if (!row) throw authorizationDenied('Agent 执行身份不存在或已停用')
  }

  /** Admin release trials have no employee Workspace but still run as the Agent. */
  async assertAgentPrincipalSnapshot(agentVersionId: string, roleIds: string[], dataScopes: string[]): Promise<void> {
    const principal = await this.requireAgentPrincipalGrants(agentVersionId)
    // 数据范围已停用（RO-S1）：只复核角色，旧快照中的 dataScopes 忽略。
    void dataScopes
    if (roleIds.some(role => !principal.roleIds.includes(role))) {
      throw authorizationDenied('Agent 身份的角色已撤销')
    }
    await this.assertCapabilitiesApproved(agentVersionId)
    const [version] = await this.database<{ agentSpec: SpecCapabilities }[]>`
      select agent_spec as "agentSpec"
        from agent_versions
       where tenant_id = ${tenantId} and id = ${agentVersionId}
    `
    if (!version) throw authorizationDenied('试运行的 Agent Version 不存在')
    const skillVersions = await this.resolveSkillVersions(version.agentSpec.capabilities.skills)
    const missingSkillTools = unavailableSkillTools(skillVersions.flatMap(skill => skill.toolReferences ?? []),
      capabilityFlagsFromSpec(version.agentSpec.capabilities))
    if (missingSkillTools.length) {
      throw authorizationDenied(`所选 Skill 需要的工具不可用：${missingSkillTools.join('、')}`)
    }
  }

  /**
   * S3 validation: the decision a release trial runs under, in the same shape as an
   * employee run so both share one Manifest builder. The Agent works with its own current
   * grants, capped by what its audience could reach (see resolveAudienceCeiling); never
   * the admin's roles. There is no workspace.
   */
  async authorizeReleaseTrial(input: { userId: string; agentVersionId: string }): Promise<RuntimeAuthorizationDecision> {
    const principal = await this.requireAgentPrincipalGrants(input.agentVersionId)
    const scope = await resolveAudienceCeiling(this.database, principal.agentId, principal)
    await this.assertAgentPrincipalSnapshot(input.agentVersionId, scope.roleIds, scope.dataScopes)
    return {
      userId: input.userId,
      workspaceId: null,
      executorPrincipalId: principal.id,
      executorAuthorizationVersion: principal.authorizationVersion,
      roleIds: scope.roleIds,
      permissions: await this.permissionsForRoles(scope.roleIds),
      dataScopes: scope.dataScopes,
      agentVersionId: input.agentVersionId,
    }
  }

  /** The roles and scopes a release trial runs with: the Agent's grants under the audience ceiling. */
  async resolveAgentPrincipalTrialScope(agentVersionId: string): Promise<AudienceCeiling> {
    const principal = await this.requireAgentPrincipalGrants(agentVersionId)
    return resolveAudienceCeiling(this.database, principal.agentId, principal)
  }

  private async requireAgentPrincipalGrants(agentVersionId: string): Promise<{
    id: string
    agentId: string
    authorizationVersion: number
    roleIds: string[]
    dataScopes: string[]
  }> {
    const [row] = await this.database<{
      id: string
      agentId: string
      authorizationVersion: number
      roleIds: string[]
      dataScopes: string[]
    }[]>`
      select ep.id, ep.agent_id as "agentId", ep.authorization_version as "authorizationVersion",
             -- 岗位角色已删除（RO-S3）：Agent 只用已批准的能力，不持有角色。
             '[]'::jsonb as "roleIds",
             -- 数据范围已停用（角色与组织架构权限方案 RO1，RO-S1）：不再读取 agent_principal_scope_grants。
             '[]'::jsonb as "dataScopes"
        from agent_versions av
        join execution_principals ep on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id
       where av.tenant_id = ${tenantId} and av.id = ${agentVersionId}
         and ep.kind = 'agent' and ep.status = 'active'
    `
    if (!row) throw authorizationDenied('Agent 执行身份不存在或已停用')
    return row
  }

  /**
   * Read-only workspace type lookup for team-branch routing (1A-T4 session
   * start). Returns 'team' only when the user is a member of that team
   * workspace, so non-members and personal-space edge cases keep the exact
   * existing conversation-path behavior; personal owners get 'personal' and
   * everything else falls through as null.
   */
  async resolveWorkspaceType(
    workspaceId: string | null | undefined,
    userId: string,
  ): Promise<'personal' | 'team' | null> {
    const id = normalizeWorkspaceId(workspaceId)
    if (!id) return null
    const [row] = await this.database<{ type: 'personal' | 'team' }[]>`
      select w.workspace_type as type from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${id} and w.status = 'active'
         and (
           (w.workspace_type = 'personal' and w.created_by = ${userId})
           or (
             w.workspace_type = 'team'
             and exists (
               select 1 from workspace_members wm
                where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                  and wm.user_id = ${userId}
             )
           )
         )
    `
    return row?.type ?? null
  }

  /** 服务层模块权限复核（功能规则第 13 节），只认本地授予的角色。 */
  async requireAdminModule(userId: string, module: AdminModule, level: AdminLevel) {
    return requireAdminModuleActor(this.database, userId, module, level)
  }

  /** 能使用管理端模块功能或管理助手（持有任一模块管理权限）。 */
  async requireAdminAccess(userId: string) {
    return requireAdminAccessActor(this.database, userId)
  }

  /** 本地授予的权限码，供按模块过滤读取结果（例如管理助手的状态查询）。 */
  async localAdminPermissions(userId: string) {
    return loadLocalAdminPermissions(this.database, userId)
  }

  /**
   * 管理端 Run 的用途对应的权限（功能规则第 13 节）：`admin-assistant` 只需能使用管理助手；
   * 专用 Run 需要所属模块的修改权限。未知用途拒绝。
   */
  async requireAdminRunPurpose(userId: string, purpose: string) {
    if (purpose === 'admin-assistant') return this.requireAdminAccess(userId)
    const module = adminModuleForPurpose(purpose)
    if (!module) throw authorizationDenied(`未登记权限归属的管理 Run 用途：${purpose}`)
    return this.requireAdminModule(userId, module, 'write')
  }

  /**
   * Building block, not a complete identity check: verifies only that the
   * given user holds one of `allowedRoles` in the given team workspace.
   * Callers must compose it with `authorizeWorkbench` (or an equivalent
   * identity check) to satisfy the 员工有效身份 requirement — this method
   * does not verify the user exists or is an active employee. Personal
   * workspaces are intentionally a no-op (team role checks do not apply).
   *
   * 3-T1 dual track. The default (`purpose` omitted or `'execution'`) keeps
   * the pre-batch-3 semantics: an archived workspace is rejected even for the
   * owner, so a write path that does not state its purpose stays fail-closed.
   * `{ purpose: 'read' }` is the explicit read track and additionally accepts
   * an archived workspace for CURRENT members; removed members and unknown
   * workspaces still get the same non-enumerable "不是成员" wording.
   */
  async requireTeamRole(
    workspaceId: string,
    userId: string,
    allowedRoles: TeamMemberRole[],
    options: TeamRoleOptions = {},
  ) {
    const allowArchived = options.purpose === 'read'
    const [workspace] = await this.database<{ type: 'personal' | 'team' }[]>`
      select w.workspace_type as type from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
         and ${allowArchived
           ? this.database.unsafe(`w.status in ('active', 'archived')`)
           : this.database.unsafe(`w.status = 'active'`)}
    `
    if (!workspace) throw workspaceAccessDenied()
    if (workspace.type === 'personal') return
    const [member] = await this.database<{ role: TeamMemberRole }[]>`
      select wm.member_role as role from workspace_members wm
       where wm.tenant_id = ${tenantId} and wm.workspace_id = ${workspaceId}
         and wm.user_id = ${userId}
    `
    if (!member) throw workspaceAccessDenied()
    if (!allowedRoles.includes(member.role)) {
      // 类型化拒绝（批次 4 评审 S2）：原先抛裸 Error，HTTP 层会把它分类成 500，
      // 调用方只能靠匹配中文消息前缀来兜。消息文本保持不变，仍满足既有调用点
      // （`workspace-member-routes.ts` 的 `isTeamRoleDenial`）与既有断言。
      throw authorizationDenied(`当前用户角色无权执行此操作（允许角色：${allowedRoles.join('、')}）`)
    }
  }

  /**
   * Current member role lookup for the read track (TW-10): returns the caller's
   * role in an active or archived team workspace; null for personal workspaces,
   * non-members and missing workspaces. Never throws — callers use it to
   * annotate a response after requireTeamRole has already gated access.
   */
  async teamRoleOf(workspaceId: string | null | undefined, userId: string): Promise<TeamMemberRole | null> {
    const id = normalizeWorkspaceId(workspaceId)
    if (!id) return null
    const [row] = await this.database<{ role: TeamMemberRole }[]>`
      select wm.member_role as role
        from workspace_members wm
        join workspaces w on w.tenant_id = wm.tenant_id and w.id = wm.workspace_id
       where wm.tenant_id = ${tenantId} and wm.workspace_id = ${id}
         and wm.user_id = ${userId}
         and w.workspace_type = 'team' and w.status in ('active', 'archived')
    `
    return row?.role ?? null
  }

  async resolveWorkspaceOwner(workspaceId: string) {
    const rows = await this.database<{ userId: string }[]>`
      select wm.user_id as "userId" from workspace_members wm
       where wm.tenant_id = ${tenantId} and wm.workspace_id = ${workspaceId}
         and wm.member_role = 'owner'
    `
    if (rows.length !== 1) {
      throw new Error(`工作空间创建人异常：需要且仅需要一名创建人，当前有 ${rows.length} 名`)
    }
    return rows[0].userId
  }

  private async requireIdentity(userId: string, sessionRoleIds?: string[]): Promise<IdentityRow> {
    if (sessionRoleIds !== undefined) {
      const requestedRoleIds = unique(sessionRoleIds)
      if (requestedRoleIds.length === 0) {
        const [user] = await this.database<{ id: string }[]>`
          select u.id from users u
           where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
             and exists (select 1 from tenants t where t.id = u.tenant_id and t.status = 'active')
        `
        if (!user) throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
        return { id: user.id, roleIds: [], permissions: [] }
      }
      const [row] = await this.database<{ id: string; roleIds: string[]; permissions: string[] }[]>`
        select u.id,
               coalesce(jsonb_agg(distinct r.id) filter (where r.id is not null), '[]') as "roleIds",
               coalesce(jsonb_agg(distinct permission.value) filter (where permission.value is not null), '[]') as permissions
          from users u
          left join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
            and (ur.valid_until is null or ur.valid_until > now())
          left join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id
            and r.status = 'active' and r.id = any(${requestedRoleIds})
          left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
         where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
           and exists (select 1 from tenants t where t.id = u.tenant_id and t.status = 'active')
         group by u.id
      `
      if (!row) throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
      return row
    }
    const [row] = await this.database<{ id: string; roleIds: string[]; permissions: string[] }[]>`
      select u.id,
             coalesce(jsonb_agg(distinct r.id) filter (where r.id is not null), '[]') as "roleIds",
             coalesce(jsonb_agg(distinct permission.value) filter (where permission.value is not null), '[]') as permissions
        from users u
        left join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
          and (ur.valid_until is null or ur.valid_until > now())
        left join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id
          and r.status = 'active'
        left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
       where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
         and exists (select 1 from tenants t where t.id = u.tenant_id and t.status = 'active')
       group by u.id
    `
    if (!row) throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
    return row
  }

  /** 合并 requireIdentity 与 requireWorkspaceMembership 为单条 SQL。 */
  private async loadIdentityAndWorkspace(
    userId: string,
    workspaceId: string,
    allowArchived: boolean,
    sessionRoleIds?: string[],
  ): Promise<{ identity: IdentityRow; workspaceType: 'personal' | 'team' | null }> {
    const requestedRoleIds = sessionRoleIds !== undefined ? unique(sessionRoleIds) : null
    const filterByRoleIds = requestedRoleIds !== null
    const roleFilterArray = requestedRoleIds ?? []
    const [row] = await this.database<{
      id: string
      roleIds: string[]
      permissions: string[]
      workspaceType: 'personal' | 'team' | null
    }[]>`
      select u.id,
             coalesce(authz."roleIds", '[]'::jsonb) as "roleIds",
             coalesce(authz.permissions, '[]'::jsonb) as permissions,
             (
               select w.workspace_type from workspaces w
                where w.tenant_id = u.tenant_id and w.id = ${workspaceId}
                  and ${allowArchived
                    ? this.database.unsafe(`w.status in ('active', 'archived')`)
                    : this.database.unsafe(`w.status = 'active'`)}
                  and (
                    (w.workspace_type = 'personal' and w.created_by = u.id)
                    or (
                      w.workspace_type = 'team'
                      and exists (
                        select 1 from workspace_members wm
                         where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                           and wm.user_id = u.id
                      )
                    )
                  )
             ) as "workspaceType"
        from users u
        left join lateral (
          select coalesce(jsonb_agg(distinct r.id) filter (where r.id is not null), '[]'::jsonb) as "roleIds",
                 coalesce(jsonb_agg(distinct permission.value) filter (where permission.value is not null), '[]'::jsonb) as permissions
            from user_roles ur
            join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
            left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
           where ur.tenant_id = u.tenant_id and ur.user_id = u.id
             and (ur.valid_until is null or ur.valid_until > now())
             and (not ${filterByRoleIds} or r.id = any(${roleFilterArray}::text[]))
        ) authz on true
       where u.tenant_id = ${tenantId} and u.id = ${userId} and u.status = 'active'
         and exists (select 1 from tenants t where t.id = u.tenant_id and t.status = 'active')
    `
    if (!row) throw authorizationDenied('当前用户不存在、已停用或所属企业不可用')
    return {
      identity: { id: row.id, roleIds: row.roleIds, permissions: row.permissions },
      workspaceType: row.workspaceType,
    }
  }

  /**
   * AG-03 上限交集后的权限重算：permissions 是角色的派生集合，scope
   * ceiling 裁掉角色后，被裁角色贡献的权限也必须随之掉出返回值。
   * 无上限路径不调用本方法，交互行为不变。
   */
  private async permissionsForRoles(roleIds: string[]): Promise<string[]> {
    if (roleIds.length === 0) return []
    const rows = await this.database<{ permissions: string[] }[]>`
      select coalesce(array_agg(distinct permission.value) filter (where permission.value is not null), '{}') as permissions
        from roles r
        left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
       where r.tenant_id = ${tenantId} and r.status = 'active'
         and r.id in ${this.database(roleIds)}
    `
    return unique(rows.flatMap(row => row.permissions))
  }

  /**
   * Membership predicate for `authorizeWorkbench`. `allowArchived` is the
   * explicit read-track opt-in (3-T1): the default is active-only, so every
   * execution caller and every route that does not decide its purpose keeps
   * rejecting an archived team workspace. Personal ownership and team
   * membership themselves are status-agnostic; only the requested workspace
   * status set changes.
   */
  private async requireWorkspaceMembership(userId: string, workspaceId: string, allowArchived = false) {
    const [row] = await this.database<{ id: string; type: 'personal' | 'team' }[]>`
      select w.id, w.workspace_type as type from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
         and ${allowArchived
           ? this.database.unsafe(`w.status in ('active', 'archived')`)
           : this.database.unsafe(`w.status = 'active'`)}
         and (
           (w.workspace_type = 'personal' and w.created_by = ${userId})
           or (
             w.workspace_type = 'team'
             and exists (
               select 1 from workspace_members wm
                where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id
                  and wm.user_id = ${userId}
             )
           )
         )
    `
    if (!row) throw workspaceAccessDenied()
    return row.type
  }

  /**
   * 项目空间 S0：团队空间全体现任成员共同持有的数据范围。每位成员的范围
   * 与 resolveDataScopes 同口径（本人授予 ∪ 有效角色授予 ∪ 空间授予）；停用账号不能
   * 读取任何内容，不计入。成员变动推进 team_auth_revision，执行前复核据此收紧在途任务。
   * `includeUserId` 用于添加成员前预览：把候选人视为成员计算。
   */
  /**
   * 尚未创建的团队空间的成员共同数据范围（新建空间时预览数据范围影响）：与
   * `resolveTeamCommonDataScopes` 同一口径，只是成员为给定员工且还没有空间级授权。
   */
  async resolveCommonDataScopesForUsers(userIds: string[]): Promise<string[]> {
    // 数据范围已停用（角色与组织架构权限方案 RO1，RO-S1）：没有任何范围可交集。
    void userIds
    return []
  }

  async resolveTeamCommonDataScopes(workspaceId: string, options: { includeUserId?: string } = {}): Promise<string[]> {
    // 数据范围已停用（RO-S1）。
    void workspaceId
    void options
    return []
  }

  private async resolveDataScopes(
    identity: IdentityRow,
    workspaceId: string | null,
    sessionDataScopes?: string[],
  ): Promise<string[]> {
    // 数据范围已停用（角色与组织架构权限方案 RO1，RO-S1）：不再读取 data_scope_grants，
    // 也不沿用会话缓存中的旧范围。字段保留到 RO-S6 清理。
    void identity
    void workspaceId
    void sessionDataScopes
    return []
  }

  private async requireAgentVersion(versionId: string): Promise<AgentAuthorizationRow> {
    const [row] = await this.database<(Omit<AgentAuthorizationRow, AgentCapabilityField> & { agentSpec: SpecCapabilities })[]>`
      select av.agent_id as "agentId", av.id as "versionId", av.agent_spec #> '{capabilities,skills}' as "skillReferences",
             av.agent_spec as "agentSpec"
        from agent_versions av
        join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
        join execution_principals ep on ep.tenant_id = a.tenant_id and ep.agent_id = a.id
          and ep.kind = 'agent' and ep.status = 'active'
       where av.tenant_id = ${tenantId} and av.id = ${versionId}
         and av.status = 'published' and a.status = 'published'
    `
    if (!row) throw authorizationDenied('Agent Version 不存在、未发布或 Agent 执行身份已停用')
    const { agentSpec, ...rest } = row
    return { ...rest, ...capabilityFlagsFromSpec(agentSpec.capabilities) }
  }

  /** 一次查询解析全部 Skill 引用；任一引用不可用时按引用顺序报告第一个。 */
  private async resolveSkillVersions(references: string[]): Promise<CapabilityVersion[]> {
    const parsed = unique(references).map(reference => ({ reference, ...parseReference(reference, 'Skill') }))
    if (parsed.length === 0) return []
    const rows = await this.database<{ skillId: string; version: string; versionId: string; toolReferences: string[] }[]>`
      select s.id as "skillId", sv.version, sv.id as "versionId", sv.tool_refs as "toolReferences" from skills s
      join skill_versions sv on sv.tenant_id = s.tenant_id and sv.skill_id = s.id
       where s.tenant_id = ${tenantId}
         and (s.id, sv.version) in (select * from unnest(${parsed.map(item => item.id)}::text[], ${parsed.map(item => item.version)}::text[]))
         and s.status = 'published' and sv.status = 'published'
    `
    const byKey = new Map(rows.map(row => [`${row.skillId}\u0000${row.version}`, row]))
    return parsed.map(({ reference, id, version }) => {
      const row = byKey.get(`${id}\u0000${version}`)
      if (!row) throw authorizationDenied(`Skill 不存在、未发布或已停用：${reference}`, { status: 404, code: 'resource_not_found', suggestion: '返回列表确认对象仍存在，然后重新选择。' })
      return { reference, versionId: row.versionId, toolReferences: row.toolReferences }
    })
  }

  /** 一次查询取空间的 Agent 与 Skill 授权，再按 Agent、Skill 顺序复核（拒绝文案不变）。 */
  private async requireWorkspaceCapabilities(
    workspaceId: string,
    required: Partial<Record<'agent' | 'skill', CapabilityVersion[]>>,
  ) {
    const types = (['agent', 'skill'] as const).filter(type => (required[type]?.length ?? 0) > 0)
    if (types.length === 0) return
    const rows = await this.database<{ capabilityType: 'agent' | 'skill'; capabilityVersionId: string }[]>`
      select capability_type as "capabilityType", capability_version_id as "capabilityVersionId"
        from workspace_capability_grants
       where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
         and capability_type = any(${types}::text[])
    `
    for (const capabilityType of types) {
      const allowed = new Set(rows.filter(row => row.capabilityType === capabilityType).map(row => row.capabilityVersionId))
      if (allowed.size === 0) {
        // 5-T4 发现、父代理修复：「未配置…授权」不匹配任何一条授权正则，此前落 500；
        // 语义上就是「该空间没有这项能力授权」，属授权拒绝，现类型化为 403。
        throw authorizationDenied(`工作空间未配置${capabilityLabel(capabilityType)}授权`)
      }
      const denied = required[capabilityType]!.filter(capability => !allowed.has(capability.versionId))
      if (denied.length) {
        throw authorizationDenied(`工作空间未授权${capabilityLabel(capabilityType)}：${denied.map(item => item.reference).join('、')}`)
      }
    }
  }

  private async recordDecision(
    actorId: string,
    objectId: string,
    action: string,
    result: 'blocked',
    error: unknown,
  ) {
    const detail = error instanceof Error ? error.message : String(error)
    await this.database`
      insert into audit_events (
        id, tenant_id, actor_type, actor_id, action, object_type, object_id,
        result, trace_id, safe_context, executor_principal_id
      ) values (
        ${`audit-authorization-${randomUUID()}`}, ${tenantId}, 'user', ${actorId}, ${action},
        'authorization', ${objectId}, ${result}, ${`trace-authorization-${randomUUID()}`},
        ${this.database.json({ detail: redactSensitiveText(detail) })},
        (select ep.id from agent_versions av
          join execution_principals ep on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id
         where av.tenant_id = ${tenantId} and av.id = ${objectId})
      )
    `
  }
}

function parseReference(reference: string, label: string) {
  const separator = reference.lastIndexOf('@')
  if (separator <= 0 || separator === reference.length - 1) {
    throw invalidRequest(`${label}引用必须锁定版本：${reference}`)
  }
  return { id: reference.slice(0, separator), version: reference.slice(separator + 1) }
}

function tryParseReferenceId(reference: string | null | undefined): string | null {
  if (!reference) return null
  const separator = reference.lastIndexOf('@')
  if (separator <= 0 || separator === reference.length - 1) return null
  return reference.slice(0, separator)
}

function validateWorkspaceCapabilities(
  rows: ReadonlyArray<{ capabilityType: 'agent' | 'skill'; capabilityVersionId: string }>,
  required: Partial<Record<'agent' | 'skill', CapabilityVersion[]>>,
) {
  const types = (['agent', 'skill'] as const).filter(type => (required[type]?.length ?? 0) > 0)
  for (const capabilityType of types) {
    const allowed = new Set(rows.filter(row => row.capabilityType === capabilityType).map(row => row.capabilityVersionId))
    if (allowed.size === 0) {
      throw authorizationDenied(`工作空间未配置${capabilityLabel(capabilityType)}授权`)
    }
    const denied = required[capabilityType]!.filter(capability => !allowed.has(capability.versionId))
    if (denied.length) {
      throw authorizationDenied(`工作空间未授权${capabilityLabel(capabilityType)}：${denied.map(item => item.reference).join('、')}`)
    }
  }
}


function unique(values: string[]) {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))]
}

function mergeSkillReferences(base: string[], additional: string[]) {
  const references = new Map<string, string>()
  for (const reference of [...base, ...additional]) {
    const normalized = reference.trim()
    const { id } = parseReference(normalized, 'Skill')
    references.set(id, normalized)
  }
  return [...references.values()]
}

function capabilityLabel(type: 'agent' | 'skill') {
  return type === 'agent' ? 'Agent' : 'Skill'
}
