import { tenantId } from '../../domain/tenant.ts'
import { capabilityFlagsFromSpec, mergeCapabilityFlags, normalizeCapabilityFlags, type AgentCapabilityFlags } from '../../domain/agent-capabilities.ts'
import { assertDraftCopyPlan } from './agent-draft-copy-policy.ts'
import { randomUUID } from 'node:crypto'

import type {
  AgentDefinition,
  AgentMcpScope,
  AgentSummary,
  AgentVersionRecord,
  CreateAgentDraftInput,
  PublishStatus,
  UpdateAgentDraftInput,
} from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { PostgresSkillService } from '../skill/postgres-skill-service.ts'
import type { McpScopePort } from '../tool/postgres-mcp-connector-service.ts'
import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { requireAdminModuleActor } from '../authorization/admin-actor.ts'
import { assertAgentCapabilityWithinActor, autoApproveCapabilities } from './agent-access-service.ts'
import { KNOWLEDGE_CAPABILITY, declaredCapabilityKeys } from '../authorization/agent-capability-approvals.ts'
import { agentSpecFromConfiguration } from './agent-spec.ts'
import { normalizeAgentMcpScope } from '../tool/agent-mcp-scope.ts'
import { agentVersionOrderDesc, nextAgentVersion } from './agent-version-number.ts'
import { accessDenied, dependencyUnavailable, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { appendAgentAudit } from './agent-audit.ts'
import {
  assertAgentMutationRevision, assertConfiguration, assertSkillToolsAvailable, visibilityLabels, insertDraftVersion,
  mergeSkillReferences, normalizeConfiguration, readAgentRows, readVersionRows, toAgentDefinition, toVersionRecord,
  versionDefinitionValues, type AgentRow,
} from './agent-rows.ts'
import {
  listWorkbenchAgentEntries, listWorkspaceAgentCandidates, toWorkbenchAgent,
  type WorkbenchAgentDefinition, type WorkspaceAgentCandidate,
} from './agent-workbench-directory.ts'
import { buildRuntimeSnapshot, type RuntimeAgentSnapshot, type RuntimeSnapshotRunContext } from './agent-runtime-snapshot.ts'
import { normalizeVisibility, replaceVisibility } from '../authorization/resource-visibility.ts'

export { AGENT_APPROVAL_MODE, type RuntimeAgentSnapshot } from './agent-runtime-snapshot.ts'
export { DEFAULT_WORKBENCH_AGENT_ID, PROJECT_PLANNER_AGENT_ID, type WorkbenchAgentDefinition, type WorkspaceAgentCandidate } from './agent-workbench-directory.ts'
export { splitSkillReferences } from './agent-rows.ts'

export interface AgentJoinedWorkspaceRecord {
  workspaceId: string
  workspaceName: string
  workspaceType: 'personal' | 'team'
  workspaceStatus: string
  memberStatus: 'available' | 'disabled'
  version: string
  addedBy: string
  createdAt: string
}

export interface AgentPrincipalGovernance {
  principalId: string
  agentId: string
  status: 'active' | 'disabled'
  authorizationVersion: number
}

export interface AgentMutationSnapshot {
  agent: AgentDefinition
  revision: string
}

/**
 * Agent 配置与生命周期：创建、编辑草稿、启停、回滚与治理开关。
 * 行读取与映射见 agent-rows.ts，员工侧目录见 agent-workbench-directory.ts，
 * 运行快照见 agent-runtime-snapshot.ts，验证与发布见 agent-validation-service.ts。
 */
export class PostgresAgentService {
  private readonly database: DatabaseClient
  private readonly skillService?: PostgresSkillService
  private readonly mcp?: McpScopePort

  constructor(
    database: DatabaseClient,
    skillService?: PostgresSkillService,
    mcp?: McpScopePort,
  ) {
    this.database = database
    this.skillService = skillService
    this.mcp = mcp
  }

  /** 管理端列表：只返回列表需要的字段，不带 SOUL.md、AGENTS.md 等正文。 */
  async listAgentSummaries(): Promise<AgentSummary[]> {
    const rows = await this.database<(Omit<AgentSummary, 'visibility' | 'updatedAt' | 'revision' | 'pendingVersionStatus' | 'status'> & {
      persistedStatus: PublishStatus; draftVersionId: string | null; versionStatus: string; updatedAt: Date; revision: number
    })[]>`
      select a.id, av.agent_spec #>> '{metadata,name}' as name, av.agent_spec #>> '{metadata,description}' as description,
             owner.display_name as owner, coalesce(owner.department_id, '未分配部门') as department,
             a.allow_workspace_join as "allowWorkspaceJoin",
             a.status as "persistedStatus", a.draft_version_id as "draftVersionId",
             av.version, av.status as "versionStatus", active.version as "activeVersion",
             a.revision, a.updated_at as "updatedAt"
        from agents a
        join users owner on owner.tenant_id = a.tenant_id and owner.id = a.owner_user_id
        join agent_versions av on av.tenant_id = a.tenant_id and av.id = coalesce(a.draft_version_id, a.active_version_id)
        left join agent_versions active on active.tenant_id = a.tenant_id and active.id = a.active_version_id
       where a.tenant_id = ${tenantId}
       order by a.updated_at desc
    `
    const labels = await visibilityLabels(this.database, rows.map(row => row.id))
    return rows.map(({ persistedStatus, draftVersionId, versionStatus, updatedAt, revision, ...row }) => ({
      ...row,
      visibility: labels.get(row.id) ?? '未设置',
      status: persistedStatus === 'disabled' ? 'disabled' : draftVersionId ? 'draft' : persistedStatus,
      activeVersion: row.activeVersion ?? null,
      pendingVersionStatus: draftVersionId && (versionStatus === 'draft' || versionStatus === 'candidate') ? versionStatus : null,
      updatedAt: updatedAt.toISOString(),
      revision: String(revision),
    }))
  }

  /** 完整定义（含工作版本的全部配置）；管理端详情与编辑页使用。 */
  async getAgents(): Promise<AgentDefinition[]> {
    const rows = await this.readAgentRows()
    return rows.map(toAgentDefinition)
  }

  async getAgent(agentId: string): Promise<AgentDefinition> {
    return this.requireAgent(agentId)
  }

  async getAgentPrincipal(agentId: string, sql: DatabaseClient | DatabaseTransaction = this.database): Promise<AgentPrincipalGovernance> {
    const [row] = await sql<{
      principalId: string; agentId: string; status: 'active' | 'disabled'; authorizationVersion: number
    }[]>`
      select ep.id as "principalId", ep.agent_id as "agentId", ep.status,
             ep.authorization_version as "authorizationVersion"
        from execution_principals ep
       where ep.tenant_id = ${tenantId} and ep.kind = 'agent' and ep.agent_id = ${agentId}
    `
    if (!row) throw notFound(`Agent 执行身份不存在：${agentId}`)
    return row
  }

  /** 岗位角色已删除（RO-S3）：与 getAgentPrincipal 相同，保留给发布检查与夹具。 */
  async getAgentExecutionPrincipal(agentId: string, sql: DatabaseClient | DatabaseTransaction = this.database): Promise<AgentPrincipalGovernance> {
    return this.getAgentPrincipal(agentId, sql)
  }

  /** 单个版本；不存在时返回 undefined。 */
  async getAgentVersion(versionId: string): Promise<AgentVersionRecord | undefined> {
    const [version] = await readVersionRows(this.database, this.database`and av.id = ${versionId}`)
    return version ? toVersionRecord(version) : undefined
  }

  /** 某个 Agent 的指定版本号（如 `0.2.0`）；不存在时返回 undefined。 */
  async getAgentVersionByNumber(agentId: string, version: string): Promise<AgentVersionRecord | undefined> {
    const [record] = await readVersionRows(this.database, this.database`and av.agent_id = ${agentId} and av.version = ${version}`)
    return record ? toVersionRecord(record) : undefined
  }

  /**
   * autoApprove=false 用于系统预置（例如 Skill 创建专家）：没有人“开启”这些能力，仍由平台管理员批准。
   */
  async createAgent(input: CreateAgentDraftInput, options: { autoApprove?: boolean } = {}) {
    const actor = await this.requireActor(input.actor)
    const configuration = normalizeConfiguration(input, actor.displayName, actor.department)
    assertConfiguration(configuration)
    // 可见范围（RO-S2）：创建时选填，缺省为无人可见，之后在“权限”中设置。
    const visibility = input.visibility === undefined
      ? { all: false, departments: [], userIds: [] }
      : await normalizeVisibility(this.database, input.visibility, 'Agent 可见范围')
    // 岗位角色已删除（RO-S3）：旧客户端传入的执行授权忽略；能力在“权限”中批准，创建时没有任何批准。
    await this.assertCapabilityReferences(configuration.skills, configuration)
    await this.assertMcpConnectorSelection(configuration.mcpScope)
    const versionId = `agent-version-${randomUUID()}`
    const version = '0.1.0'
    const spec = agentSpecFromConfiguration(configuration, version)

    await this.database.begin(async transaction => {
      await transaction`
        insert into agents (
          id, tenant_id, name, description, welcome_message, owner_user_id, created_by,
          status, draft_version_id
        ) values (
          ${configuration.id}, ${tenantId}, ${configuration.name}, ${configuration.description},
          ${configuration.welcomeMessage}, ${actor.id}, ${actor.id}, 'draft', null
        )
      `
      await replaceVisibility(transaction, 'agent', configuration.id, visibility, actor.id)
      await insertDraftVersion(transaction, {
        id: versionId, agentId: configuration.id, version, configuration, spec, createdBy: actor.id, sourceVersion: null,
      })
      await transaction`
        update agents set draft_version_id = ${versionId}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${configuration.id}
      `
      await appendAgentAudit(transaction, { actorId: actor.id, action: 'agent.create', agentId: configuration.id, detail: `创建 Agent ${version}` })
      // 开启即批准：创建人自己能用的能力（含默认开启的开关与“检索企业知识库”）直接批准。
      if (options.autoApprove !== false) {
        await autoApproveCapabilities(transaction, configuration.id, actor.id,
          [...declaredCapabilityKeys({ agentSpec: spec, mcpScope: configuration.mcpScope ?? null }), KNOWLEDGE_CAPABILITY])
      }
    })
    return this.requireAgentResult(configuration.id, versionId)
  }

  async getMutationSnapshot(agentId: string): Promise<AgentMutationSnapshot> {
    const agent = await this.requireAgent(agentId)
    return { agent, revision: agent.revision ?? '' }
  }

  /**
   * 保存工作草稿（管理端自动保存）。工作版本是可编辑草稿时就地更新，是已发布或已冻结的版本时生成新草稿版本。
   * Skill、联网搜索与 MCP 引用只在相关配置变化时复核；验证前检查与发布事务还会完整复核一次。
   * 已发布 Agent 的名称、说明与欢迎语（agents 表上的展示副本）只随发布或回滚更新，草稿修改不提前对员工生效。
   */
  async updateAgent(
    input: UpdateAgentDraftInput,
    expectedRevision?: string,
    options: { draftCopyOnly?: boolean } = {},
  ) {
    const actor = await this.requireActor(input.actor)
    const [current] = await this.readAgentRows(input.agentId)
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)
    // Access (audience, roles, data scopes) is not draft content; it changes only through updateAccess.
    const configuration = normalizeConfiguration(
      {
        ...input,
        id: input.agentId,
        mcpScope: input.mcpScope ?? current.mcpScope,
        ...mergeCapabilityFlags(input, current),
      },
      current.owner,
      current.department,
    )
    assertConfiguration(configuration)
    if (referencesChanged(current, configuration)) await this.assertCapabilityReferences(configuration.skills, configuration)
    if (mcpScopeChanged(current.mcpScope, configuration.mcpScope)) await this.assertMcpConnectorSelection(configuration.mcpScope)

    let draftVersionId = current.draftVersionId
    await this.database.begin(async transaction => {
      const locked = await this.lockAgentForMutation(transaction, input.agentId)
      if (!locked) throw notFound(`Agent 不存在：${input.agentId}`)
      assertAgentMutationRevision(locked, expectedRevision)
      // 引用只在相对读取时的内容变化时才复核：读取后若被其他保存改过引用（未带修订号时修订检查拦不住），
      // 本次的“未变化”判断已不成立，拒绝而不是跳过复核写入。
      const lockedDefinition = toAgentDefinition(locked)
      if (referencesChanged(current, { skills: lockedDefinition.skills, ...lockedDefinition.capabilities })
        || mcpScopeChanged(current.mcpScope, locked.mcpScope)) {
        throw stateConflict('Agent 配置已变化（可能已被其他管理员或流程修改），请刷新后重新编辑')
      }
      if (options.draftCopyOnly) {
        // 一次确认只能修改现有的可编辑草稿：不生成新版本，也不改已发布的目录信息、当前版本或运行策略。
        if (!locked.draftVersionId || locked.versionStatus !== 'draft') throw authorizationDenied('一次确认仅允许修改现有草稿')
        const draft = toAgentDefinition(locked)
        assertDraftCopyPlan({ ...draft, ...draft.capabilities }, { ...configuration, agentId: input.agentId })
      }
      // A frozen candidate is validated as is (S3); editing it starts a new draft version.
      draftVersionId = locked.draftVersionId && locked.versionStatus === 'draft' ? locked.draftVersionId : null
      if (draftVersionId) {
        const definition = versionDefinitionValues(transaction, configuration,
          agentSpecFromConfiguration(configuration, locked.version, locked.agentSpec))
        await transaction`
          update agent_versions set ${transaction(definition)}
           where tenant_id = ${tenantId} and id = ${draftVersionId} and status = 'draft'
        `
      } else {
        if (!locked.activeVersionId && !locked.draftVersionId) throw stateConflict('Agent 没有可用于创建新版本的版本')
        const latest = await transaction<{ version: string }[]>`
          select version from agent_versions
           where tenant_id = ${tenantId} and agent_id = ${input.agentId}
           order by ${agentVersionOrderDesc(transaction)}
           limit 1
        `
        draftVersionId = `agent-version-${randomUUID()}`
        const newVersion = nextAgentVersion(latest.map(row => row.version), locked.version)
        await insertDraftVersion(transaction, {
          id: draftVersionId, agentId: input.agentId, version: newVersion, configuration,
          spec: agentSpecFromConfiguration(configuration, newVersion, locked.agentSpec),
          createdBy: actor.id, sourceVersion: locked.version,
        })
      }
      // 从未发布的 Agent 没有对员工生效的版本，展示副本跟随草稿；已发布的只随发布或回滚更新。
      const catalog = locked.activeVersionId ? transaction`` : transaction`
        , name = ${configuration.name}, description = ${configuration.description}, welcome_message = ${configuration.welcomeMessage}
      `
      await transaction`
        update agents set draft_version_id = ${draftVersionId}, revision = revision + 1, updated_at = now() ${catalog}
         where tenant_id = ${tenantId} and id = ${input.agentId}
      `
      await appendAgentAudit(transaction, { actorId: actor.id, action: 'agent.draft.update', agentId: input.agentId, detail: '保存 Agent 待发布版本' })
      // 开启即批准：只看本次保存新开启的能力（相对保存前的工作版本），其中编辑人自己能用的直接批准；
      // 之前已声明但未批准或被撤销的能力保持原状，不因无关的保存被重新批准。一次确认的草稿修改不改变能力，不涉及。
      if (!options.draftCopyOnly) {
        const before = new Set(declaredCapabilityKeys({ agentSpec: locked.agentSpec, mcpScope: locked.mcpScope ?? null }))
        const enabled = declaredCapabilityKeys({
          agentSpec: agentSpecFromConfiguration(configuration, locked.version, locked.agentSpec),
          mcpScope: configuration.mcpScope ?? null,
        }).filter(key => !before.has(key))
        await autoApproveCapabilities(transaction, input.agentId, actor.id, enabled)
      }
    })
    if (!draftVersionId) throw new Error('Agent 草稿版本创建失败')
    return this.requireAgentResult(input.agentId, draftVersionId)
  }

  async setStatus(input: {
    agentId: string
    status: Extract<PublishStatus, 'published' | 'disabled'>
    actor: string
  }, expectedRevision?: string) {
    if (input.status !== 'published' && input.status !== 'disabled') throw invalidRequest('状态只能是 published 或 disabled')
    const actor = await this.requireActor(input.actor)
    const [current] = await this.readAgentRows(input.agentId)
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)

    if (input.status === 'disabled') {
      await this.database.begin(async transaction => {
        const locked = await this.lockAgentForMutation(transaction, input.agentId)
        if (!locked) throw notFound(`Agent 不存在：${input.agentId}`)
        assertAgentMutationRevision(locked, expectedRevision)
        // 停用是管理状态切换，与待发布草稿独立：草稿保留并可在治理流程中继续推进，
        // 发布只切换活动版本，不隐式重新启用（见验证与发布）。
        if (!locked.activeVersionId) throw stateConflict('尚未发布的 Agent 不能停用')
        const activeVersionId = locked.activeVersionId
        const updated = await transaction`
          update agents set status = 'disabled', revision = revision + 1, updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.agentId}
             and status = 'published' and active_version_id = ${activeVersionId}
           returning id
        `
        if (!updated.length) throw stateConflict('仅已发布状态的 Agent 可以停用，或状态已变化请刷新后重试')
        await appendAgentAudit(transaction, {
          actorId: actor.id, action: 'agent.disable', agentId: input.agentId,
          detail: `停用当前 Agent（版本 ${activeVersionId}），不影响已创建的运行。`,
        })
      })
      return { agent: await this.requireAgent(input.agentId) }
    }

    // 重新启用只翻转管理状态：与进行中草稿独立（停用期间草稿可继续编辑）。
    // 非停用状态的 published 写入属于"发布"，必须经验证通过后在验证与发布中完成。
    const reenabling = current.persistedStatus === 'disabled' && Boolean(current.activeVersionId)
    if (!reenabling) {
      if (current.draftVersionId) {
        throw stateConflict('草稿必须验证通过后才能发布，不能走状态直改')
      }
      throw stateConflict('当前 Agent 没有可发布草稿，也不处于停用状态')
    }
    // 重新启用等于把 Agent 的能力重新开放给可见角色：能力不能超过操作人（功能规则第 13 节）。
    await assertAgentCapabilityWithinActor(this.database, actor.id, input.agentId)
    await this.database.begin(async transaction => {
      const locked = await this.lockAgentForMutation(transaction, input.agentId)
      if (!locked) throw notFound(`Agent 不存在：${input.agentId}`)
      assertAgentMutationRevision(locked, expectedRevision)
      if (!locked.activeVersionId || locked.persistedStatus !== 'disabled') {
        throw stateConflict('当前 Agent 没有可发布草稿，也不处于停用状态')
      }
      const activeVersionId = locked.activeVersionId
      const updated = await transaction`
        update agents set status = 'published', revision = revision + 1, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.agentId}
           and status = 'disabled' and active_version_id = ${activeVersionId}
         returning id
      `
      if (!updated.length) throw stateConflict('Agent 状态已发生变化，请刷新后重试')
      await appendAgentAudit(transaction, {
        actorId: actor.id, action: 'agent.enable', agentId: input.agentId, detail: `重新启用当前 Agent 版本 ${activeVersionId}。`,
      })
    })
    return { agent: await this.requireAgent(input.agentId) }
  }

  async rollback(input: { agentId: string; version: string; actor: string }, expectedRevision?: string) {
    const actor = await this.requireActor(input.actor)
    const [current] = await this.readAgentRows(input.agentId)
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)
    const [target] = await readVersionRows(this.database, this.database`
      and av.agent_id = ${input.agentId} and av.version = ${input.version} and av.status = 'published'
    `)
    if (!target) throw notFound(`已发布 Agent Version 不存在：${input.agentId}@${input.version}`)
    if (!current.activeVersionId) throw stateConflict('尚未发布的 Agent 不能回滚')
    if (current.activeVersionId === target.id) throw stateConflict(`v${target.version} 已是当前活动版本，无需回滚`)
    // 回滚与保存草稿走同一套引用复核：Skill、联网搜索与 MCP Connector 选择（MCP 在下方事务内加锁复核）。
    await this.assertCapabilityReferences(target.skills, target)
    const note = `活动版本由 v${current.activeVersion ?? '—'} 回滚到 v${target.version}；启停状态与进行中的草稿保持不变。`
    // F-03：回滚只移动活动版本指针。行锁 + 比较活动版本防止与并发发布/回滚交错；
    // 不改变 agents.status（停用中的 Agent 回滚后仍停用），也不停用进行中的草稿及其发布候选。
    await this.database.begin(async transaction => {
      const locked = await this.lockAgentForMutation(transaction, input.agentId)
      if (!locked || locked.activeVersionId !== current.activeVersionId) {
        throw stateConflict('Agent 当前版本已发生变化，请刷新后重试')
      }
      assertAgentMutationRevision(locked, expectedRevision)
      const [stillPublished] = await transaction<{ id: string }[]>`
        select id from agent_versions
         where tenant_id = ${tenantId} and id = ${target.id} and status = 'published'
         for share
      `
      if (!stillPublished) throw notFound(`已发布 Agent Version 不存在：${input.agentId}@${input.version}`)
      await this.assertMcpConnectorSelection(target.mcpScope, transaction)
      const moved = await transaction<{ id: string }[]>`
        update agents set active_version_id = ${target.id}, name = ${target.name},
                          description = ${target.description},
                          welcome_message = ${target.welcomeMessage ?? ''}, revision = revision + 1, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.agentId}
           and active_version_id = ${current.activeVersionId}
        returning id
      `
      if (!moved.length) throw stateConflict('Agent 当前版本已发生变化，请刷新后重试')
      await appendAgentAudit(transaction, { actorId: actor.id, action: 'agent.rollback', agentId: input.agentId, detail: note })
    })
    return { agent: await this.requireAgent(input.agentId) }
  }

  /**
   * 平台治理开关（convergence §1）：关闭后该 Agent 不再出现在团队空间「添加 Agent」
   * 候选，也不能被加入团队空间。只改 `agents.allow_workspace_join`，不触碰版本、
   * 既有成员关联或既有授权来源；`updated_at` 保持不变以免影响 Agent 列表排序。
   */
  async setAgentWorkspaceJoin(input: {
    agentId: string
    allowWorkspaceJoin: boolean
    actor: string
  }): Promise<AgentDefinition> {
    const actor = await this.requireActor(input.actor)
    if (typeof input.allowWorkspaceJoin !== 'boolean') {
      throw invalidRequest('allowWorkspaceJoin 必须为布尔值')
    }
    await this.database.begin(async transaction => {
      const updated = await transaction<{ id: string }[]>`
        update agents set allow_workspace_join = ${input.allowWorkspaceJoin}, revision = revision + 1, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.agentId}
        returning id
      `
      if (!updated.length) throw notFound(`Agent 不存在：${input.agentId}`)
      await appendAgentAudit(transaction, {
        actorId: actor.id, action: 'agent.workspace_join.update', agentId: input.agentId,
        detail: input.allowWorkspaceJoin ? '允许该 Agent 加入团队空间' : '禁止该 Agent 加入团队空间',
      })
    })
    return this.requireAgent(input.agentId)
  }

  /**
   * 只读的「已加入空间」清单（convergence §1，admin Agent 详情页用于评估停用影响）。
   * 已移出的成员不返回；返回的是当前成员关联与固定版本，不返回空间内容。
   */
  async listAgentJoinedWorkspaces(agentId: string): Promise<AgentJoinedWorkspaceRecord[]> {
    const [agent] = await this.database<{ id: string }[]>`
      select id from agents where tenant_id = ${tenantId} and id = ${agentId}
    `
    if (!agent) throw notFound(`Agent 不存在：${agentId}`)
    const rows = await this.database<(Omit<AgentJoinedWorkspaceRecord, 'createdAt'> & { createdAt: Date })[]>`
      select wam.workspace_id as "workspaceId", w.name as "workspaceName",
             w.workspace_type as "workspaceType", w.status as "workspaceStatus",
             wam.status as "memberStatus", av.version,
             wam.added_by as "addedBy", wam.created_at as "createdAt"
        from workspace_agent_members wam
        join workspaces w on w.tenant_id = wam.tenant_id and w.id = wam.workspace_id
        join agent_versions av on av.tenant_id = wam.tenant_id and av.id = wam.agent_version_id
       where wam.tenant_id = ${tenantId}
         and wam.agent_id = ${agentId}
         and wam.status <> 'removed'
       order by wam.created_at desc, wam.id desc
    `
    return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }))
  }

  async listWorkbenchAgents(userId: string, sessionRoleIds?: string[]): Promise<WorkbenchAgentDefinition[]> {
    return (await listWorkbenchAgentEntries(this.database, userId, sessionRoleIds)).map(toWorkbenchAgent)
  }

  /**
   * 员工发起对话或定时任务时选定运行版本。会话中额外选用了 Skill 时，按候选顺序找第一个能提供其所需工具的 Agent；
   * 目录查询已带出当前版本定义，不再逐个查版本。
   */
  async resolveWorkbenchAgentVersion(
    agentId: string | undefined,
    userId: string,
    sessionRoleIds?: string[],
    additionalSkillReferences: string[] = [],
  ): Promise<string> {
    const agents = await listWorkbenchAgentEntries(this.database, userId, sessionRoleIds)
    const candidates = agentId ? agents.filter(agent => agent.id === agentId) : agents
    if (!candidates.length) throw (agentId ? notFound('Agent 不存在或当前用户不可用') : accessDenied('当前用户没有可用 Agent'))
    if (!additionalSkillReferences.length) return candidates[0]!.activeVersionId
    for (const candidate of candidates) {
      try {
        await this.assertCapabilityReferences(
          mergeSkillReferences(candidate.capabilities.skills, additionalSkillReferences),
          capabilityFlagsFromSpec(candidate.capabilities),
        )
        return candidate.activeVersionId
      } catch (error) {
        if (agentId) throw error
      }
    }
    throw invalidRequest('所选 Skill 需要的工具当前没有 Agent 可以提供（例如未开启联网搜索），请联系管理员配置')
  }

  async listWorkspaceAgentCandidates(
    workspaceId: string,
    requesterUserId: string,
    sessionRoleIds?: string[],
  ): Promise<WorkspaceAgentCandidate[]> {
    return listWorkspaceAgentCandidates(this.database, workspaceId, requesterUserId, sessionRoleIds)
  }

  async getRuntimeSnapshot(
    versionId: string,
    additionalSkillReferences: string[] = [],
    run?: RuntimeSnapshotRunContext,
  ): Promise<RuntimeAgentSnapshot> {
    return buildRuntimeSnapshot(
      { database: this.database, skillService: this.skillService, mcp: this.mcp },
      versionId,
      additionalSkillReferences,
      run,
    )
  }

  /** Skill 必须已发布；Skill 需要的内置工具必须能由该 Agent 提供（联网搜索须开启）。 */
  private async assertCapabilityReferences(skills: string[], flags: AgentCapabilityFlags) {
    if (!this.skillService) return
    await this.skillService.assertPublishedReferences(skills)
    // 只校验配置（保存与运行前共用）；执行镜像缺 Python 依赖由运行与 Agent 验证处理，不阻止保存。
    assertSkillToolsAvailable(await this.skillService.resolveRuntimeSkills(skills, { dependencyGaps: 'ignore' }), flags)
  }

  private async requireActor(userId: string, sql: DatabaseClient | DatabaseTransaction = this.database) {
    return requireAdminModuleActor(sql, userId, 'agent', 'write')
  }

  private async readAgentRows(agentId?: string): Promise<AgentRow[]> {
    return readAgentRows(
      this.database,
      agentId ? this.database`and a.id = ${agentId}` : this.database``,
      this.database`order by a.updated_at desc`,
    )
  }

  private async lockAgentForMutation(transaction: DatabaseTransaction, agentId: string): Promise<AgentRow | undefined> {
    const [row] = await readAgentRows(transaction, transaction`and a.id = ${agentId}`, transaction`for update of a, av`)
    return row
  }

  private async requireAgent(agentId: string): Promise<AgentDefinition> {
    const [row] = await this.readAgentRows(agentId)
    if (!row) throw notFound(`Agent 不存在：${agentId}`)
    return toAgentDefinition(row)
  }

  private async assertMcpConnectorSelection(scope: AgentMcpScope | undefined, transaction?: DatabaseTransaction): Promise<void> {
    const normalized = normalizeAgentMcpScope(scope)
    if (normalized.mode !== 'selected') return
    if (!this.mcp) throw dependencyUnavailable('MCP Connector 服务未接入')
    await this.mcp.validateSelection(normalized.connectorIds, transaction)
  }

  private async requireAgentResult(agentId: string, versionId: string) {
    const agent = await this.requireAgent(agentId)
    const version = await this.getAgentVersion(versionId)
    if (!version || version.agentId !== agentId) throw notFound(`Agent Version 不存在：${versionId}`)
    return { agent, version }
  }
}

/** Skill 引用或决定 Skill 所需工具能否提供的能力开关有变化时，保存才需要复核引用。 */
function referencesChanged(current: AgentRow, next: { skills: string[] } & AgentCapabilityFlags) {
  const before = [...current.skills].sort()
  const after = [...next.skills].sort()
  if (before.length !== after.length || before.some((reference, index) => reference !== after[index])) return true
  const currentFlags = normalizeCapabilityFlags(current) as Record<string, boolean>
  const nextFlags = normalizeCapabilityFlags(next) as Record<string, boolean>
  return Object.keys(currentFlags).some(key => currentFlags[key] !== nextFlags[key])
}

function mcpScopeChanged(before: AgentMcpScope | undefined, after: AgentMcpScope | undefined) {
  const left = normalizeAgentMcpScope(before)
  const right = normalizeAgentMcpScope(after)
  return left.mode !== right.mode
    || JSON.stringify([...left.connectorIds].sort()) !== JSON.stringify([...right.connectorIds].sort())
}
