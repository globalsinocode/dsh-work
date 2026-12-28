import { ApiError, createApiClient, errorReporter, redirectToLogin, uploadTimeoutMs, type ApiErrorPayload, type FailedRequest } from '@dsh-work/ui-core'
import type {
  KnowledgeAdminBaseInput,
  KnowledgeAdminBaseList,
  KnowledgeAdminDepartment,
  KnowledgeAdminMoveInput,
  KnowledgeAdminOverview,
  KnowledgeConnectionInput,
} from '../types/knowledge'
import type { AdminConversation, SkillInstallation } from '../types/assistant'
import type {
  AdminSession,
  AdminTaskSummary,
  AgentGlobalRulesPage,
  GlobalRuleWarning,
  EgressAllowlistEntry,
  EgressAllowlistPage,
  RunEgressAttempt,
  AgentCapabilityDescriptor,
  AgentDefinition,
  AgentLimits,
  AgentModelSetting,
  AgentSummary,
  AgentJoinedWorkspaceRecord,
  AgentAccess,
  AgentRoutine,
  AgentRoutineExecution,
  CreateAgentDraftInput,
  AgentReleaseOverview,
  AgentValidation,
  AgentVersionHistoryItem,
  AgentRunSummary,
  AgentVersionRecord,
  AuditEvent,
  ConnectorDefinition,
  BuiltinToolStatus,
  BuiltinSkillScenario,
  BuiltinSkillStatus,
  McpConnectionTestResult,
  McpConnectorDeletionResult,
  McpInvocationAudit,
  McpOAuthInspection,
  McpOAuthRegistrationInput,
  McpReconciliationPage,
  DingTalkBindingView,
  DingTalkBoundEmployee,
  DingTalkBindPreview,
  DingTalkIntegrationOverview,
  DingTalkSettings,
  DingTalkSettingsInput,
  DingTalkUnboundEmployee,
  GrantSourceReconciliationView,
  HealthComponent,
  IdentityRoleSummary,
  UpdateAgentAccessInput,
  VisibilityAudiencePreview,
  VisibilityInput,
  VisibilityOptions,
  IdentityUserPage,
  IdentityUserSummary,
  ListPage,
  LocalPermissionDefinition,
  OrganizationSnapshot,
  VisibleResource,
  DataProtectionAllowRecord,
  DataProtectionFilter,
  DataProtectionOverview,
  DataProtectionPreview,
  DataProtectionRecordPage,
  DataProtectionTermRecord,
  ModelUsageBreakdownRow,
  ModelUsageDimension,
  ModelUsageExecution,
  ModelUsageFilter,
  ModelUsageOverview,
  ManagedWorkspaceDefinition,
  ModelProvider,
  ModelRoute,
  ProviderTrustLevel,
  ProviderType,
  OperationsSummary,
  PlatformStatus,
  PersistentApproval,
  AgentExperience,
  ExperienceIterationAgentSummary,
  ExperienceIterationApplication,
  RuntimeDefinition,
  SessionListPage,
  SkillDefinition,
  SkillReleaseRecord,
  SkillTestRunProgress,
  SkillVersionRecord,
  UpdateAgentDraftInput,
  UpdateRuntimeConfigurationInput,
  SkillSubmissionReviewDetail,
  SkillSubmissionReviewItem,
  ErrorOccurrenceDetail,
  ErrorOccurrenceFilter,
  ErrorOccurrencePage,
  ErrorLookupResult,
  ErrorRange,
  PlatformConfig,
  RuntimeLimit,
  PlatformSetting,
  RunProblemDetail,
  RunProblemPage,
  RunProblemReason,
  UsageIdlePerson,
  UsageOverview,
  UsagePerson,
  UsagePersonDetail,
  UsageRange,
  SpeechAdminSettings,
  SpeechAdminUpdate,
  SpeechUsageSummary,
} from '../types/domain'

const baseUrl = import.meta.env.VITE_ADMIN_API_BASE_URL ?? '/api/admin/v1'

export class AdminApiError extends ApiError {
  constructor(payload: ApiErrorPayload, status: number, fallback: string) {
    super(payload, status, fallback, '请稍后重试；若问题持续，请检查系统健康。')
    this.name = 'AdminApiError'
  }
}

/**
 * 错误记录（OBS-S1）：管理端没有统一的失败提示入口，页面都经此请求函数拿到失败；
 * 5xx 按接口失败上报，其余（401 跳登录除外）按“提示”类上报，模板取接口的第一段路径。
 */
function reportAdminFailure(path: string, error: AdminApiError, failed: FailedRequest) {
  const reporter = errorReporter()
  if (!reporter || error.status === 401) return
  if (error.status >= 500) {
    reporter.reportApiFailure({ status: error.status, code: error.code, traceId: error.traceId, request: failed })
    return
  }
  const segment = path.split('?')[0]!.split('/').filter(Boolean)[0] ?? 'admin'
  reporter.reportNotice(segment.slice(0, 40), error)
}

const { request } = createApiClient({
  baseUrl,
  failureMessage: status => `管理后台接口请求失败（${status}）`,
  createError: (payload, status, fallback) => new AdminApiError(payload, status, fallback),
  reportFailure: reportAdminFailure,
  onUnauthorized: () => redirectToLogin('admin'),
})

function listQuery(input: Record<string, string | number | undefined>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === '' || value === 'all') continue
    params.set(key === 'pageSize' ? 'page_size' : key, String(value))
  }
  const suffix = params.toString()
  return suffix ? `?${suffix}` : ''
}

export const adminApi = {
  // 企业知识库（功能规则第 11 节，WK-S3）。
  getKnowledgeOverview: () => request<KnowledgeAdminOverview>('/knowledge'),
  updateKnowledgeConnection: (input: KnowledgeConnectionInput) =>
    request<KnowledgeAdminOverview>('/knowledge/connection', { method: 'PUT', body: JSON.stringify(input) }),
  testKnowledgeConnection: (input: { baseUrl?: string; apiKey?: string } = {}) =>
    request<{ ok: boolean; reason: string | null }>('/knowledge/connection/test', { method: 'POST', body: JSON.stringify(input) }),
  /** 校验嵌入模型：在 WeKnora 临时建库、解析一份小文本后删除，可能需要几十秒。 */
  verifyKnowledgeEmbeddingModel: (input: { embeddingModelId: string; baseUrl?: string; apiKey?: string }) =>
    request<{ ok: boolean; reason: string | null; detail: string | null; cleanupFailed: boolean }>('/knowledge/connection/verify-embedding-model', { method: 'POST', body: JSON.stringify(input) }),
  listKnowledgeBases: (options: { status?: 'deleting'; scope?: 'personal' } = {}) => {
    const params = new URLSearchParams()
    if (options.status) params.set('status', options.status)
    if (options.scope) params.set('scope', options.scope)
    const query = params.toString()
    return request<KnowledgeAdminBaseList>(`/knowledge/bases${query ? `?${query}` : ''}`)
  },
  listKnowledgeDepartments: () => request<KnowledgeAdminDepartment[]>('/knowledge/departments'),
  createKnowledgeBase: (input: KnowledgeAdminBaseInput) =>
    request<KnowledgeAdminBaseList>('/knowledge/bases', { method: 'POST', body: JSON.stringify(input) }),
  /** 调整上级：`parentId: null` 设为顶级；管理端只接受部门库树。 */
  moveKnowledgeBase: (knowledgeBaseId: string, input: KnowledgeAdminMoveInput) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/move`, { method: 'POST', body: JSON.stringify(input) }),
  /** 受控对账：仅平台管理员；用于 `deleting` 占位收敛（不能直接改状态/恢复/删除）。 */
  reconcileKnowledgeBase: (knowledgeBaseId: string) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/reconcile`, { method: 'POST' }),
  updateKnowledgeBaseOwner: (knowledgeBaseId: string, ownerDepartmentId: string, convertToDepartment = false) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ownerDepartmentId, ...(convertToDepartment ? { convertToDepartment: true } : {}) }),
    }),
  restoreKnowledgeBase: (knowledgeBaseId: string) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/restore`, { method: 'POST' }),
  deleteKnowledgeBase: (knowledgeBaseId: string) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}`, { method: 'DELETE' }),
  addKnowledgeGrant: (knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/grants`, { method: 'POST', body: JSON.stringify(input) }),
  setKnowledgeMaintainers: (knowledgeBaseId: string, userIds: string[]) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/maintainers`, { method: 'PUT', body: JSON.stringify({ userIds }) }),
  setKnowledgeAudience: (knowledgeBaseId: string, input: { allEmployees: boolean; userIds: string[] }) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/audience`, { method: 'PUT', body: JSON.stringify(input) }),
  revokeKnowledgeGrant: (knowledgeBaseId: string, grantId: string) =>
    request<KnowledgeAdminBaseList>(`/knowledge/bases/${encodeURIComponent(knowledgeBaseId)}/grants/${encodeURIComponent(grantId)}`, { method: 'DELETE' }),
  getExperienceIterationAgents: () =>
    request<ExperienceIterationAgentSummary[]>('/experience-iterations/agents'),
  getExperienceIterationApplications: (agentId?: string, status?: ExperienceIterationApplication['status']) => {
    const query = new URLSearchParams()
    if (agentId) query.set('agentId', agentId)
    if (status) query.set('status', status)
    return request<ExperienceIterationApplication[]>(`/experience-iterations/applications${query.size ? `?${query}` : ''}`)
  },
  reviewExperienceIterationApplication: (applicationId: string, input: { decision: 'approved' | 'rejected'; resolutionKey: string; comment?: string }) =>
    request<ExperienceIterationApplication>(`/experience-iterations/applications/${encodeURIComponent(applicationId)}/review`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  getAgentExperiences: (agentId: string) =>
    request<AgentExperience[]>(`/experience-iterations/agents/${encodeURIComponent(agentId)}/experiences`),
  setAgentExperienceVersion: (agentId: string, entryId: string, input: { versionId: string | null; expectedVersionId: string | null; reason: string }) =>
    request<AgentExperience>(`/experience-iterations/agents/${encodeURIComponent(agentId)}/experiences/${encodeURIComponent(entryId)}/current`, {
      method: 'PUT', body: JSON.stringify(input),
    }),
  getApprovals: (status?: PersistentApproval['status']) => request<PersistentApproval[]>(`/approvals${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  resolveApproval: (approvalId: string, input: { decision: 'approved' | 'rejected'; resolutionKey: string; comment?: string }) =>
    request<PersistentApproval>(`/approvals/${encodeURIComponent(approvalId)}/resolve`, { method: 'POST', body: JSON.stringify(input) }),
  getAssistantConversations: () => request<Array<{ id: string; title: string }>>('/assistant/sessions'),
  getAssistantConversation: (id: string) => request<AdminConversation>(`/assistant/sessions/${encodeURIComponent(id)}`),
  sendAssistantMessage: (input: { sessionId: string; message: string; requestId: string; installationCategory?: string }) => request<AdminConversation>('/assistant/messages', { method: 'POST', body: JSON.stringify(input) }),
  confirmSkillInstallation: (runId: string, planSha256: string) => request<AdminConversation>(`/assistant/runs/${encodeURIComponent(runId)}/confirm`, { method: 'POST', body: JSON.stringify({ planSha256 }) }),
  confirmAssistantProposal: (proposalId: string, proposalSha256: string) => request<AdminConversation>(`/assistant/task-proposals/${encodeURIComponent(proposalId)}/confirm`, { method: 'POST', body: JSON.stringify({ proposalSha256 }) }),
  cancelAssistantProposal: (proposalId: string) => request<AdminConversation>(`/assistant/task-proposals/${encodeURIComponent(proposalId)}/cancel`, { method: 'POST' }),
  confirmAssistantAction: (actionId: string, planSha256: string) => request<AdminConversation>(`/assistant/action-plans/${encodeURIComponent(actionId)}/confirm`, { method: 'POST', body: JSON.stringify({ planSha256 }) }),
  cancelAssistantAction: (actionId: string) => request<AdminConversation>(`/assistant/action-plans/${encodeURIComponent(actionId)}/cancel`, { method: 'POST' }),
  prepareLinkSkillInstallation: (input: { url: string; selected?: string; category: string }) => request<SkillInstallation>('/skill-installations/link', { method: 'POST', body: JSON.stringify(input) }),
  confirmDirectSkillInstallation: (id: string, planSha256: string) => request<SkillInstallation>(`/skill-installations/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: JSON.stringify({ planSha256 }) }),
  prepareZipSkillInstallation: (file: File, category: string) => request<SkillInstallation>(`/skill-installations?category=${encodeURIComponent(category)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'X-File-Name': encodeURIComponent(file.name) },
    body: file, timeoutMs: uploadTimeoutMs(file),
  }),
  confirmZipSkillInstallation: (installationId: string, planSha256: string) => request<SkillInstallation>(`/skill-installations/${encodeURIComponent(installationId)}/confirm`, { method: 'POST', body: JSON.stringify({ planSha256 }) }),
  cancelAssistantRun: (runId: string) => request<AdminConversation>(`/assistant/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),
  retryAssistantRun: (runId: string) => request<AdminConversation>(`/assistant/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST' }),
  getSession: () => request<AdminSession>('/session'),
  getTasks: () => request<AdminTaskSummary[]>('/tasks'),
  getRuntimes: () => request<RuntimeDefinition[]>('/runtimes'),
  checkRuntime: (input: { runtimeId: string }) =>
    request<RuntimeDefinition>('/runtimes/check', { method: 'POST', body: JSON.stringify(input) }),
  updateRuntimeConfiguration: (input: UpdateRuntimeConfigurationInput) =>
    request<RuntimeDefinition>('/runtimes/configuration', { method: 'PATCH', body: JSON.stringify(input) }),
  getSessions: ({ runId, sessionId, ...input }: {
    query?: string; status?: string; workspace?: string; user?: string; runId?: string; sessionId?: string; page?: number; pageSize?: number
  } = {}) =>
    request<SessionListPage>(`/sessions${listQuery({ ...input, run_id: runId, session_id: sessionId })}`),
  getWorkspaces: () => request<ManagedWorkspaceDefinition[]>('/workspaces'),
  /** 列表只返回摘要字段；完整定义用 getAgent。 */
  getAgents: () => request<AgentSummary[]>('/agents'),
  getAgent: (agentId: string) =>
    request<{ agent: AgentDefinition }>(`/agents/${encodeURIComponent(agentId)}?view=definition`),
  /** 定义字段边界与验证限额（与服务端同一份）。 */
  getAgentLimits: () => request<AgentLimits>('/agent-limits'),
  /** 能力开关注册表：能力页按此渲染开关。 */
  getAgentCapabilities: () => request<AgentCapabilityDescriptor[]>('/agent-capabilities'),
  getAgentVersion: (agentId: string, version: string) =>
    request<AgentVersionRecord>(`/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(version)}`),
  createAgentDraft: (input: CreateAgentDraftInput) =>
    request<{ agent: AgentDefinition; version: AgentVersionRecord }>('/agents', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateAgentDraft: ({ agentId, ...input }: UpdateAgentDraftInput) =>
    request<{ agent: AgentDefinition; version: AgentVersionRecord }>(`/agents/${encodeURIComponent(agentId)}/draft`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  setAgentStatus: (input: { agentId: string; status: 'published' | 'disabled'; expectedRevision?: string }) =>
    request<{ agent: AgentDefinition }>(`/agents/${encodeURIComponent(input.agentId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: input.status, expectedRevision: input.expectedRevision }),
    }),
  rollbackAgent: (input: { agentId: string; version: string; expectedRevision?: string }) =>
    request<{ agent: AgentDefinition }>(`/agents/${encodeURIComponent(input.agentId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version: input.version, expectedRevision: input.expectedRevision }),
    }),
  /** 放弃工作草稿，回到当前版本；从未发布的 Agent 不可放弃。 */
  discardAgentDraft: (agentId: string, expectedRevision?: string) =>
    request<AgentReleaseOverview>(`/agents/${encodeURIComponent(agentId)}/draft/discard`, {
      method: 'POST', body: JSON.stringify({ expectedRevision }),
    }),
  setAgentWorkspaceJoin: (input: { agentId: string; allowWorkspaceJoin: boolean }) =>
    request<{ agent: AgentDefinition }>(`/agents/${encodeURIComponent(input.agentId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ allowWorkspaceJoin: input.allowWorkspaceJoin }),
    }),
  getAgentAccess: (agentId: string) =>
    request<AgentAccess>(`/agents/${encodeURIComponent(agentId)}/access`),
  updateAgentAccess: (agentId: string, input: UpdateAgentAccessInput) =>
    request<AgentAccess>(`/agents/${encodeURIComponent(agentId)}/access`, {
      method: 'PATCH', body: JSON.stringify(input),
    }),
  getAgentModel: (agentId: string) =>
    request<AgentModelSetting>(`/agents/${encodeURIComponent(agentId)}/model`),
  /** null 表示跟随平台默认；立即对新运行生效。 */
  setAgentModel: (agentId: string, modelId: string | null) =>
    request<AgentModelSetting>(`/agents/${encodeURIComponent(agentId)}/model`, {
      method: 'PATCH', body: JSON.stringify({ modelId }),
    }),
  getAgentRoutines: (agentId: string) =>
    request<AgentRoutine[]>(`/agents/${encodeURIComponent(agentId)}/routines`),
  createAgentRoutine: (agentId: string, input: Pick<AgentRoutine,
    'name' | 'agentVersionId' | 'workspaceId' | 'recipientUserId' | 'schedule' | 'inputTemplate'>) =>
    request<AgentRoutine>(`/agents/${encodeURIComponent(agentId)}/routines`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  updateAgentRoutine: (agentId: string, routineId: string, input: Partial<Pick<AgentRoutine,
    'name' | 'agentVersionId' | 'workspaceId' | 'recipientUserId' | 'schedule' | 'inputTemplate'>> & { expectedRevision: number }) =>
    request<AgentRoutine>(`/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}`, {
      method: 'PATCH', body: JSON.stringify(input),
    }),
  enableAgentRoutine: (agentId: string, routineId: string, input: { expectedRevision: number }) =>
    request<AgentRoutine>(`/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}/enable`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  setAgentRoutineStatus: (agentId: string, routineId: string, status: 'paused' | 'disabled') =>
    request<AgentRoutine>(`/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}${status === 'paused' ? '/pause' : ''}`, {
      method: status === 'paused' ? 'POST' : 'DELETE',
    }),
  runAgentRoutineNow: (agentId: string, routineId: string, idempotencyKey: string) =>
    request<AgentRoutineExecution>(`/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}/run-now`, {
      method: 'POST', body: JSON.stringify({ idempotencyKey }),
    }),
  getAgentRoutineExecutions: (agentId: string, routineId: string) =>
    request<AgentRoutineExecution[]>(`/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}/executions`),
  getAgentRelease: (agentId: string) =>
    request<{ agent: AgentDefinition; release: AgentReleaseOverview }>(`/agents/${encodeURIComponent(agentId)}`),
  getAgentRuns: (agentId: string, limit = 20) =>
    request<{ items: AgentRunSummary[] }>(`/agents/${encodeURIComponent(agentId)}/runs?limit=${limit}`),
  /** 不传 limit 时返回全部版本（轻量字段）；传 limit 时按游标分页，`before` 为上一页的 nextCursor。 */
  getAgentVersionHistory: (agentId: string, page: { limit?: number; before?: string | null } = {}) => {
    const query = new URLSearchParams()
    if (page.limit !== undefined) query.set('limit', String(page.limit))
    if (page.before) query.set('before', page.before)
    const suffix = query.size ? `?${query}` : ''
    return request<{ items: AgentVersionHistoryItem[]; nextCursor?: string | null }>(`/agents/${encodeURIComponent(agentId)}/versions${suffix}`)
  },
  replaceAgentTestCases: (agentId: string, prompts: string[]) =>
    request<AgentReleaseOverview>(`/agents/${encodeURIComponent(agentId)}/test-cases`, {
      method: 'PUT', body: JSON.stringify({ prompts }),
    }),
  startAgentValidation: (agentId: string) =>
    request<AgentReleaseOverview>(`/agents/${encodeURIComponent(agentId)}/validations`, { method: 'POST' }),
  getAgentValidation: (agentId: string, validationId: string) =>
    request<AgentValidation>(`/agents/${encodeURIComponent(agentId)}/validations/${encodeURIComponent(validationId)}`),
  rerunAgentValidationCase: (agentId: string, validationId: string, caseId: string) =>
    request<AgentValidation>(`/agents/${encodeURIComponent(agentId)}/validations/${encodeURIComponent(validationId)}/cases/${encodeURIComponent(caseId)}/rerun`, { method: 'POST' }),
  setAgentValidationVerdict: (agentId: string, validationId: string, caseId: string, input: { verdict: 'passed' | 'failed'; note?: string }) =>
    request<AgentValidation>(`/agents/${encodeURIComponent(agentId)}/validations/${encodeURIComponent(validationId)}/cases/${encodeURIComponent(caseId)}/verdict`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  /** 只改了欢迎语、示例问题的草稿：沿用当前版本的验证结果直接发布。 */
  publishAgentCatalogChange: (agentId: string, input: { note?: string } = {}) =>
    request<AgentReleaseOverview>(`/agents/${encodeURIComponent(agentId)}/publish-catalog`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  publishAgent: (agentId: string, input: { validationId: string; note?: string }) =>
    request<AgentReleaseOverview>(`/agents/${encodeURIComponent(agentId)}/publish`, {
      method: 'POST', body: JSON.stringify(input),
    }),
  getAgentJoinedWorkspaces: (agentId: string) =>
    request<{ items: AgentJoinedWorkspaceRecord[] }>(`/agents/${encodeURIComponent(agentId)}/workspaces`),
  getGrantSourceReconciliation: () =>
    request<GrantSourceReconciliationView>('/grant-sources/unresolved'),
  reconcileGrantSources: (input: { sourceIds: string[] }) =>
    request<{ reconciled: number; sourceIds: string[]; workspaceIds: string[] }>('/grant-sources/reconcile', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getSkills: () => request<SkillDefinition[]>('/skills'),
  getSkillCategories: () => request<{ categories: string[] }>('/skill-categories'),
  getSkillVersions: () => request<SkillVersionRecord[]>('/skill-versions'),
  getSkillReleaseRecords: () => request<SkillReleaseRecord[]>('/skill-release-records'),
  testSkill: (input: { skillId: string; prompt?: string }) =>
    request<{ id: string; skillId: string; version: string; status: 'passed' | 'failed'; resultSummary: string; testedAt: string }>('/skills/test', { method: 'POST', body: JSON.stringify(input) }),
  startSkillTestRun: (input: { skillId: string; prompt?: string }) =>
    request<SkillTestRunProgress>('/skills/test-runs', { method: 'POST', body: JSON.stringify(input) }),
  getSkillTestRun: (skillId: string, runId: string) =>
    request<SkillTestRunProgress>(`/skills/${encodeURIComponent(skillId)}/test-runs/${encodeURIComponent(runId)}`),
  setSkillStatus: (input: { skillId: string; status: 'published' | 'disabled' }) =>
    request<{ skill: SkillDefinition; release: SkillReleaseRecord }>('/skills/status', { method: 'PATCH', body: JSON.stringify(input) }),
  rollbackSkill: (input: { skillId: string; version: string }) =>
    request<{ skill: SkillDefinition; release: SkillReleaseRecord }>('/skills/rollback', { method: 'POST', body: JSON.stringify(input) }),
  discardSkillDraft: (skillId: string) =>
    request<{ skill: SkillDefinition | null; discardedVersionIds: string[]; discardedSkillIds: string[] }>(`/skills/${encodeURIComponent(skillId)}/draft/discard`, { method: 'POST' }),
  getMcpConnectors: () => request<ConnectorDefinition[]>('/connectors'),
  getBuiltinTools: () => request<BuiltinToolStatus>('/runtimes/builtin-tools'),
  getBuiltinSkills: () => request<BuiltinSkillStatus>('/skills/builtin'),
  setSkillBuiltinCoverage: (input: { skillId: string; scenarios: BuiltinSkillScenario[] }) =>
    request<SkillDefinition>('/skills/builtin-coverage', { method: 'PATCH', body: JSON.stringify(input) }),
  getSkillSubmissions: () => request<SkillSubmissionReviewItem[]>('/skill-submissions'),
  getSkillSubmission: (id: string) => request<SkillSubmissionReviewDetail>(`/skill-submissions/${encodeURIComponent(id)}`),
  getSkillSubmissionFile: (id: string, versionId: string, path: string) =>
    request<{ path: string; size: number; content: string }>(`/skill-submissions/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(path)}`),
  startSkillSubmissionTestRun: (id: string, versionId: string, category?: string) =>
    request<SkillTestRunProgress>(`/skill-submissions/${encodeURIComponent(id)}/test-runs`, { method: 'POST', body: JSON.stringify({ versionId, ...(category ? { category } : {}) }) }),
  getSkillSubmissionTestRun: (id: string, runId: string) =>
    request<SkillTestRunProgress>(`/skill-submissions/${encodeURIComponent(id)}/test-runs/${encodeURIComponent(runId)}`),
  approveSkillSubmission: (id: string, input: { versionId: string; visibility: VisibilityInput }) =>
    request<SkillSubmissionReviewDetail & { skill: SkillDefinition }>(`/skill-submissions/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(input) }),
  rejectSkillSubmission: (id: string, input: { versionId: string; note: string }) =>
    request<SkillSubmissionReviewDetail>(`/skill-submissions/${encodeURIComponent(id)}/reject`, { method: 'POST', body: JSON.stringify(input) }),
  setSkillCategory: (skillId: string, input: { category: string; reason: string }) =>
    request<SkillDefinition>(`/skills/${encodeURIComponent(skillId)}/category`, { method: 'PUT', body: JSON.stringify(input) }),
  setSkillVisibility: (skillId: string, input: { visibility: VisibilityInput; reason: string }) =>
    request<SkillDefinition>(`/skills/${encodeURIComponent(skillId)}/visibility`, { method: 'PUT', body: JSON.stringify(input) }),
  getMcpReconciliation: (status: 'pending' | 'resolved', connectorId?: string) =>
    request<McpReconciliationPage>(`/connectors/mcp/invocations/reconciliation${listQuery({ status, connector_id: connectorId })}`),
  resolveMcpInvocation: (auditId: string, input: { result: 'success' | 'failed'; note: string }) =>
    request<{ resolved: boolean }>(`/connectors/mcp/invocations/${encodeURIComponent(auditId)}/resolve`, { method: 'POST', body: JSON.stringify(input) }),
  getMcpInvocationAudits: (connectorId: string) =>
    request<McpInvocationAudit[]>(`/connectors/mcp/invocations?connector_id=${encodeURIComponent(connectorId)}`),
  testMcpConnection: (input: {
    name: string
    endpoint: string
    authType: 'none' | 'bearer'
    bearerToken?: string
  }) => request<McpConnectionTestResult>('/connectors/mcp/test', { method: 'POST', body: JSON.stringify(input) }),
  registerMcpConnector: (input: {
    name: string
    endpoint: string
    authType: 'none' | 'bearer' | 'user_token'
    bearerToken?: string
    tokenInstructions?: string
    scopeDescription: string
  }) => request<ConnectorDefinition>('/connectors/mcp', { method: 'POST', body: JSON.stringify(input) }),
  updateMcpConnector: (connectorId: string, input: { name: string; scopeDescription: string }) =>
    request<ConnectorDefinition>(`/connectors/mcp/${encodeURIComponent(connectorId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteMcpConnector: (connectorId: string) =>
    request<McpConnectorDeletionResult>(`/connectors/mcp/${encodeURIComponent(connectorId)}`, { method: 'DELETE' }),
  rotateMcpCredential: (input: { connectorId: string; bearerToken: string }) =>
    request<ConnectorDefinition>('/connectors/mcp/credential', { method: 'PATCH', body: JSON.stringify(input) }),
  updateMcpTokenInstructions: (input: { connectorId: string; tokenInstructions: string }) =>
    request<ConnectorDefinition>('/connectors/mcp/token-instructions', { method: 'PATCH', body: JSON.stringify(input) }),
  inspectMcpOAuth: (endpoint: string) =>
    request<McpOAuthInspection>('/connectors/mcp/oauth/inspect', { method: 'POST', body: JSON.stringify({ endpoint }) }),
  registerMcpOAuthConnector: (input: McpOAuthRegistrationInput) =>
    request<ConnectorDefinition>('/connectors/mcp/oauth', { method: 'POST', body: JSON.stringify(input) }),
  replaceMcpOAuthSecret: (connectorId: string, clientSecret: string) =>
    request<ConnectorDefinition>(`/connectors/mcp/oauth/${encodeURIComponent(connectorId)}/client-secret`, { method: 'PUT', body: JSON.stringify({ clientSecret }) }),
  reregisterMcpOAuthClient: (connectorId: string) =>
    request<ConnectorDefinition>(`/connectors/mcp/oauth/${encodeURIComponent(connectorId)}/reregister`, { method: 'POST' }),
  updateMcpOAuthRedirect: (connectorId: string) =>
    request<ConnectorDefinition>(`/connectors/mcp/oauth/${encodeURIComponent(connectorId)}/redirect-uri`, { method: 'POST' }),
  checkConnector: (input: { connectorId: string }) =>
    request<ConnectorDefinition>('/connectors/check', { method: 'POST', body: JSON.stringify(input) }),
  approveMcpCapabilities: (input: { connectorId: string; capabilityDigest: string }) =>
    request<ConnectorDefinition>('/connectors/mcp/capabilities/approve', { method: 'POST', body: JSON.stringify(input) }),
  setMcpConnectorStatus: (input: { connectorId: string; status: 'enabled' | 'disabled' }) =>
    request<ConnectorDefinition>('/connectors/mcp/status', { method: 'PATCH', body: JSON.stringify(input) }),
  getAuditEvents: (input: { query?: string; status?: string; category?: string; page?: number; pageSize?: number } = {}) =>
    request<ListPage<AuditEvent>>(`/audit-events${listQuery(input)}`),
  getOperationsSummary: () => request<OperationsSummary>('/operations/summary'),
  getRunOperations: (runId: string) => request<AuditEvent[]>(`/operations/runs/${encodeURIComponent(runId)}`),
  getHealth: () => request<HealthComponent[]>('/health'),
  getDataProtectionOverview: (filter: DataProtectionFilter) =>
    request<DataProtectionOverview>(`/data-protection/overview${listQuery({ ...filter })}`),
  getDataProtectionRecords: (filter: DataProtectionFilter, page: number, pageSize: number) =>
    request<DataProtectionRecordPage>(`/data-protection/records${listQuery({ ...filter, page, pageSize })}`),
  previewDataProtection: (text: string) =>
    request<DataProtectionPreview>('/data-protection/preview', { method: 'POST', body: JSON.stringify({ text }) }),
  getDataProtectionTerms: () => request<DataProtectionTermRecord[]>('/data-protection/terms'),
  addDataProtectionTerms: (terms: { value: string; caseSensitive: boolean; wholeWord: boolean }[]) =>
    request<{ added: number; skipped: number }>('/data-protection/terms', { method: 'POST', body: JSON.stringify({ terms }) }),
  removeDataProtectionTerm: (id: string) =>
    request<{ removed: true }>(`/data-protection/terms/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getDataProtectionAllowlist: () => request<DataProtectionAllowRecord[]>('/data-protection/allowlist'),
  addDataProtectionAllow: (value: string) =>
    request<{ added: boolean }>('/data-protection/allowlist', { method: 'POST', body: JSON.stringify({ value }) }),
  removeDataProtectionAllow: (id: string) =>
    request<{ removed: true }>(`/data-protection/allowlist/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getModelUsageOverview: (filter: ModelUsageFilter) =>
    request<ModelUsageOverview>(`/model-usage/overview${listQuery({ ...filter })}`),
  getModelUsageBreakdown: (filter: ModelUsageFilter, dimension: ModelUsageDimension) =>
    request<ModelUsageBreakdownRow[]>(`/model-usage/breakdown${listQuery({ ...filter, dimension })}`),
  getModelUsageExecutions: (filter: ModelUsageFilter, page: number, pageSize: number) =>
    request<ListPage<ModelUsageExecution>>(`/model-usage/executions${listQuery({ ...filter, page, pageSize })}`),
  getPlatformConfig: () => request<PlatformConfig>('/platform-config'),
  getAgentGlobalRules: () => request<AgentGlobalRulesPage>('/agent-global-rules'),
  createAgentGlobalRule: (input: { name: string; content: string }) =>
    request<{ id: string; warnings: GlobalRuleWarning[] }>('/agent-global-rules', { method: 'POST', body: JSON.stringify(input) }),
  updateAgentGlobalRule: (id: string, input: { name?: string; content?: string; enabled?: boolean }) =>
    request<{ id: string; warnings: GlobalRuleWarning[] }>(`/agent-global-rules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  reorderAgentGlobalRules: (ids: string[]) =>
    request<{ reordered: true }>('/agent-global-rules/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  deleteAgentGlobalRule: (id: string) =>
    request<{ deleted: true }>(`/agent-global-rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEgressAllowlist: () => request<EgressAllowlistPage>('/platform-config/egress-allowlist'),
  createEgressEntry: (input: { host: string; ports: string; note: string }) =>
    request<EgressAllowlistEntry>('/platform-config/egress-allowlist', { method: 'POST', body: JSON.stringify(input) }),
  updateEgressEntry: (id: string, input: { ports: string; note: string }) =>
    request<EgressAllowlistEntry>(`/platform-config/egress-allowlist/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteEgressEntry: (id: string) =>
    request<{ deleted: true }>(`/platform-config/egress-allowlist/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getRunEgress: (runId: string) =>
    request<{ attempts: RunEgressAttempt[] }>(`/error-records/runs/${encodeURIComponent(runId)}/egress`),
  /** 接受调度的 Runtime 的单次执行超时；Agent 权限按只读选择器访问。 */
  getRuntimeLimits: () => request<RuntimeLimit[]>('/platform-config/runtime-limits'),
  savePlatformSettings: (changes: Array<{ key: string; value: number; revision: number }>) =>
    request<{ settings: PlatformSetting[] }>('/platform-settings', { method: 'PUT', body: JSON.stringify({ changes }) }),
  getUsageOverview: (range: UsageRange, department?: string) =>
    request<UsageOverview>(`/usage-analytics/overview${listQuery({ range, department })}`),
  getUsagePeople: (range: UsageRange, department?: string) =>
    request<{ active: UsagePerson[]; idle: UsageIdlePerson[] }>(`/usage-analytics/people${listQuery({ range, department })}`),
  getUsagePerson: (userId: string, range: UsageRange) =>
    request<UsagePersonDetail>(`/usage-analytics/people/${encodeURIComponent(userId)}${listQuery({ range })}`),
  getErrorOccurrences: (filter: ErrorOccurrenceFilter) =>
    request<ErrorOccurrencePage>(`/error-records/occurrences${listQuery({
      range: filter.range, source: filter.source, q: filter.q, group: filter.groupId, cursor: filter.cursor,
      include_offline: filter.includeOffline ? 'true' : undefined,
      include_notice: filter.includeNotice ? 'true' : undefined,
    })}`),
  getErrorOccurrence: (id: string, range: ErrorRange) =>
    request<ErrorOccurrenceDetail>(`/error-records/occurrences/${encodeURIComponent(id)}${listQuery({ range })}`),
  getRunProblems: (query: { range: ErrorRange; reason?: RunProblemReason; code?: string; rule?: string; q?: string; cursor?: string }) =>
    request<RunProblemPage>(`/error-records/run-problems${listQuery(query)}`),
  getRunProblem: (runId: string, range: ErrorRange) =>
    request<RunProblemDetail>(`/error-records/run-problems/${encodeURIComponent(runId)}${listQuery({ range })}`),
  lookupErrorRecords: (query: string) => request<ErrorLookupResult>(`/error-records/lookup${listQuery({ q: query })}`),
  getModelProviders: () => request<ModelProvider[]>('/model-providers'),
  createModelProvider: (input: {
    key: string
    name: string
    providerType: ProviderType
    trustLevel: ProviderTrustLevel
    baseUrl: string
    apiKey?: string
  }) => request<ModelProvider>('/model-providers', { method: 'POST', body: JSON.stringify(input) }),
  setModelProviderApiKey: (input: { providerId: string; apiKey: string }) =>
    request<ModelProvider>('/model-providers/api-key', { method: 'PATCH', body: JSON.stringify(input) }),
  updateModelProvider: (input: {
    providerId: string
    name: string
    baseUrl: string
    trustLevel: ProviderTrustLevel
  }) => request<ModelProvider>('/model-providers', { method: 'PATCH', body: JSON.stringify(input) }),
  setModelProviderStatus: (input: { providerId: string; status: 'active' | 'disabled' }) =>
    request<ModelProvider>('/model-providers/status', { method: 'PATCH', body: JSON.stringify(input) }),
  listProviderModelCatalog: (input: { providerId: string }) =>
    request<{ modelKeys: string[] }>('/model-providers/catalog', { method: 'POST', body: JSON.stringify(input) }),
  createProviderModel: (input: {
    providerId: string
    modelKey: string
    displayName: string
    capabilities: string[]
  }) => request<ModelProvider>('/provider-models', { method: 'POST', body: JSON.stringify(input) }),
  updateProviderModelCapabilities: (input: { modelId: string; capabilities: string[] }) =>
    request<ModelProvider>('/provider-models/capabilities', { method: 'PATCH', body: JSON.stringify(input) }),
  deleteProviderModel: (modelId: string) =>
    request<ModelProvider>(`/provider-models/${encodeURIComponent(modelId)}`, { method: 'DELETE' }),
  setProviderModelStatus: (input: { modelId: string; status: 'active' | 'disabled' }) =>
    request<ModelProvider>('/provider-models/status', { method: 'PATCH', body: JSON.stringify(input) }),
  getModelRoutes: () => request<ModelRoute[]>('/model-routes'),
  getSpeechSettings: () => request<SpeechAdminSettings>('/speech/settings'),
  updateSpeechSettings: (input: SpeechAdminUpdate) =>
    request<SpeechAdminSettings>('/speech/settings', { method: 'PUT', body: JSON.stringify(input) }),
  getSpeechUsage: () => request<SpeechUsageSummary>('/speech/usage'),
  createModelRoute: (input: {
    key: string
    name: string
    providerModelId: string
    enabled: boolean
  }) => request<ModelRoute>('/model-routes', { method: 'POST', body: JSON.stringify(input) }),
  updateModelRoute: (input: {
    routeId: string
    name: string
    providerModelId: string
    enabled: boolean
  }) => request<ModelRoute>('/model-routes', { method: 'PATCH', body: JSON.stringify(input) }),
  getPlatformStatus: () => request<PlatformStatus>('/platform-status'),
  getIdentityUsers: (input: { query?: string; status?: string; dingtalk?: string; page?: number; pageSize?: number } = {}) => {
    const query = new URLSearchParams()
    if (input.query) query.set('query', input.query)
    if (input.status && input.status !== 'all') query.set('status', input.status)
    if (input.dingtalk && input.dingtalk !== 'all') query.set('dingtalk', input.dingtalk)
    query.set('page', String(input.page ?? 1))
    query.set('page_size', String(input.pageSize ?? 20))
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    return request<IdentityUserPage>(`/identity/users${suffix}`)
  },
  getIdentityRoles: () => request<IdentityRoleSummary[]>('/identity/roles'),
  getLocalPermissions: () => request<LocalPermissionDefinition[]>('/identity/permissions'),
  createIdentityRole: (input: {
    /** 已废弃：角色编码由系统生成（功能规则第 13 节）。 */
    code?: string
    name: string
    description: string
    permissions: string[]
  }) => request<IdentityRoleSummary>('/identity/roles', {
    method: 'POST',
    body: JSON.stringify(input),
  }),
  updateIdentityRole: (roleId: string, input: {
    name: string
    description: string
    status: IdentityRoleSummary['status']
    permissions: string[]
  }) => request<IdentityRoleSummary>(`/identity/roles/${encodeURIComponent(roleId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  }),
  grantIdentityRole: (userId: string, input: { roleId: string; validUntil?: string | null }) =>
    request<IdentityUserSummary>(`/identity/users/${encodeURIComponent(userId)}/roles`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeIdentityRole: (userId: string, roleId: string) =>
    request<IdentityUserSummary>(
      `/identity/users/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
      { method: 'DELETE' },
    ),
  revokeIdentityUserSessions: (userId: string) =>
    request<{ userId: string; revokedSessions: number }>(
      `/identity/users/${encodeURIComponent(userId)}/sessions/revoke`,
      { method: 'POST' },
    ),
  createLocalAccount: (input: { username: string; password: string; name: string; departmentId?: string; email?: string }) =>
    request<{ userId: string; username: string }>('/identity/users', { method: 'POST', body: JSON.stringify(input) }),
  checkLocalLoginAccount: (username: string) =>
    request<{ username: string; available: boolean }>('/identity/login-account/check', { method: 'POST', body: JSON.stringify({ username }) }),
  resetLocalPassword: (userId: string, password: string) =>
    request<{ userId: string }>(`/identity/users/${encodeURIComponent(userId)}/password`, { method: 'POST', body: JSON.stringify({ password }) }),
  setLocalAccountStatus: (userId: string, status: 'active' | 'disabled') =>
    request<{ userId: string; status: string }>(`/identity/users/${encodeURIComponent(userId)}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  getOrganization: () => request<OrganizationSnapshot>('/organization'),
  getVisibilityOptions: () => request<VisibilityOptions>('/visibility-options'),
  /** 可见范围覆盖的在职员工人数与操作人本人是否在内（只读预览）。 */
  previewVisibilityAudience: (visibility: VisibilityInput) =>
    request<VisibilityAudiencePreview>(`/visibility-options/audience?visibility=${encodeURIComponent(JSON.stringify(visibility))}`),
  createDepartment: (parentId: string, name: string) =>
    request<OrganizationSnapshot>('/organization/departments', { method: 'POST', body: JSON.stringify({ parentId, name }) }),
  updateDepartment: (departmentId: string, input: { name?: string; parentId?: string }) =>
    request<OrganizationSnapshot>(`/organization/departments/${encodeURIComponent(departmentId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  reorderDepartment: (departmentId: string, direction: 'up' | 'down') =>
    request<OrganizationSnapshot>(`/organization/departments/${encodeURIComponent(departmentId)}/reorder`, { method: 'POST', body: JSON.stringify({ direction }) }),
  removeDepartment: (departmentId: string) =>
    request<OrganizationSnapshot>(`/organization/departments/${encodeURIComponent(departmentId)}`, { method: 'DELETE' }),
  addDepartmentMembers: (departmentId: string, userIds: string[]) =>
    request<OrganizationSnapshot>(`/organization/departments/${encodeURIComponent(departmentId)}/members`, { method: 'POST', body: JSON.stringify({ userIds }) }),
  removeDepartmentMember: (departmentId: string, userId: string, newPrimaryDepartmentId?: string) => request<OrganizationSnapshot>(
    `/organization/departments/${encodeURIComponent(departmentId)}/members/${encodeURIComponent(userId)}${newPrimaryDepartmentId ? `?new_primary_department_id=${encodeURIComponent(newPrimaryDepartmentId)}` : ''}`,
    { method: 'DELETE' },
  ),
  departmentVisibleResources: (departmentId: string) =>
    request<{ items: VisibleResource[] }>(`/organization/departments/${encodeURIComponent(departmentId)}/visible-resources`).then(page => page.items),
  userUsableResources: (userId: string) =>
    request<{ items: VisibleResource[] }>(`/identity/users/${encodeURIComponent(userId)}/usable-resources`).then(page => page.items),
  setDepartmentManagers: (departmentId: string, userIds: string[]) =>
    request<OrganizationSnapshot>(`/organization/departments/${encodeURIComponent(departmentId)}/managers`, { method: 'PUT', body: JSON.stringify({ userIds }) }),
  setPrimaryDepartment: (departmentId: string, userId: string) => request<OrganizationSnapshot>(
    `/organization/departments/${encodeURIComponent(departmentId)}/members/${encodeURIComponent(userId)}/primary`,
    { method: 'PUT' },
  ),
  // 钉钉接入 DT-S1：管理员代绑、解绑与“钉钉集成”页。
  getDingTalkBinding: (userId: string) => request<DingTalkBindingView>(`/identity/users/${encodeURIComponent(userId)}/dingtalk-binding`),
  previewDingTalkBinding: (userId: string, mobile: string) =>
    request<DingTalkBindPreview>(`/identity/users/${encodeURIComponent(userId)}/dingtalk-binding/preview`, { method: 'POST', body: JSON.stringify({ mobile }) }),
  confirmDingTalkBinding: (userId: string, input: { confirmationToken: string; identityConfirmed?: boolean; rebind?: boolean }) =>
    request<DingTalkBindingView>(`/identity/users/${encodeURIComponent(userId)}/dingtalk-binding/confirm`, { method: 'POST', body: JSON.stringify(input) }),
  unbindDingTalk: (userId: string, lockSelfRebind = false) =>
    request<DingTalkBindingView>(`/identity/users/${encodeURIComponent(userId)}/dingtalk-binding${lockSelfRebind ? '?lock_self_rebind=true' : ''}`, { method: 'DELETE' }),
  unlockDingTalkSelfBinding: (userId: string) =>
    request<DingTalkBindingView>(`/identity/users/${encodeURIComponent(userId)}/dingtalk-binding/unlock`, { method: 'POST' }),
  getDingTalkOverview: () => request<DingTalkIntegrationOverview>('/dingtalk/overview'),
  getDingTalkSettings: () => request<DingTalkSettings>('/dingtalk/settings'),
  saveDingTalkSettings: (input: DingTalkSettingsInput) => request<DingTalkSettings>('/dingtalk/settings', { method: 'PUT', body: JSON.stringify(input) }),
  clearDingTalkSettings: () => request<DingTalkSettings>('/dingtalk/settings', { method: 'DELETE' }),
  checkDingTalkConnection: () => request<DingTalkIntegrationOverview>('/dingtalk/connection-check', { method: 'POST' }),
  getDingTalkBound: (page = 1, search = '') => request<{ items: DingTalkBoundEmployee[]; total: number; page: number; pageSize: number }>(
    `/dingtalk/bound?page=${page}&page_size=50${search ? `&query=${encodeURIComponent(search)}` : ''}`),
  getDingTalkUnbound: (page = 1) => request<{ items: DingTalkUnboundEmployee[]; total: number; page: number; pageSize: number }>(`/dingtalk/unbound?page=${page}&page_size=50`),
  remindDingTalkBinding: (input: { userIds?: string[]; all?: boolean }) =>
    request<{ reminded: number }>('/dingtalk/reminders', { method: 'POST', body: JSON.stringify(input) }),
  decideDingTalkDepartureCheck: (runId: string, decision: 'confirm' | 'dismiss') =>
    request<{ invalidated: number }>(`/dingtalk/departure-checks/${encodeURIComponent(runId)}/decision`, { method: 'POST', body: JSON.stringify({ decision }) }),
}
