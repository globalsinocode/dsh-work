import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

import { adminApi } from '../api/client'
import { useAuthStore } from './auth'
import type {
  AdminTaskSummary,
  AgentDefinition,
  AgentSummary,
  AgentDraftConfiguration,
  CreateAgentDraftInput,
  AgentJoinedWorkspaceRecord,
  AuditEvent,
  ConnectorDefinition,
  BuiltinToolStatus,
  BuiltinSkillScenario,
  BuiltinSkillStatus,
  GrantSourceReconciliationView,
  HealthComponent,
  ManagedWorkspaceDefinition,
  OperationsSummary,
  PlatformStatus,
  RuntimeDefinition,
  SkillDefinition,
  SkillReleaseRecord,
  SkillVersionRecord,
  UpdateRuntimeConfigurationInput,
  VisibilityInput,
} from '../types/domain'

export const useContentStore = defineStore('admin-content', () => {
  const authStore = useAuthStore()
  const tasks = ref<AdminTaskSummary[]>([])
  const runtimes = ref<RuntimeDefinition[]>([])
  const workspaces = ref<ManagedWorkspaceDefinition[]>([])
  /** 列表摘要（GET /agents）。 */
  const agents = ref<AgentSummary[]>([])
  /** 按 id 缓存的完整定义：详情与编辑页按需读取，修改后与摘要一起更新。 */
  const agentDetails = ref<Record<string, AgentDefinition>>({})
  const skills = ref<SkillDefinition[]>([])
  const skillVersions = ref<SkillVersionRecord[]>([])
  const skillReleaseRecords = ref<SkillReleaseRecord[]>([])
  const skillCategories = ref<string[]>([])
  const connectors = ref<ConnectorDefinition[]>([])
  const builtinTools = ref<BuiltinToolStatus | null>(null)
  const builtinSkills = ref<BuiltinSkillStatus | null>(null)
  const auditEvents = ref<AuditEvent[]>([])
  const operationsSummary = ref<OperationsSummary | null>(null)
  const health = ref<HealthComponent[]>([])
  const platformStatus = ref<PlatformStatus | null>(null)
  const agentJoinedWorkspaces = ref<Record<string, AgentJoinedWorkspaceRecord[]>>({})
  const grantReconciliation = ref<GrantSourceReconciliationView | null>(null)
  const loading = ref(false)
  const error = ref('')
  const adminInitialized = ref(false)
  const auditInitialized = ref(false)
  const initialized = computed(() =>
    (!authStore.canReadAdmin || adminInitialized.value)
    && (!authStore.canReadAudit || auditInitialized.value),
  )
  let pendingLoad: Promise<void> | undefined

  async function load(force = false) {
    const needsAdmin = authStore.canReadAdmin && (force || !adminInitialized.value)
    const needsAudit = authStore.canReadAudit && (force || !auditInitialized.value)
    if (!needsAdmin && !needsAudit) return
    if (pendingLoad) return pendingLoad
    pendingLoad = (async () => {
      loading.value = true
      error.value = ''
      try {
        await Promise.all([
          ...(needsAdmin ? [loadAdminData()] : []),
          ...(needsAudit ? [loadAuditData()] : []),
        ])
      } catch (cause) {
        error.value = cause instanceof Error ? cause.message : '管理数据加载失败，请稍后重试'
      } finally {
        loading.value = false
        pendingLoad = undefined
      }
    })()
    return pendingLoad
  }

  async function loadAdminData() {
    const [
      taskData,
      runtimeData,
      workspaceData,
      agentData,
      skillData,
      skillVersionData,
      skillReleaseData,
      skillCategoryData,
      connectorData,
      builtinToolData,
      builtinSkillData,
      healthData,
      statusData,
    ] = await Promise.all([
      // 功能规则第 13 节：只请求有权限的模块，避免模块管理员首屏因无权数据报错。
      // Agent 修改权限可读取 Skill、连接器与内置工具的精简候选列表（功能规则第 13 节）。
      when(authStore.canRead('ops'), adminApi.getTasks, []),
      when(authStore.canRead('connector'), adminApi.getRuntimes, []),
      when(authStore.canRead('ops'), adminApi.getWorkspaces, []),
      when(authStore.canRead('agent'), adminApi.getAgents, []),
      when(authStore.canRead('skill') || authStore.canWrite('agent'), adminApi.getSkills, []),
      when(authStore.canRead('skill'), adminApi.getSkillVersions, []),
      when(authStore.canRead('skill'), adminApi.getSkillReleaseRecords, []),
      when(authStore.canRead('skill'), adminApi.getSkillCategories, { categories: [] }),
      when(authStore.canRead('connector') || authStore.canWrite('agent'), adminApi.getMcpConnectors, []),
      when(authStore.canRead('connector') || authStore.canRead('skill') || authStore.canWrite('agent'), adminApi.getBuiltinTools, null),
      when(authStore.canRead('skill') || authStore.canWrite('agent'), adminApi.getBuiltinSkills, null),
      adminApi.getHealth(),
      when(authStore.canRead('ops'), adminApi.getPlatformStatus, null),
    ])
    tasks.value = taskData
    runtimes.value = runtimeData
    workspaces.value = workspaceData
    agents.value = agentData
    skills.value = skillData
    skillVersions.value = skillVersionData
    skillReleaseRecords.value = skillReleaseData
    skillCategories.value = skillCategoryData.categories
    connectors.value = connectorData
    builtinTools.value = builtinToolData
    builtinSkills.value = builtinSkillData
    health.value = healthData
    platformStatus.value = statusData
    adminInitialized.value = true
  }

  /**
   * 局部刷新：保存或刷新某一块后只重拉这一块，不再走 load(true) 重拉十几个全平台接口。
   * 无权限的模块保持原样（与 loadAdminData 的权限口径一致）。
   */
  /** 读取单个 Agent 的完整定义并同步列表摘要。 */
  async function loadAgent(agentId: string) {
    const { agent } = await adminApi.getAgent(agentId)
    storeAgent(agent)
    return agent
  }

  function storeAgent(agent: AgentDefinition) {
    agentDetails.value = { ...agentDetails.value, [agent.id]: agent }
    replaceById(agents.value, toAgentSummary(agent))
  }

  async function reloadAgents() {
    if (!authStore.canRead('agent')) return
    agents.value = await adminApi.getAgents()
  }

  async function reloadSkills() {
    const [skillData, skillVersionData, skillReleaseData, builtinSkillData] = await Promise.all([
      when(authStore.canRead('skill') || authStore.canWrite('agent'), adminApi.getSkills, skills.value),
      when(authStore.canRead('skill'), adminApi.getSkillVersions, skillVersions.value),
      when(authStore.canRead('skill'), adminApi.getSkillReleaseRecords, skillReleaseRecords.value),
      when(authStore.canRead('skill') || authStore.canWrite('agent'), adminApi.getBuiltinSkills, builtinSkills.value),
    ])
    skills.value = skillData
    skillVersions.value = skillVersionData
    skillReleaseRecords.value = skillReleaseData
    builtinSkills.value = builtinSkillData
  }

  async function reloadHealth() {
    const [healthData, statusData] = await Promise.all([
      adminApi.getHealth(),
      when(authStore.canRead('ops'), adminApi.getPlatformStatus, platformStatus.value),
    ])
    health.value = healthData
    platformStatus.value = statusData
  }

  async function reloadRuntimes() {
    const [runtimeData] = await Promise.all([
      when(authStore.canRead('connector'), adminApi.getRuntimes, runtimes.value),
      reloadHealth(),
    ])
    runtimes.value = runtimeData
  }

  async function loadAuditData() {
    const [auditData, operationsSummaryData] = await Promise.all([
      adminApi.getAuditEvents({ page: 1, pageSize: 20 }),
      adminApi.getOperationsSummary(),
    ])
    auditEvents.value = auditData.items
    operationsSummary.value = operationsSummaryData
    auditInitialized.value = true
  }

  async function setAgentStatus(
    agentId: string,
    status: 'published' | 'disabled',
    expectedRevision?: string,
  ) {
    const result = await adminApi.setAgentStatus({ agentId, status, expectedRevision })
    storeAgent(result.agent)
    return result.agent
  }

  async function createAgentDraft(input: CreateAgentDraftInput) {
    const result = await adminApi.createAgentDraft(input)
    storeAgent(result.agent)
    return result.agent
  }

  async function updateAgentDraft(input: AgentDraftConfiguration, expectedRevision?: string) {
    const { id, ...configuration } = input
    const result = await adminApi.updateAgentDraft({
      agentId: id,
      ...configuration,
      ...(expectedRevision ? { expectedRevision } : {}),
    })
    storeAgent(result.agent)
    return result.agent
  }

  async function rollbackAgent(agentId: string, version: string, expectedRevision?: string) {
    const result = await adminApi.rollbackAgent({ agentId, version, expectedRevision })
    storeAgent(result.agent)
    return result.agent
  }

  /** 平台治理开关（convergence §1）：关闭后该 Agent 不再出现在团队空间候选。 */
  async function setAgentWorkspaceJoin(agentId: string, allowWorkspaceJoin: boolean) {
    const result = await adminApi.setAgentWorkspaceJoin({ agentId, allowWorkspaceJoin })
    storeAgent(result.agent)
    return result.agent
  }

  /** 只读的「已加入空间」清单；按 Agent 缓存，供详情页评估停用影响。 */
  async function loadAgentJoinedWorkspaces(agentId: string) {
    const result = await adminApi.getAgentJoinedWorkspaces(agentId)
    agentJoinedWorkspaces.value = { ...agentJoinedWorkspaces.value, [agentId]: result.items }
    return result.items
  }

  async function loadGrantSourceReconciliation() {
    grantReconciliation.value = await adminApi.getGrantSourceReconciliation()
    return grantReconciliation.value
  }

  /** 对账完成后刷新清单：legacy 来源被改写为 manual，不再出现在列表中。 */
  async function reconcileGrantSources(sourceIds: string[]) {
    const result = await adminApi.reconcileGrantSources({ sourceIds })
    await loadGrantSourceReconciliation()
    return result
  }

  function testSkill(skillId: string, prompt: string) {
    return adminApi.testSkill({ skillId, prompt })
  }

  function startSkillTestRun(skillId: string, prompt: string) {
    return adminApi.startSkillTestRun({ skillId, prompt })
  }

  function getSkillTestRun(skillId: string, runId: string) {
    return adminApi.getSkillTestRun(skillId, runId)
  }

  async function setSkillStatus(
    skillId: string,
    status: 'published' | 'disabled',
  ) {
    const result = await adminApi.setSkillStatus({ skillId, status })
    replaceById(skills.value, result.skill)
    skillReleaseRecords.value.unshift(result.release)
    if (result.release.action === 'published') {
      const version = skillVersions.value.find(
        item => item.skillId === skillId && item.version === result.release.version,
      )
      if (version) {
        version.status = 'published'
        version.publishedAt = result.release.time
        version.publishedBy = result.release.actor
      }
    }
    return result.skill
  }

  async function setSkillBuiltinCoverage(skillId: string, scenarios: BuiltinSkillScenario[]) {
    const skill = await adminApi.setSkillBuiltinCoverage({ skillId, scenarios })
    replaceById(skills.value, skill)
    return skill
  }

  async function setSkillCategory(skillId: string, category: string, reason: string) {
    const skill = await adminApi.setSkillCategory(skillId, { category, reason })
    replaceById(skills.value, skill)
    return skill
  }

  async function setSkillVisibility(skillId: string, visibility: VisibilityInput, reason: string) {
    const skill = await adminApi.setSkillVisibility(skillId, { visibility, reason })
    replaceById(skills.value, skill)
    return skill
  }

  async function rollbackSkill(skillId: string, version: string) {
    const result = await adminApi.rollbackSkill({ skillId, version })
    replaceById(skills.value, result.skill)
    skillReleaseRecords.value.unshift(result.release)
    for (const item of skillVersions.value) {
      if (item.skillId === skillId && item.status === 'draft') item.status = 'disabled'
    }
    return result.skill
  }

  /**
   * 放弃待发布草稿；从未发布过的 Skill 放弃后返回 null。同一安装带入的依赖草稿会一并停用，
   * 因此重新读取 Skill 列表与版本，不在本地推算。
   */
  async function discardSkillDraft(skillId: string) {
    const result = await adminApi.discardSkillDraft(skillId)
    const [nextSkills, nextVersions] = await Promise.all([adminApi.getSkills(), adminApi.getSkillVersions()])
    skills.value = nextSkills
    skillVersions.value = nextVersions
    return result.skill
  }

  async function checkConnector(connectorId: string) {
    const connector = await adminApi.checkConnector({ connectorId })
    replaceById(connectors.value, connector)
    return connector
  }

  async function registerMcpConnector(input: Parameters<typeof adminApi.registerMcpConnector>[0]) {
    const connector = await adminApi.registerMcpConnector(input)
    connectors.value.push(connector)
    return connector
  }

  function testMcpConnection(input: Parameters<typeof adminApi.testMcpConnection>[0]) {
    return adminApi.testMcpConnection(input)
  }

  async function deleteMcpConnector(connectorId: string) {
    const result = await adminApi.deleteMcpConnector(connectorId)
    const index = connectors.value.findIndex(connector => connector.id === connectorId)
    if (index >= 0) connectors.value.splice(index, 1)
    return result
  }

  async function rotateMcpCredential(connectorId: string, bearerToken: string) {
    const connector = await adminApi.rotateMcpCredential({ connectorId, bearerToken })
    replaceById(connectors.value, connector)
    return connector
  }

  async function updateMcpConnector(connectorId: string, input: { name: string; scopeDescription: string }) {
    const connector = await adminApi.updateMcpConnector(connectorId, input)
    replaceById(connectors.value, connector)
    return connector
  }

  async function updateMcpTokenInstructions(connectorId: string, tokenInstructions: string) {
    const connector = await adminApi.updateMcpTokenInstructions({ connectorId, tokenInstructions })
    replaceById(connectors.value, connector)
    return connector
  }

  async function registerMcpOAuthConnector(input: Parameters<typeof adminApi.registerMcpOAuthConnector>[0]) {
    const connector = await adminApi.registerMcpOAuthConnector(input)
    connectors.value.push(connector)
    return connector
  }

  async function replaceMcpOAuthSecret(connectorId: string, clientSecret: string) {
    const connector = await adminApi.replaceMcpOAuthSecret(connectorId, clientSecret)
    replaceById(connectors.value, connector)
    return connector
  }

  async function reregisterMcpOAuthClient(connectorId: string) {
    const connector = await adminApi.reregisterMcpOAuthClient(connectorId)
    replaceById(connectors.value, connector)
    return connector
  }

  async function updateMcpOAuthRedirect(connectorId: string) {
    const connector = await adminApi.updateMcpOAuthRedirect(connectorId)
    replaceById(connectors.value, connector)
    return connector
  }

  async function approveMcpCapabilities(connectorId: string, capabilityDigest: string) {
    const connector = await adminApi.approveMcpCapabilities({ connectorId, capabilityDigest })
    replaceById(connectors.value, connector)
    return connector
  }

  async function setMcpConnectorStatus(connectorId: string, status: 'enabled' | 'disabled') {
    const connector = await adminApi.setMcpConnectorStatus({ connectorId, status })
    replaceById(connectors.value, connector)
    return connector
  }

  function getMcpInvocationAudits(connectorId: string) {
    return adminApi.getMcpInvocationAudits(connectorId)
  }

  async function checkRuntime(runtimeId: string) {
    const runtime = await adminApi.checkRuntime({ runtimeId })
    replaceById(runtimes.value, runtime)
    return runtime
  }

  async function updateRuntimeConfiguration(input: UpdateRuntimeConfigurationInput) {
    const runtime = await adminApi.updateRuntimeConfiguration(input)
    replaceById(runtimes.value, runtime)
    if (input.disabledTools) builtinTools.value = await adminApi.getBuiltinTools()
    if (input.disabledBuiltinSkills) builtinSkills.value = await adminApi.getBuiltinSkills()
    return runtime
  }

  return {
    tasks,
    runtimes,
    workspaces,
    agents,
    agentDetails,
    skills,
    skillVersions,
    skillReleaseRecords,
    skillCategories,
    connectors,
    builtinTools,
    builtinSkills,
    auditEvents,
    operationsSummary,
    health,
    platformStatus,
    agentJoinedWorkspaces,
    grantReconciliation,
    loading,
    error,
    initialized,
    load,
    reloadAgents,
    loadAgent,
    reloadSkills,
    reloadHealth,
    reloadRuntimes,
    createAgentDraft,
    updateAgentDraft,
    setAgentStatus,
    rollbackAgent,
    setAgentWorkspaceJoin,
    loadAgentJoinedWorkspaces,
    loadGrantSourceReconciliation,
    reconcileGrantSources,
    setSkillStatus,
    testSkill,
    startSkillTestRun,
    getSkillTestRun,
    rollbackSkill,
    discardSkillDraft,
    setSkillBuiltinCoverage,
    setSkillCategory,
    setSkillVisibility,
    checkConnector,
    testMcpConnection,
    registerMcpConnector,
    deleteMcpConnector,
    rotateMcpCredential,
    updateMcpConnector,
    updateMcpTokenInstructions,
    registerMcpOAuthConnector,
    replaceMcpOAuthSecret,
    reregisterMcpOAuthClient,
    updateMcpOAuthRedirect,
    setMcpConnectorStatus,
    approveMcpCapabilities,
    getMcpInvocationAudits,
    checkRuntime,
    updateRuntimeConfiguration,
  }
})

function toAgentSummary(agent: AgentDefinition): AgentSummary {
  const { id, name, description, owner, department, visibility, allowWorkspaceJoin, status, version,
    activeVersion, pendingVersionStatus, updatedAt, revision } = agent
  return { id, name, description, owner, department, visibility, allowWorkspaceJoin, status, version,
    activeVersion, pendingVersionStatus, updatedAt, revision }
}

function replaceById<T extends { id: string }>(collection: T[], item: T) {
  const index = collection.findIndex((candidate) => candidate.id === item.id)
  if (index >= 0) collection.splice(index, 1, item)
  else collection.unshift(item)
}

function when<T, E>(allowed: boolean, load: () => Promise<T>, empty: E): Promise<T | E> {
  return allowed ? load() : Promise.resolve(empty)
}
