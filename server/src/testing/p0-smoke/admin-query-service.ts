import { mergeCapabilityFlags, normalizeCapabilityFlags } from '../../domain/agent-capabilities.ts'
import { SmokeModelUsageService } from './model-usage-service.ts'

import { assertAgentSpecLimits } from '../../modules/agent/agent-spec.ts'
import { normalizeAgentMcpScope } from '../../modules/tool/agent-mcp-scope.ts'

import type { SmokeRepository } from './smoke-repository.ts'
import type {
  AgentDefinition,
  AgentDraftConfiguration,
  AgentVersionRecord,
  AuditEvent,
  AuditEventListQuery,
  ConnectorConfiguration,
  CreateAgentDraftInput,
  ListPage,
  ManagedWorkspaceDefinition,
  OperationsSummary,
  PublishStatus,
  SessionListPage,
  SessionListQuery,
  SkillConfiguration,
  UpdateAgentDraftInput,
  UpdateRuntimeConfigurationInput,
} from '../../domain/types.ts'
import { builtinTools, invalidSkillToolReferences, normalizeDisabledTools, type BuiltinToolStatus } from '../../modules/runtime/builtin-tools.ts'
import { fileURLToPath } from 'node:url'
import { loadBuiltinSkillCatalog, normalizeBuiltinSkillScenarios, type BuiltinSkillStatus } from '../../modules/skill/builtin-skills.ts'
import { invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'

export interface PlatformStatus {
  architecture: 'node-modular-monolith'
  persistence: 'prototype-memory'
  sso: 'mock'
  dshRuntime: 'not-connected'
  database: 'not-configured'
  artifactStorage: 'not-configured'
}

export class AdminQueryService {
  private readonly repository: SmokeRepository

  /** 冒烟服务直接加载仓库中的内置 Skill，与正式服务同一份内容。 */
  private readonly builtinSkills = loadBuiltinSkillCatalog(fileURLToPath(new URL('../../../config/builtin-skills', import.meta.url)))

  private readonly modelUsage: SmokeModelUsageService

  constructor(repository: SmokeRepository, modelUsage: SmokeModelUsageService = new SmokeModelUsageService()) {
    this.repository = repository
    this.modelUsage = modelUsage
  }

  getSession() {
    return this.repository.read('users').then((users) => ({
      user: users.platform_admin,
      identityProvider: 'prototype-sso' as const,
      apiAudience: 'admin' as const,
    }))
  }

  async getTaskSummaries() {
    const tasks = await this.repository.read('tasks')
    return tasks.map(({ id, status }) => ({ id, status }))
  }

  getRuntimes() {
    return this.repository.read('runtimes')
  }

  async checkRuntime(input: { runtimeId: string; actor: string }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    const runtimes = await this.repository.read('runtimes')
    const runtime = runtimes.find((item) => item.id === input.runtimeId)
    if (!runtime) throw notFound(`Runtime 不存在：${input.runtimeId}`)
    if (runtime.status === 'offline') {
      return this.repository.updateRuntime(input.runtimeId, {
        checkedAt: '刚刚',
        healthMessage: runtime.mode === 'prototype'
          ? '执行服务当前不可用。'
          : '健康检查失败：目标 DSH Worker 尚未安装或注册。',
      })
    }
    return this.repository.updateRuntime(input.runtimeId, {
      lastHeartbeat: '刚刚',
      checkedAt: '刚刚',
    })
  }

  async updateRuntimeConfiguration(input: UpdateRuntimeConfigurationInput) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    if (input.schedulingStatus !== undefined && !['accepting', 'draining', 'disabled'].includes(input.schedulingStatus)) {
      throw invalidRequest('Runtime 调度状态无效')
    }
    let disabledTools: string[] | undefined
    try { disabledTools = input.disabledTools === undefined ? undefined : normalizeDisabledTools(input.disabledTools) }
    catch (error) { throw invalidRequest(error instanceof Error ? error.message : '停用工具清单无效') }
    let disabledBuiltinSkills: string[] | undefined
    try { disabledBuiltinSkills = input.disabledBuiltinSkills === undefined ? undefined : this.builtinSkills.normalizeDisabled(input.disabledBuiltinSkills) }
    catch (error) { throw invalidRequest(error instanceof Error ? error.message : '停用内置 Skill 清单无效') }

    const runtimes = await this.repository.read('runtimes')
    const runtime = runtimes.find((item) => item.id === input.runtimeId)
    if (!runtime) throw notFound(`Runtime 不存在：${input.runtimeId}`)
    // 与数据库实现一致：容量与单次执行超时改在“平台配置”中修改，带上不同的值即拒绝。
    if ((input.maxConcurrentWorkers !== undefined && input.maxConcurrentWorkers !== runtime.maxConcurrentWorkers)
      || (input.attemptTimeoutMinutes !== undefined && input.attemptTimeoutMinutes !== runtime.attemptTimeoutMinutes)) {
      throw invalidRequest('Runtime 容量与单次执行超时已改在“平台配置”中修改')
    }

    return this.repository.updateRuntime(input.runtimeId, {
      ...(input.schedulingStatus ? { schedulingStatus: input.schedulingStatus } : {}),
      ...(disabledTools ? { disabledTools } : {}),
      ...(disabledBuiltinSkills ? { disabledBuiltinSkills } : {}),
    })
  }

  async getSessions(input: SessionListQuery = {}): Promise<SessionListPage> {
    const tasks = await this.repository.read('tasks')
    const traceByRun: Record<string, string> = {
      'run-260828-002': 'tr_92af80d18d',
      'run-260828-001': 'tr_abe490071c',
      'run-260826-008': 'tr_6a7c31e02d',
    }
    const sessions = tasks.map((task) => ({
      id: task.sessionId,
      title: task.title,
      user: task.owner,
      workspaceId: task.workspaceId,
      workspaceName: task.workspaceName,
      agentId: task.agentVersion.split('@')[0] || 'dsh-work-assistant',
      agentName: 'dsh-work Assistant',
      agentVersion: task.agentVersion.split('@')[1] || '—',
      runId: task.id,
      status: task.status,
      runCount: 1,
      messageCount: task.messages.length,
      tokenUsage: task.tokenUsage ?? 0,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      traceId: traceByRun[task.id] ?? `trace-${task.id.replace(/^run-/, '')}`,
    }))
    const keyword = normalizeKeyword(input.query)
    // 按员工筛选（运营概览改版方案 6.5）：冒烟数据的会话只记创建人姓名，按员工 ID 查到姓名再比对。
    const filterUser = input.user
      ? Object.values(await this.repository.read('users')).find((user) => user.id === input.user) ?? null
      : undefined
    // 按运行编号或会话编号定位（EL3）。
    const runTarget = input.runId ? sessions.find((session) => session.runId === input.runId) : undefined
    const target = input.runId ? runTarget?.id ?? '#none' : input.sessionId
    const located = input.runId
      ? (runTarget ? { runId: input.runId, sessionId: runTarget.id } : null)
      : input.sessionId ? (sessions.some((session) => session.id === input.sessionId) ? { runId: null, sessionId: input.sessionId } : null) : undefined
    // 定位时忽略其余筛选，与 PostgreSQL 实现一致。
    const filtered = sessions.filter((session) => target ? session.id === target : (
      (!keyword || `${session.title} ${session.id} ${session.user} ${session.agentName} ${session.runId} ${session.traceId}`.toLowerCase().includes(keyword))
      && (!input.status || session.status === input.status)
      && (!input.workspace || session.workspaceId === input.workspace)
      && (filterUser === undefined || session.user === filterUser?.name)),
    )
    const workspaceFacets = new Map<string, string>()
    for (const session of sessions) workspaceFacets.set(session.workspaceId, session.workspaceName)
    return paginate(filtered, input, (items, page, pageSize) => ({
      items,
      total: filtered.length,
      page,
      pageSize,
      summary: {
        total: sessions.length,
        active: sessions.filter((session) => ['queued', 'running'].includes(session.status)).length,
        awaitingApproval: sessions.filter((session) => session.status === 'awaiting_approval').length,
        failed: sessions.filter((session) => session.status === 'failed').length,
      },
      facets: {
        workspaces: [...workspaceFacets.entries()]
          .map(([id, name]) => ({ id, name }))
          .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN')),
      },
      ...(filterUser !== undefined ? { filterUser: filterUser ? { id: filterUser.id, name: filterUser.name } : null } : {}),
      ...(located !== undefined ? { located } : {}),
    }))
  }

  async getManagedWorkspaces(): Promise<ManagedWorkspaceDefinition[]> {
    const workspaces = await this.repository.read('workspaces')
    return workspaces
      .filter((workspace) => workspace.type === 'team')
      .map((workspace) => {
        const supplyWorkspace = workspace.id === 'ws-supply'
        return {
          id: workspace.id,
          name: workspace.name,
          description: workspace.description,
          type: 'team' as const,
          creator: workspace.members[0] ?? workspace.owner,
          memberCount: workspace.memberCount,
          sessionCount: workspace.sessionCount,
          artifactCount: workspace.artifactCount,
          fileCount: workspace.files.length,
          createdAt: supplyWorkspace ? '2026-08-01' : '2026-08-05',
          updatedAt: workspace.updatedAt,
        }
      })
  }

  async getAgents() {
    const agents = await this.repository.read('agents')
    return Promise.all(agents.map(agent => this.withPending(agent)))
  }

  /** 与 PostgreSQL 实现一致：列表只返回列表字段。 */
  async listAgentSummaries() {
    return (await this.getAgents()).map(agent => ({
      id: agent.id, name: agent.name, description: agent.description, owner: agent.owner, department: agent.department,
      visibility: agent.visibility, allowWorkspaceJoin: agent.allowWorkspaceJoin, status: agent.status,
      version: agent.version, activeVersion: agent.activeVersion ?? null, pendingVersionStatus: agent.pendingVersionStatus,
      updatedAt: agent.updatedAt, revision: agent.revision,
    }))
  }

  async getAgent(agentId: string) {
    const agent = (await this.repository.read('agents')).find(item => item.id === agentId)
    if (!agent) throw notFound(`Agent 不存在：${agentId}`)
    return this.withPending(agent)
  }

  /** 与 PostgreSQL 实现一致：工作版本指针上的草稿或冻结候选版本即待发布版本；能力开关另给出注册表映射。 */
  private async withPending<T extends { id: string; version: string; capabilities: object }>(agent: T) {
    const versions = await this.repository.read('agentVersions')
    const pending = versions.find(version => version.agentId === agent.id && version.version === agent.version
      && (version.status === 'draft' || version.status === 'candidate'))
    return { ...agent, capabilities: normalizeCapabilityFlags(agent.capabilities), pendingVersionStatus: pending ? pending.status as 'draft' | 'candidate' : null }
  }

  async getAgentVersionByNumber(agentId: string, version: string) {
    const record = (await this.repository.read('agentVersions'))
      .find(item => item.agentId === agentId && item.version === version)
    if (!record) throw notFound(`Agent Version 不存在：${agentId}@${version}`)
    return record
  }

  /** 与 PostgreSQL 实现一致的版本历史分页：版本号从高到低，游标为上一页最后一个版本的 id。 */
  async listAgentVersionHistory(agentId: string, options: { limit?: number; before?: string | null } = {}) {
    const [agents, versions] = await Promise.all([this.repository.read('agents'), this.repository.read('agentVersions')])
    const activeVersion = agents.find(agent => agent.id === agentId)?.activeVersion ?? null
    const key = (version: string) => version.split('.').map(Number)
    const compare = (a: string, b: string) => {
      const [x, y] = [key(a), key(b)]
      for (let index = 0; index < 3; index += 1) if ((x[index] ?? 0) !== (y[index] ?? 0)) return (y[index] ?? 0) - (x[index] ?? 0)
      return 0
    }
    const all = versions.filter(item => item.agentId === agentId).sort((a, b) => compare(a.version, b.version))
    const start = options.before ? all.findIndex(item => item.id === options.before) + 1 : 0
    const page = options.limit === undefined ? all.slice(start) : all.slice(start, start + options.limit)
    const items = page.map(item => ({
      id: item.id, version: item.version, status: item.status, summary: item.summary,
      createdAt: item.createdAt, createdBy: item.createdBy,
      publishedAt: item.publishedAt ?? null, publishedBy: item.publishedBy ?? null,
      active: item.version === activeVersion,
    }))
    const hasMore = options.limit !== undefined && start + options.limit < all.length
    return { items, nextCursor: hasMore ? items[items.length - 1]!.id : null }
  }

  async createAgentDraft(input: CreateAgentDraftInput) {
    const creatorName = input.actor.trim()
    if (!creatorName) throw stateConflict('创建人不能为空')

    const users = await this.repository.read('users')
    const creator = Object.values(users).find((user) => user.name === creatorName)
    const normalizedInput: CreateAgentDraftInput = {
      ...input,
      actor: creatorName,
      owner: creatorName,
      department: creator?.department ?? input.department,
      welcomeMessage: normalizeWelcomeMessage(input),
      workInstructions: input.workInstructions?.trim() ?? '',
      mcpScope: normalizeAgentMcpScope(input.mcpScope),
      webSearchEnabled: input.webSearchEnabled === true,
      projectTasksEnabled: input.projectTasksEnabled === true,
      agentRecommendationEnabled: input.agentRecommendationEnabled === true,
      skillCreationEnabled: input.skillCreationEnabled === true,
      webFetchEnabled: input.webFetchEnabled === true,
      askUserEnabled: input.askUserEnabled === true,
      planningEnabled: input.planningEnabled === true,
      subagentsEnabled: input.subagentsEnabled === true,
    }
    assertDraftConfiguration(normalizedInput)

    const timestamp = prototypeTimestamp()
    const version = '0.1.0'
    const { actor, changeSummary, visibility: _visibility, executionRoleIds: _roles, executionDataScopes: _scopes, ...configuration } = normalizedInput
    void _roles
    void _scopes
    void _visibility
    const { webSearchEnabled: _webSearch, projectTasksEnabled: _projectTasks, agentRecommendationEnabled: _recommendation,
      skillCreationEnabled: _skillCreation, webFetchEnabled: _webFetch, askUserEnabled: _askUser, planningEnabled: _planning, subagentsEnabled: _subagents, ...definition } = configuration
    const agent: AgentDefinition = {
      ...definition,
      capabilities: normalizeCapabilityFlags(configuration),
      visibility: _visibility ? '已设置' : '未设置',
      status: 'draft',
      version,
      updatedAt: timestamp,
      allowWorkspaceJoin: true,
    }
    const versionRecord: AgentVersionRecord = {
      id: `agent-version-${normalizedInput.id}-${Date.now()}`,
      agentId: normalizedInput.id,
      version,
      status: 'draft',
      createdAt: timestamp,
      createdBy: actor,
      summary: changeSummary.trim() || '创建初始草稿版本。',
      ...agentVersionSnapshot(agent),
    }
    const created = await this.repository.createAgentDraft(agent, versionRecord)
    return { ...created, agent: await this.withPending(created.agent) }
  }

  async updateAgentDraft(input: UpdateAgentDraftInput) {
    const agents = await this.repository.read('agents')
    const current = agents.find((agent) => agent.id === input.agentId)
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)
    if (current.status !== 'draft') throw stateConflict('只有草稿状态的 Agent 可以编辑')
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')

    const { agentId, actor: _actor, expectedRevision: _revision, changeSummary, ...submittedConfiguration } = input
    void _actor
    void _revision
    const { webSearchEnabled: _webSearch, projectTasksEnabled: _projectTasks, agentRecommendationEnabled: _recommendation,
      skillCreationEnabled: _skillCreation, webFetchEnabled: _webFetch, askUserEnabled: _askUser, planningEnabled: _planning, subagentsEnabled: _subagents, ...submittedDefinition } = submittedConfiguration
    const configuration = {
      ...submittedDefinition,
      capabilities: mergeCapabilityFlags(submittedConfiguration, current.capabilities),
      owner: current.owner,
      department: current.department,
      welcomeMessage: normalizeWelcomeMessage(submittedConfiguration),
      workInstructions: (submittedConfiguration.workInstructions ?? current.workInstructions ?? '').trim(),
      mcpScope: normalizeAgentMcpScope(submittedConfiguration.mcpScope ?? current.mcpScope),
    }
    assertDraftConfiguration({ id: agentId, changeSummary, ...configuration, ...configuration.capabilities })
    const timestamp = prototypeTimestamp()
    const agent = await this.repository.updateAgent(agentId, {
      ...configuration,
      updatedAt: timestamp,
    })
    const version = await this.repository.updateAgentVersion(agentId, current.version, {
      summary: changeSummary.trim() || '更新 Agent 草稿配置。',
      ...agentVersionSnapshot(agent),
    })
    return { agent: await this.withPending(agent), version }
  }

  async setAgentStatus(input: {
    agentId: string
    status: Extract<PublishStatus, 'published' | 'disabled'>
    actor: string
  }) {
    const agents = await this.repository.read('agents')
    const current = agents.find((agent) => agent.id === input.agentId)
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)
    if (input.status === 'published') assertAgentReady(current)

    const timestamp = prototypeTimestamp()
    const action = input.status === 'disabled'
      ? 'disabled' as const
      : current.status === 'draft'
        ? 'published' as const
        : 'enabled' as const
    const agent = await this.repository.updateAgent(input.agentId, {
      status: input.status,
      version: current.version,
      updatedAt: timestamp,
    })
    await this.repository.updateAgentVersion(input.agentId, current.version, {
      status: input.status,
      ...(action === 'published' ? { publishedAt: timestamp, publishedBy: input.actor } : {}),
    })
    return { agent: await this.withPending(agent) }
  }

  async rollbackAgent(input: { agentId: string; version: string; actor: string }) {
    const [agents, versions] = await Promise.all([
      this.repository.read('agents'),
      this.repository.read('agentVersions'),
    ])
    const current = agents.find((agent) => agent.id === input.agentId)
    const target = versions.find(
      (version) => version.agentId === input.agentId && version.version === input.version,
    )
    if (!current) throw notFound(`Agent 不存在：${input.agentId}`)
    if (!target) throw notFound(`Agent Version 不存在：${input.agentId}@${input.version}`)
    if (target.status === 'draft') throw stateConflict('不能回滚到尚未发布的草稿版本')

    const timestamp = prototypeTimestamp()
    const agent = await this.repository.updateAgent(input.agentId, {
      // F-03：回滚不改变启停状态，停用中的 Agent 回滚后仍停用。
      status: current.status === 'disabled' ? 'disabled' : 'published',
      version: target.version,
      welcomeMessage: target.welcomeMessage,
      examplePrompts: target.examplePrompts,
      systemPrompt: target.systemPrompt,
      workInstructions: target.workInstructions,
      mcpScope: target.mcpScope,
      maxOutputBytes: target.maxOutputBytes,
      maxToolCalls: target.maxToolCalls,
      timeoutSeconds: target.timeoutSeconds,
      skills: target.skills,
      capabilities: target.capabilities,
      updatedAt: timestamp,
    })
    await this.repository.updateAgentVersion(input.agentId, target.version, { status: 'published' })
    return { agent: await this.withPending(agent) }
  }

  getSkills() {
    return this.repository.read('skills').then(skills => skills.map(skill => ({
      ...skill,
      ...(skill.status === 'published' ? { activeVersion: skill.version } : {}),
    })))
  }

  async setSkillStatus(input: {
    skillId: string
    status: Extract<PublishStatus, 'published' | 'disabled'>
    actor: string
  }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    const skills = await this.repository.read('skills')
    const skill = skills.find((item) => item.id === input.skillId)
    if (!skill) throw notFound(`Skill 不存在：${input.skillId}`)
    if (input.status === 'published') {
      assertSkillConfiguration(skill)
      await this.assertSkillToolsAvailable(skill.toolIds)
    }
    return this.repository.updateSkill(input.skillId, {
      status: input.status,
      updatedAt: prototypeTimestamp().slice(0, 10),
    })
  }

  private async assertSkillToolsAvailable(toolIds: string[]) {
    const invalid = invalidSkillToolReferences(unique(toolIds))
    if (invalid.length) throw invalidRequest(`Skill 引用了平台不提供的工具：${invalid.join('、')}`)
  }

  async getBuiltinSkillStatus(): Promise<BuiltinSkillStatus> {
    const [runtime] = await this.repository.read('runtimes')
    return this.builtinSkills.status(runtime?.disabledBuiltinSkills ?? [])
  }

  async setCoveredBuiltinScenarios(input: { skillId: string; scenarios: unknown; actor: string }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    let scenarios: string[]
    try { scenarios = normalizeBuiltinSkillScenarios(input.scenarios) }
    catch (error) { throw invalidRequest(error instanceof Error ? error.message : '覆盖内置场景无效') }
    return this.repository.updateSkill(input.skillId, { coveredBuiltinScenarios: scenarios })
  }

  /** 冒烟只校验形状并保存，不复核部门与人员是否存在（真实规则见 PostgresSkillService.setVisibility）。 */
  async setVisibility(input: { skillId: string; visibility: unknown; reason: unknown; actor: string }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    if (typeof input.reason !== 'string' || !input.reason.trim()) throw invalidRequest('请填写 1～500 字的调整原因')
    const value = input.visibility as { all?: boolean; departments?: Array<{ id: string; includeDescendants?: boolean }>; userIds?: string[] } | null
    if (!value || typeof value !== 'object') throw invalidRequest('Skill 可见范围参数无效')
    const visibility = {
      all: value.all === true,
      departments: value.all ? [] : (value.departments ?? []).map(item => ({ id: item.id, name: item.id, includeDescendants: item.includeDescendants ?? true, active: true })),
      users: value.all ? [] : (value.userIds ?? []).map(id => ({ id, name: id, active: true })),
    }
    if (!visibility.all && !visibility.departments.length && !visibility.users.length) throw invalidRequest('请选择全体员工，或至少一个部门或人员')
    return this.repository.updateSkill(input.skillId, { visibility })
  }

  async getBuiltinToolStatus(): Promise<BuiltinToolStatus> {
    const [runtime] = await this.repository.read('runtimes')
    return {
      tools: builtinTools,
      disabledTools: runtime?.disabledTools ?? [],
      catalog: { checkedAt: new Date().toISOString(), missingTools: [] },
      executionContainer: { status: 'available' },
    }
  }

  getConnectors() {
    return this.repository.read('connectors')
  }

  async getMcpConnectors() {
    return (await this.getConnectors()).filter(connector => connector.protocol === 'mcp')
  }

  async checkMcpConnector(input: { connectorId: string; actor: string }) {
    const connector = (await this.getMcpConnectors()).find(item => item.id === input.connectorId)
    if (!connector) throw notFound(`MCP Connector 不存在：${input.connectorId}`)
    if (connector.authType === 'user_token' || connector.authType === 'user_oauth') throw stateConflict('员工个人授权的 MCP Connector 不做检查：员工各自授权时校验自己的凭据')
    return this.checkConnector(input)
  }

  /** UA-S3：只改名称与上游权限说明，其余字段原样保留。 */
  async updateMcpConnector(input: { connectorId: string; changes: Record<string, unknown>; actor: string }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    const connector = (await this.getMcpConnectors()).find(item => item.id === input.connectorId)
    if (!connector) throw notFound(`MCP Connector 不存在：${input.connectorId}`)
    if (!input.changes || typeof input.changes !== 'object' || Array.isArray(input.changes)) throw invalidRequest('请求体必须是对象')
    if (Object.keys(input.changes).some(key => key !== 'name' && key !== 'scopeDescription')) {
      throw invalidRequest('只能修改名称与上游权限说明；服务地址或认证方式变了请新增连接器')
    }
    const name = typeof input.changes['name'] === 'string' ? input.changes['name'].trim() : ''
    const scopeDescription = typeof input.changes['scopeDescription'] === 'string' ? input.changes['scopeDescription'].trim() : ''
    if (!name) throw invalidRequest('连接器名称不能为空')
    if (!scopeDescription) throw invalidRequest('上游权限说明不能为空')
    return this.repository.updateConnector(input.connectorId, { name, scopeDescription })
  }

  async checkConnector(input: { connectorId: string; actor: string }) {
    if (!input.actor.trim()) throw stateConflict('操作人不能为空')
    const connectors = await this.repository.read('connectors')
    const connector = connectors.find((item) => item.id === input.connectorId)
    if (!connector) throw notFound(`连接器不存在：${input.connectorId}`)
    assertConnectorConfiguration(connector)
    return this.repository.updateConnector(input.connectorId, {
      status: 'healthy',
      latency: mockConnectorLatency(input.connectorId),
      lastCheckedAt: '刚刚',
    })
  }

  async getAuditEvents(input: AuditEventListQuery = {}): Promise<ListPage<AuditEvent>> {
    const events = await this.repository.read('auditEvents')
    const keyword = normalizeKeyword(input.query)
    const filtered = events.filter((event) =>
      (!keyword || `${event.actor} ${event.object} ${event.traceId} ${event.runId ?? ''} ${event.attemptId ?? ''} ${event.detail}`.toLowerCase().includes(keyword))
      && (!input.status || event.status === input.status)
      && (!input.category || event.category === input.category),
    )
    return paginate(filtered, input)
  }

  async getOperationsSummary(): Promise<OperationsSummary> {
    const [tasks, auditEvents, modelTokens24h, artifacts] = await Promise.all([
      this.repository.read('tasks'),
      this.repository.read('auditEvents'),
      Promise.resolve(this.modelUsage.tokensInLast24Hours()),
      this.repository.read('artifacts'),
    ])
    return {
      runs24h: tasks.length,
      successfulRuns24h: tasks.filter(task => task.status === 'succeeded').length,
      failedRuns24h: tasks.filter(task => task.status === 'failed').length,
      modelTokens24h,
      toolCalls24h: auditEvents.filter(event => event.category === 'tool').length,
      artifacts24h: artifacts.length,
      attentionEvents24h: auditEvents.filter(event => event.status === 'failed' || event.status === 'blocked').length,
    }
  }

  getHealth() {
    return this.repository.read('health')
  }

  getPlatformStatus(): PlatformStatus {
    return {
      architecture: 'node-modular-monolith',
      persistence: 'prototype-memory',
      sso: 'mock',
      dshRuntime: 'not-connected',
      database: 'not-configured',
      artifactStorage: 'not-configured',
    }
  }
}

function normalizeKeyword(query: string | undefined) {
  return query?.trim().toLowerCase().slice(0, 100) ?? ''
}

function paginate<T, R extends ListPage<T>>(
  source: T[],
  input: { page?: number; pageSize?: number },
  wrap: (items: T[], page: number, pageSize: number) => R = (items, page, pageSize) =>
    ({ items, total: source.length, page, pageSize }) as R,
): R {
  const pageSize = Number.isSafeInteger(input.pageSize)
    ? Math.min(500, Math.max(1, input.pageSize as number))
    : 10
  const pageCount = Math.max(1, Math.ceil(source.length / pageSize))
  const page = Number.isSafeInteger(input.page)
    ? Math.min(pageCount, Math.max(1, input.page as number))
    : 1
  return wrap(source.slice((page - 1) * pageSize, page * pageSize), page, pageSize)
}


function prototypeTimestamp() {
  return new Date().toISOString().slice(0, 16).replace('T', ' ')
}

function normalizeWelcomeMessage(
  input: Pick<AgentDraftConfiguration, 'welcomeMessage' | 'name' | 'description'>,
) {
  const welcomeMessage = input.welcomeMessage.trim()
  if (welcomeMessage) return welcomeMessage
  return `你好，我是${input.name.trim() || '企业 Agent'}。${input.description.trim() || '我会根据已配置的能力和权限协助你完成工作。'}`.slice(0, 120)
}

function assertDraftConfiguration(input: AgentDraftConfiguration) {
  if (!/^[a-z][a-z0-9-]{2,47}$/.test(input.id)) {
    throw invalidRequest('Agent 标识必须以小写字母开头，只能包含小写字母、数字和连字符，长度为 3～48 位')
  }
  if (input.name.trim().length < 2) throw invalidRequest('Agent 名称至少需要 2 个字符')
  if (input.description.trim().length < 10) throw invalidRequest('Agent 说明至少需要 10 个字符')
  if (!input.owner.trim() || !input.department.trim()) throw stateConflict('负责人和归属部门不能为空')
  if (input.welcomeMessage.trim().length > 120) throw stateConflict('欢迎语不能超过 120 个字符')
  if (input.examplePrompts.length === 0) throw invalidRequest('请配置至少一个示例问题')
  if (input.systemPrompt.trim().length < 20) throw invalidRequest('SOUL.md 正文至少需要 20 个字符')
  if (input.workInstructions && (input.workInstructions.trim().length < 20 || input.workInstructions.length > 20000)) {
    throw invalidRequest('AGENTS.md 正文长度必须为 20～20000 个字符')
  }
  normalizeAgentMcpScope(input.mcpScope)
  assertAgentSpecLimits({ timeoutSeconds: input.timeoutSeconds, maxToolCalls: input.maxToolCalls, maxOutputBytes: input.maxOutputBytes })
}

function assertAgentReady(agent: AgentDefinition) {
  assertDraftConfiguration({
    id: agent.id,
    name: agent.name,
    description: agent.description,
    owner: agent.owner,
    department: agent.department,
    welcomeMessage: agent.welcomeMessage,
    examplePrompts: agent.examplePrompts,
    systemPrompt: agent.systemPrompt,
    workInstructions: agent.workInstructions,
    mcpScope: agent.mcpScope,
    maxOutputBytes: agent.maxOutputBytes,
    maxToolCalls: agent.maxToolCalls,
    timeoutSeconds: agent.timeoutSeconds,
    skills: agent.skills,
    ...agent.capabilities,
    changeSummary: '发布校验',
  })
}

function assertSkillConfiguration(input: SkillConfiguration) {
  if (!/^[a-z][a-z0-9-]{2,47}$/.test(input.id)) {
    throw invalidRequest('Skill 标识必须以小写字母开头，只能包含小写字母、数字和连字符，长度为 3～48 位')
  }
  if (input.name.trim().length < 2) throw invalidRequest('Skill 名称至少需要 2 个字符')
  if (!input.category.trim()) throw new Error('请选择 Skill 分类')
  if (input.description.trim().length < 10) throw invalidRequest('Skill 说明至少需要 10 个字符')
  if (input.instructions.trim().length < 20) throw invalidRequest('执行指令至少需要 20 个字符')
  if (input.toolIds.length === 0) throw invalidRequest('请至少选择一个工具')
  if (input.testPrompt.trim().length < 4) throw new Error('请提供一个可用于测试的典型问题')
}

function assertConnectorConfiguration(input: ConnectorConfiguration) {
  if (!/^[a-z][a-z0-9-]{2,47}$/.test(input.id)) {
    throw invalidRequest('连接器标识必须以小写字母开头，只能包含小写字母、数字和连字符，长度为 3～48 位')
  }
  if (input.name.trim().length < 2) throw invalidRequest('连接器名称至少需要 2 个字符')
  if (!input.system.trim()) throw stateConflict('企业系统不能为空')
  try {
    const endpoint = new URL(input.endpoint.trim())
    if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.hostname) throw new Error()
  } catch {
    throw invalidRequest('服务地址必须是包含主机名的 http:// 或 https:// 地址')
  }
  if (!input.authType.trim()) throw new Error('请选择认证方式')
  if (!input.credentialRef.trim().startsWith('secret://')) throw stateConflict('凭据引用必须使用 secret:// 开头，不能填写真实密钥')
  if (input.credentialRef.trim().endsWith('/')) throw new Error('凭据引用需要指向一个具体的服务端密钥条目')
  if (input.scopeDescription.trim().length < 6) throw new Error('请说明连接器的数据范围')
}

function mockConnectorLatency(id: string) {
  return `${160 + (id.length * 17) % 220} ms`
}

function unique(values: string[]) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function agentVersionSnapshot(agent: AgentDefinition) {
  return {
    name: agent.name,
    description: agent.description,
    welcomeMessage: agent.welcomeMessage,
    examplePrompts: [...agent.examplePrompts],
    systemPrompt: agent.systemPrompt,
    workInstructions: agent.workInstructions,
    mcpScope: agent.mcpScope,
    maxOutputBytes: agent.maxOutputBytes,
    maxToolCalls: agent.maxToolCalls,
    timeoutSeconds: agent.timeoutSeconds,
    skills: [...agent.skills],
    capabilities: { ...agent.capabilities },
  }
}
