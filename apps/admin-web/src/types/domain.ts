/** Admin API DTOs. They are intentionally owned by the management application. */
export type AdminRole = 'business_admin' | 'platform_admin' | 'auditor'

export interface PersistentApproval {
  id: string
  runId: string
  taskId: string
  sourceAttemptId: string
  checkpointId: string
  checkpointDigest: string
  actionName: string
  parameterDigest: string
  resourceRef: string
  executionIdentity: string
  executorPrincipalId?: string | null
  resolverPrincipalId?: string | null
  dataVersion: string
  riskLevel: 'medium' | 'high'
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
  expiresAt: string
  requestedAt: string
  resolvedBy: string | null
  resolvedAt: string | null
  resumedAttemptId: string | null
  actionConsumedAt: string | null
}

export interface ExperienceIterationAgentSummary {
  agentId: string
  agentName: string
  agentVersion: string
  agentStatus: string
  totalApplications: number
  pendingApplications: number
  approvedApplications: number
  rejectedApplications: number
  latestApplicationAt: string | null
}

/** AE-04 已发布经验；当前版本为空表示已停用，不再被检索。 */
export interface AgentExperience {
  entryId: string
  agentId: string
  title: string
  currentVersionId: string | null
  versions: Array<{
    id: string
    version: number
    title: string
    content: string
    contentDigest: string
    publishedAt: string
    publishedBy: string
    usable: boolean
  }>
  updatedAt: string
}

export interface ExperienceIterationApplication {
  id: string
  agentId: string
  agentName: string
  sourceAgentVersionId: string
  sourceAgentVersion: string
  sourceRunId: string
  sourceAttemptId: string
  proposedBy: string
  title: string
  content: string
  contentDigest: string
  status: 'pending' | 'approved' | 'rejected'
  reviewedBy: string | null
  reviewedAt: string | null
  reviewComment: string | null
  publishedVersionId: string | null
  createdAt: string
}

export interface AdminUserProfile {
  id: string
  name: string
  title: string
  department: string
  avatarText: string
  role: AdminRole
  dataScopes: string[]
}

export interface AdminSession {
  user: AdminUserProfile
  identityProvider: 'prototype-sso' | 'local-password'
  apiAudience: 'admin'
  permissions: string[]
  /** 各模块的可用级别（功能规则第 13 节）；旧服务端没有时由前端按权限码推算。 */
  adminModules?: Partial<Record<'agent' | 'skill' | 'connector' | 'model' | 'dlp' | 'knowledge' | 'org' | 'identity' | 'dingtalk' | 'ops' | 'config', 'none' | 'read' | 'write'>>
  platformAdmin?: boolean
}

export interface IdentityRoleSummary {
  id: string
  code: string
  name: string
  description: string
  status: 'active' | 'disabled'
  permissions: string[]
  dataScopes: string[]
  userCount: number
  system: boolean
  updatedAt: string
}

export interface AgentAccessRoleOption {
  id: string
  name: string
  status: 'active' | 'disabled'
  /** 角色带有管理端或审计权限；授予 Agent 时提示风险。旧服务端未返回时视为 false。 */
  privileged?: boolean
}

/** 组织架构 ORG-S1：部门树、成员与员工清单；写操作返回同一结构。 */
export interface OrganizationDepartment {
  id: string
  parentId: string | null
  name: string
  sortOrder: number
}

export interface OrganizationMember {
  departmentId: string
  userId: string
  primary: boolean
}

export interface OrganizationEmployee {
  id: string
  name: string
  email: string | null
  loginAccount: string | null
  status: 'active' | 'disabled'
}

export interface OrganizationGrant {
  id: string
  departmentId: string
  departmentName: string
  roleId: string
  includeDescendants: boolean
  status: 'active' | 'invalid'
}

export interface OrganizationRole {
  id: string
  code: string
  name: string
  status: 'active' | 'disabled'
  assignable: boolean
}

export interface OrganizationRoleAssignment {
  userId: string
  roleId: string
  source: 'direct' | { grantId: string }
}

export interface OrganizationSnapshot {
  departments: OrganizationDepartment[]
  members: OrganizationMember[]
  employees: OrganizationEmployee[]
  grants: OrganizationGrant[]
  roles: OrganizationRole[]
  roleAssignments: OrganizationRoleAssignment[]
}

export interface IdentityUserSummary {
  id: string
  username?: string | null
  loginAccount: string | null
  name: string
  email: string | null
  department: string
  status: 'active' | 'disabled'
  authorizationVersion: number
  roles: Array<Pick<IdentityRoleSummary, 'id' | 'code' | 'name' | 'status'>>
  /** 来自部门授权的角色，只能在“组织架构”中修改。 */
  departmentRoles?: Array<Pick<IdentityRoleSummary, 'id' | 'code' | 'name' | 'status'> & { departmentName: string; grantId: string }>
  dataScopes: string[]
  activeSessionCount: number
  lastSeenAt: string | null
  /** 钉钉绑定（钉钉接入 DT-S1）。 */
  dingtalk?: {
    status: DingTalkBindingStatus
    boundBy: 'self' | 'admin' | null
    dingtalkName: string | null
    revokeReason: string | null
    selfRebindLocked: boolean
  } | null
}

export type DingTalkBindingStatus = 'bound' | 'unbound' | 'invalid'

export interface DingTalkBindingCounts {
  activeLocal: number
  bound: number
  selfBound: number
  adminBound: number
  unbound: number
  invalid: number
}

export interface DingTalkBindingView {
  status: DingTalkBindingStatus
  binding: {
    id: string
    dingtalkName: string | null
    dingtalkDepartment: string | null
    boundBy: 'self' | 'admin'
    boundByAdminName: string | null
    boundAt: string
  } | null
  invalid: { reason: string | null; at: string } | null
  selfRebindLocked: boolean
}

export interface DingTalkBindPreview {
  confirmationToken: string
  expiresInSeconds: number
  dingtalkName: string | null
  dingtalkDepartment: string | null
  maskedMobile: string
  platformName: string
  nameMatches: boolean
  requireIdentityConfirmation: boolean
  conflict: { userId: string; name: string } | null
}

export interface DingTalkIntegrationOverview {
  configured: boolean
  agentId: string | null
  publicEntries: string[]
  connection: {
    checkedAt: string | null
    status: 'ok' | 'configuration_error' | 'unavailable' | null
    capabilities: Record<string, 'ok' | 'denied' | 'unknown'>
    message: string | null
  } | null
  counts: DingTalkBindingCounts
  departureCheck: {
    lastRun: { id: string; startedAt: string; status: string; checked: number; departed: number; failed: number; bound: number; errorCodes: Record<string, number> } | null
    pausedRun: { id: string; pending: number; bound: number } | null
    persistentWarning: boolean
  }
}

export interface DingTalkUnboundEmployee {
  id: string
  name: string
  loginAccount: string
  department: string
  status: 'unbound' | 'invalid'
  revokeReason: string | null
  selfRebindLocked: boolean
  /** 当前管理员能否操作这名员工的绑定（不能操作自己、平台管理员或权限更高的员工）。 */
  manageable: boolean
}

/** 钉钉集成 › 已绑定名单（只有钉钉权限也可查看）。 */
export interface DingTalkBoundEmployee {
  id: string
  name: string
  loginAccount: string
  department: string
  dingtalkName: string | null
  boundBy: 'self' | 'admin'
  boundAt: string
  manageable: boolean
}

export interface IdentityUserPage {
  items: IdentityUserSummary[]
  total: number
  page: number
  pageSize: number
  summary: {
    synchronized: number
    active: number
    authorized: number
    dingtalk?: DingTalkBindingCounts
  }
}

export interface LocalPermissionDefinition {
  code: string
  name: string
  category: string
  description: string
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export interface AdminTaskSummary {
  id: string
  status: RunStatus
}

export interface RuntimeDefinition {
  id: string
  name: string
  environment: string
  mode: 'prototype' | 'dsh-worker'
  status: 'healthy' | 'degraded' | 'offline'
  schedulingStatus: 'accepting' | 'draining' | 'disabled'
  version: string
  endpoint: string
  maxConcurrentWorkers: number
  activeWorkers: number
  queuedRuns: number
  attemptTimeoutMinutes: number
  lastHeartbeat: string
  checkedAt: string
  healthMessage: string
  capabilities: string[]
  /** 管理员紧急停用的 DSH 内置工具；新运行不再装配，在途运行下一次调用被拒绝。 */
  disabledTools: string[]
  /** 管理员紧急停用的平台内置 Skill；新运行不再装配，在途运行再激活时被拒绝。 */
  disabledBuiltinSkills: string[]
}

/** 内置工具注册表条目：随代码发布，只读展示。 */
export interface BuiltinTool {
  name: string
  label: string
  source: 'dsh' | 'platform'
  effect: 'read' | 'write'
  risk: 'low' | 'medium'
  assembly: 'always' | 'agent-opt-in' | 'runtime' | 'purpose' | 'workspace' | 'execution-container' | 'personal-conversation'
  constraints: string[]
}

export interface BuiltinToolStatus {
  tools: BuiltinTool[]
  disabledTools: string[]
  /** 服务启动时与 DSH 工具目录的比对结果；未比对时为 null。 */
  catalog: { checkedAt: string; missingTools: string[] } | { checkedAt: string; error: string } | null
  /** 本次启动的执行容器状态：不可用时所有 Agent 运行被拒绝（执行隔离方案 4.9）。 */
  executionContainer: {
    status: 'available' | 'unavailable'
    /** 数据卷剩余空间低于阈值，暂不运行命令（执行隔离 4.7）。 */
    diskLow?: boolean
  }
}

/** Runtime 运行操作；容量与单次执行超时改在“平台配置”中修改（运行参数配置方案 RP14）。 */
export interface UpdateRuntimeConfigurationInput {
  runtimeId: string
  schedulingStatus: RuntimeDefinition['schedulingStatus']
  /** 省略时保留当前停用清单。 */
  disabledTools?: string[]
  /** 省略时保留当前内置 Skill 停用清单。 */
  disabledBuiltinSkills?: string[]
}

export type BuiltinSkillScenario = 'file-analysis' | 'html-page' | 'office-document'

/** 平台内置 Skill：随代码发布，只读展示。 */
export interface BuiltinSkill {
  id: string
  name: string
  description: string
  version: string
  scenario: BuiltinSkillScenario
  instructions: string
  tools: string[]
  files: Array<{ path: string; size: number }>
}

export interface BuiltinSkillStatus {
  skills: BuiltinSkill[]
  scenarios: Array<{ id: BuiltinSkillScenario; label: string }>
  disabledBuiltinSkills: string[]
}

export interface SessionDefinition {
  id: string
  title: string
  user: string
  workspaceId: string
  workspaceName: string
  agentId: string
  agentName: string
  agentVersion: string
  runId: string
  status: RunStatus
  runCount: number
  messageCount: number
  tokenUsage: number
  createdAt: string
  updatedAt: string
  traceId: string
}

export interface ManagedWorkspaceDefinition {
  id: string
  name: string
  description: string
  type: 'team'
  creator: string
  memberCount: number
  sessionCount: number
  artifactCount: number
  fileCount: number
  createdAt: string
  updatedAt: string
}

export type PublishStatus = 'draft' | 'published' | 'disabled'

/** 验证时草稿冻结为 candidate（不可变），通过验证后发布为 published。 */
export type AgentVersionStatus = PublishStatus | 'candidate'

export type AgentMcpScope =
  | { mode: 'none'; connectorIds: [] }
  | { mode: 'selected'; connectorIds: string[] }

export interface AgentDefinition {
  id: string
  name: string
  description: string
  owner: string
  department: string
  /** 员工可见范围的摘要文字，由 roleIds 派生。 */
  visibility: string
  /** Agent 级可见角色：哪些角色可以向它请求工作；在岗位权限中修改，立即生效。 */
  roleIds: string[]
  allowWorkspaceJoin: boolean
  status: PublishStatus
  version: string
  /** 当前版本指针指向的已发布版本；从未发布时为 null。`version` 是工作版本（有草稿时为草稿）。 */
  activeVersion?: string | null
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions?: string | null
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  /** 是否允许联网搜索（web_search）；其他内置工具由平台统一装配。 */
  webSearchEnabled: boolean
  /** 是否允许项目任务管理（project_task_*）。 */
  projectTasksEnabled: boolean
  /** 是否可推荐其他 AI 同事（只在员工个人对话中生效）。 */
  agentRecommendationEnabled?: boolean
  /** 是否可创建 Skill（只在员工个人对话中生效，草稿由员工提交审核）。 */
  skillCreationEnabled?: boolean
  /** 是否可读取网页（只能打开员工消息或联网搜索结果中的公网网址）。 */
  webFetchEnabled?: boolean
  mcpScope?: AgentMcpScope
  updatedAt: string
  /** 草稿编辑的乐观并发修订，保存时回传为 expectedRevision；原型模式不提供。 */
  revision?: string
}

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

/** S2 岗位权限：谁可以向 Agent 请求工作、它持有哪些岗位角色、能接触哪些数据。属于 Agent，修改立即生效。 */
export interface AgentAccess {
  agentId: string
  /** 乐观并发修订号，保存时回传为 expectedRevision。 */
  revision: number
  principalId: string
  principalStatus: 'active' | 'disabled'
  visibleRoleIds: string[]
  roleIds: string[]
  dataScopes: string[]
  roleOptions: AgentAccessRoleOption[]
  scopeOptions: string[]
  routines: Array<{
    id: string; name: string; status: string; schedule: Partial<AgentRoutineSchedule>
    recipientUserId: string; recipientName: string
  }>
}

export interface UpdateAgentAccessInput {
  expectedRevision: number
  visibleRoleIds: string[]
  roleIds: string[]
  dataScopes: string[]
  principalStatus?: 'active' | 'disabled'
}

export type AgentRoutineSchedule =
  | { kind: 'manual'; timezone: string }
  | { kind: 'daily' | 'weekly'; timezone: string; timeOfDay: string; weekdays?: number[] }
  | { kind: 'event'; timezone: string; eventType: string }

export interface AgentRoutine {
  id: string
  agentId: string
  agentVersionId: string
  workspaceId: string
  recipientUserId: string
  name: string
  schedule: AgentRoutineSchedule
  scheduleRevision: number
  nextSlotUtc: string | null
  inputTemplate: { prompt: string; budget: { timeoutSeconds?: number; maxToolCalls?: number; maxOutputBytes?: number } }
  approvedRoleIds: string[]
  approvedDataScopes: string[]
  revision: number
  status: 'draft' | 'enabled' | 'paused' | 'disabled'
  lastAdmissionStatus?: 'accepted' | 'skipped' | 'interrupted' | null
  lastReasonCode?: string | null
  createdBy: string
  approvedBy: string | null
  approvedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface AgentRoutineExecution {
  id: string
  routineId: string
  triggerId: string
  kind: 'scheduled' | 'manual' | 'event' | 'missed'
  plannedSlotUtc: string | null
  missedFromUtc: string | null
  missedToUtc: string | null
  taskId: string | null
  runId: string | null
  admissionStatus: 'accepted' | 'skipped' | 'interrupted'
  reasonCode: string | null
  runStatus?: string | null
  resultOutcome?: string | null
  createdAt: string
}

export interface GrantSourceReconciliationItem {
  sourceId: string
  workspaceId: string
  workspaceName: string
  capabilityType: 'agent' | 'skill' | 'tool'
  capabilityVersionId: string
  capabilityLabel: string
  createdBy: string
  createdAt: string
  possibleAgents: Array<{
    agentId: string
    agentName: string
    versionId: string
    version: string
    agentStatus: string
  }>
  inferenceNote: string
}

export interface GrantSourceReconciliationView {
  items: GrantSourceReconciliationItem[]
  workspaceSummary: Array<{ workspaceId: string, workspaceName: string, unresolvedCount: number }>
}

export interface AgentDraftConfiguration {
  id: string
  name: string
  description: string
  owner: string
  department: string
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions?: string | null
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  /** 编辑时省略则保留当前设置，新建时默认关闭。 */
  webSearchEnabled?: boolean
  /** 编辑时省略则保留当前设置，新建时默认关闭。 */
  projectTasksEnabled?: boolean
  /** 编辑时省略则保留当前设置，新建时默认关闭。 */
  agentRecommendationEnabled?: boolean
  skillCreationEnabled?: boolean
  /** 是否可读取网页（只能打开员工消息或联网搜索结果中的公网网址）。 */
  webFetchEnabled?: boolean
  mcpScope?: AgentMcpScope
  changeSummary: string
}

export interface CreateAgentDraftInput extends AgentDraftConfiguration {
  executionRoleIds?: string[]
  executionDataScopes?: string[]
}

export interface UpdateAgentDraftInput extends Omit<AgentDraftConfiguration, 'id'> {
  agentId: string
  /** 打开编辑器时读取的修订；Agent 已被其他操作修改时服务端拒绝保存。 */
  expectedRevision?: string
}

export interface AgentVersionRecord {
  id: string
  agentId: string
  version: string
  status: AgentVersionStatus
  createdAt: string
  createdBy: string
  publishedAt?: string
  publishedBy?: string
  sourceVersion?: string
  summary: string
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions?: string | null
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  webSearchEnabled: boolean
  projectTasksEnabled: boolean
  agentRecommendationEnabled?: boolean
  skillCreationEnabled?: boolean
  /** 是否可读取网页（只能打开员工消息或联网搜索结果中的公网网址）。 */
  webFetchEnabled?: boolean
  mcpScope?: AgentMcpScope
}

export interface SkillDefinition {
  packageSha256?: string
  installationRole?: 'standalone' | 'root' | 'dependency'
  dependencies?: SkillDependencySummary[]
  id: string
  name: string
  version: string
  activeVersion?: string
  category: string
  owner: string
  status: PublishStatus
  description: string
  instructions: string
  toolIds: string[]
  testPrompt: string
  /** 管理员设置的“覆盖内置场景”：运行中有该 Skill 时去掉对应场景的平台内置 Skill。 */
  coveredBuiltinScenarios?: BuiltinSkillScenario[]
  /** Skill 可见范围：null 为全员；否则只有这些角色的员工能在 Skill 广场选用（Agent 固定引用不受限）。 */
  visibleRoleIds?: string[] | null
  /** 待发布版本来自员工提交：只能在“待审核”中审核发布。 */
  submissionDraft?: boolean
  /** 当前执行镜像缺少的、活动版本需要的 Python 依赖；为空时不返回。 */
  missingPythonDependencies?: string[]
  updatedAt: string
}

/** 员工 Skill 提交的严格试运行状态（功能规则 5.6）。 */
export type SkillSubmissionTrialStatus = 'not_started' | 'running' | 'unconfirmed' | 'passed' | 'failed'

export interface SkillSubmissionReviewItem {
  id: string
  name: string
  description: string
  submitter: { id: string; displayName: string }
  source: 'conversation' | 'zip' | 'link'
  sessionId: string | null
  status: 'pending' | 'approved' | 'rejected'
  versionId: string
  versionNumber: number
  scriptCount: number
  publishedSkillId?: string
  /** 修订的已发布 Skill 当前可见范围（null 为全员），通过时默认沿用。 */
  publishedVisibleRoleIds?: string[] | null
  trial: { status: SkillSubmissionTrialStatus; runId?: string; testedAt?: string }
  submittedAt: string
}

export interface SkillSubmissionReviewDetail extends SkillSubmissionReviewItem {
  category: string
  files: Array<{ path: string; size: number; script: boolean }>
  compatibility: { status: 'compatible' | 'needs_review' | 'incompatible'; issues: Array<{ code: string; severity: 'warning' | 'error'; message: string }> }
  trial: SkillSubmissionReviewItem['trial'] & { skillId?: string; resultSummary?: string }
}

/** 语音转写管理配置（功能规则第 2.5 节）。 */
export interface SpeechTranscriptionAdmin {
  configured: boolean
  displayName: string
  baseUrl: string | null
  model: string | null
  enabled: boolean
  credentialHint: string | null
  credentialReadable: boolean
  approvedHost: string | null
  dataRegion: string | null
  retentionPolicy: string | null
  trainingUse: string | null
  subprocessors: string | null
  zeroRetentionVerified: boolean
  approvalRef: string | null
  lastCheckAt: string | null
  lastCheckOk: boolean | null
  lastCheckReason: string | null
}

export interface SkillDependencySummary {
  id: string
  name: string
  version: string
  status: PublishStatus
  depth: number
}

export interface SkillVersionRecord {
  id: string
  skillId: string
  version: string
  name: string
  category: string
  description: string
  instructions: string
  toolIds: string[]
  testPrompt: string
  status: PublishStatus
  createdAt: string
  createdBy: string
  publishedAt?: string
  publishedBy?: string
  sourceVersion?: string
  summary: string
}

export interface SkillReleaseRecord {
  id: string
  skillId: string
  version: string
  action: 'published' | 'enabled' | 'disabled' | 'rollback'
  actor: string
  time: string
  note: string
}

export interface SkillTestRunProgress {
  runId: string
  skillId: string
  version: string
  status: 'queued' | 'running' | 'waiting' | 'cancel_requested' | 'passed' | 'failed' | 'cancelled'
  resultSummary?: string
  testedAt?: string
  steps: Array<{
    id: string
    title: string
    description: string
    status: 'pending' | 'running' | 'completed' | 'failed'
    occurredAt?: string
  }>
}

export interface ConnectorDefinition {
  id: string
  name: string
  system: string
  status: 'healthy' | 'degraded' | 'offline' | 'disabled'
  toolCount: number
  protocol: 'runtime' | 'rest' | 'openapi' | 'mcp' | 'database'
  endpoint: string
  authType: string
  credentialRef: string
  scopeDescription: string
  latency: string
  lastCheckedAt: string
  lastHealthMessage?: string
  createdAt?: string
  createdBy?: string
  updatedAt?: string
  mcp?: {
    serverName: string
    transport: 'streamable-http'
    approvalStatus: 'draft' | 'pending_review' | 'approved' | 'changes_pending'
    capabilityDigest: string | null
    approvedDigest: string | null
    capabilityCount: number
    /** 生效清单：Agent 运行时只能调用这些 Tool。 */
    capabilities: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
    /** 已发现但未生效的 Tool（新增或输入 Schema 变化），须管理员确认。 */
    pendingCapabilities: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
    discoveredAt: string | null
    reviewedAt: string | null
    reviewedBy: string | null
    /** 外部业务应用接入 EA-S1：“发送员工身份”开关；旧服务端缺省。 */
    employeeIdentity?: {
      enabled: boolean
      /** false 时不能开启（无认证或凭据与其他连接器共用），原因见 unavailableReason。 */
      available: boolean
      unavailableReason?: string
    }
  }
}

export interface McpConnectionTestResult {
  status: 'reachable'
  endpoint: string
  latencyMs: number
  capabilityCount: number
  capabilities: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
}

export interface McpConnectorDeletionResult {
  connectorId: string
  credentialDestroyed: boolean
}

export interface McpInvocationAudit {
  id: string
  runId: string
  attemptId: string
  connectorId: string
  actorUserId: string
  executorPrincipalId?: string | null
  capabilityName: string
  parameterDigest: string
  result: 'success' | 'failed' | 'unknown'
  /** EA-S1：该次调用携带的调用上下文；null 或缺省表示没有发送。 */
  callContext?: 'personal' | 'shared' | null
  occurredAt: string
  resolvedResult?: 'success' | 'failed' | null
  resolvedBy?: string | null
  resolvedAt?: string | null
  resolutionNote?: string | null
}

export interface McpReconciliationItem extends McpInvocationAudit {
  connectorName: string
  connectorDeleted: boolean
  actorName: string | null
  executorName: string | null
  resolvedByName: string | null
}

export interface McpReconciliationPage {
  items: McpReconciliationItem[]
  limit: number
  connectors: Array<{ id: string; name: string; deleted: boolean; pendingCount: number; resolvedCount: number }>
}

export interface AuditEvent {
  id: string
  time: string
  actor: string
  department: string
  category: 'management' | 'security' | 'run' | 'model' | 'tool' | 'artifact'
  action: string
  objectType: string
  objectId: string
  object: string
  status: 'success' | 'failed' | 'blocked'
  traceId: string
  runId: string | null
  attemptId: string | null
  detail: string
}

export interface OperationsSummary {
  runs24h: number
  successfulRuns24h: number
  failedRuns24h: number
  modelTokens24h: number
  toolCalls24h: number
  artifacts24h: number
  attentionEvents24h: number
}

export interface HealthComponent {
  id: string
  name: string
  category: 'application' | 'runtime' | 'dependency'
  status: 'healthy' | 'warning' | 'offline'
  detail: string
  message: string
  checkedAt: string
}


export interface ListPage<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export interface SessionListPage extends ListPage<SessionDefinition> {
  summary: {
    total: number
    active: number
    awaitingApproval: number
    failed: number
  }
  facets: {
    workspaces: { id: string; name: string }[]
  }
  /** 按员工筛选时的员工；员工不存在时为 null。 */
  filterUser?: { id: string; name: string } | null
}

/** 数据防护页（管理端）：与服务端 domain/data-protection.ts 同构。 */
export interface DataProtectionFilter {
  range: ModelUsageRange
  category?: string
  action?: string
  employee?: string
}
export interface DataProtectionOverview {
  externalRequests: number
  maskedRequests: number
  blockedMessages: number
  imageRequests: number
  secret: number
  personal: number
  term: number
}
export interface DataProtectionRecord {
  id: string
  time: string
  employeeId: string | null
  employeeName: string
  department: string
  source: RunSource
  action: 'masked' | 'blocked'
  secret: number
  personal: number
  term: number
  runId: string | null
  attemptId: string | null
  providerName: string | null
  model: string | null
  endpoint: 'chat' | 'search' | null
  trustLevel: 'internal' | 'external' | null
  hasImage: boolean
  entry: string | null
  sessionId: string | null
}
export interface DataProtectionRecordPage {
  items: DataProtectionRecord[]
  total: number
  page: number
  pageSize: number
}
export interface DataProtectionTermRecord {
  id: string
  value: string
  caseSensitive: boolean
  wholeWord: boolean
  createdAt: string
}
export interface DataProtectionAllowRecord {
  id: string
  value: string
  createdAt: string
}
export interface DataProtectionPreview {
  maskedText: string
  secret: number
  personal: number
  term: number
  wouldBlock: boolean
}

/** 模型用量页（管理端）：与服务端 domain/model-usage.ts 同构。 */
export type ModelUsageRange = 'today' | '7d' | '30d'
export type RunSource = 'conversation' | 'automation' | 'routine' | 'validation' | 'api' | 'event' | 'delegation' | 'system'
export type ModelUsageDimension = 'model' | 'agent' | 'employee' | 'department' | 'source'
export type ModelUsageMeasurement = 'gateway' | 'session-log' | 'estimated'

export interface ModelUsageFilter {
  range: ModelUsageRange
  model?: string
  source?: string
  agent?: string
  employee?: string
  department?: string
}

export interface ModelUsageTotals {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheInputTokens: number
  requests: number
  failedRequests: number
  requestsKnown: boolean
  executions: number
  failedExecutions: number
  estimatedTokens: number
}

export interface ModelUsageOverview {
  range: ModelUsageRange
  from: string
  to: string
  granularity: 'hour' | 'day'
  totals: ModelUsageTotals & { employees: number }
  trend: Array<{ bucket: string; label: string; models: Array<{ model: string; tokens: number; estimatedTokens: number }> }>
  facets: { models: string[]; sources: RunSource[] }
}

export interface ModelUsageBreakdownRow extends ModelUsageTotals {
  key: string
  label: string
  sub: string
}

export interface ModelUsageExecution {
  attemptId: string
  runId: string
  time: string
  source: RunSource
  agentId: string | null
  agentName: string
  employeeId: string
  employeeName: string
  department: string
  providerKey: string
  providerName: string
  model: string
  routeName: string
  status: 'success' | 'failed' | 'blocked' | 'cancelled'
  errorCode: string | null
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  requests: number | null
  failedRequests: number | null
  measurement: ModelUsageMeasurement
  search: { model: string; inputTokens: number; outputTokens: number; requests: number | null } | null
  durationMs: number
  traceId: string
}

export type ProviderStatus = 'active' | 'disabled'
export type CredentialBackend = 'dsh-managed' | 'keychain' | 'secret-manager' | 'postgres-encrypted'
export type CredentialStatus = 'configured' | 'missing' | 'revoked'
/** 路由用途只保留默认路由（模型路由方案 R2）。 */
export type ModelRoutePurpose = 'default'
/** Provider 协议类型；首批只开放 openai-completions。 */
export type ProviderType = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
/** Provider 信任级别：内部部署 / 外部厂商。 */
export type ProviderTrustLevel = 'internal' | 'external'

export interface CredentialReference {
  id: string
  backend: CredentialBackend
  externalRef: string
  status: CredentialStatus
  /** 平台加密保存的密钥后 4 位，只用于识别。 */
  hint: string | null
  lastVerifiedAt: string | null
  updatedAt: string
}

export interface ProviderModel {
  id: string
  providerId: string
  modelKey: string
  displayName: string
  capabilities: string[]
  status: 'active' | 'disabled'
}

export interface ModelProvider {
  id: string
  key: string
  name: string
  providerType: ProviderType
  trustLevel: ProviderTrustLevel
  baseUrl: string
  status: ProviderStatus
  credential: CredentialReference | null
  models: ProviderModel[]
  updatedAt: string
}

export interface ModelRoute {
  id: string
  key: string
  name: string
  purpose: ModelRoutePurpose
  providerModelId: string
  providerId: string
  providerName: string
  modelKey: string
  modelName: string
  priority: number
  enabled: boolean
  updatedAt: string
}

export interface PlatformStatus {
  architecture: 'node-modular-monolith'
  persistence: 'prototype-memory' | 'postgres-foundation' | 'postgres'
  sso: 'mock' | 'local-password'
  dshRuntime: 'not-connected' | 'poc-validated' | 'connected'
  database: 'not-configured' | 'configured' | Record<string, unknown>
  artifactStorage: 'not-configured' | 'local-mvp'
}

/* ---------- Agent 验证与发布（S3，与 server agent-validation 契约对齐） ---------- */

export type ValidationCaseSource = 'example' | 'routine' | 'custom'
export type ValidationCaseStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled'

/** 固定三项机器检查；不全部通过时不能判为通过。 */
export interface ValidationChecks {
  runRecorded: boolean
  executionSucceeded: boolean
  outputNonEmpty: boolean
}

export interface ValidationCase {
  id: string
  position: number
  source: ValidationCaseSource
  sourceRef: string | null
  prompt: string
  status: ValidationCaseStatus
  runId: string | null
  attemptId: string | null
  runCount: number
  checks: ValidationChecks | null
  output: string
  error: string | null
  verdict: 'passed' | 'failed' | null
  verdictNote: string | null
  verdictBy: string | null
  verdictAt: string | null
  startedAt: string | null
  finishedAt: string | null
}

export interface AgentValidation {
  id: string
  agentId: string
  agentVersionId: string
  version: string
  status: 'running' | 'completed' | 'superseded' | 'published'
  createdBy: string
  createdAt: string
  completedAt: string | null
  cases: ValidationCase[]
  publishable: boolean
}

export interface AgentReleaseCheck {
  id: 'audience' | 'roles' | 'principal' | 'dependencies' | 'authorization' | 'mcp' | 'cases' | 'bindings'
  label: string
  passed: boolean
  detail: string
  /** 不阻断验证的提示。 */
  warning?: string
}

export interface AgentReleaseOverview {
  agentId: string
  activeVersion: { id: string; version: string } | null
  draft: { id: string; version: string; status: 'draft' | 'candidate' } | null
  candidate: { id: string; version: string } | null
  draftChanged: boolean
  testCases: Array<{ id: string; prompt: string }>
  plannedCases: Array<{ source: ValidationCaseSource; sourceRef: string | null; prompt: string }>
  checks: AgentReleaseCheck[]
  usesMcp: boolean
  validation: AgentValidation | null
}

export type AgentRunSource = 'conversation' | 'validation' | 'routine' | 'automation' | 'api' | 'event' | 'system'

/** 以 Agent 执行身份运行的最近 Run（详情页运行记录）。 */
export interface AgentRunSummary {
  runId: string
  status: string
  source: AgentRunSource
  version: string | null
  requestedBy: string
  sessionTitle: string | null
  errorCode: string | null
  createdAt: string
  startedAt: string | null
  endedAt: string | null
}

export interface AgentVersionHistoryItem {
  id: string
  version: string
  status: AgentVersionStatus
  summary: string
  createdAt: string
  createdBy: string
  publishedAt: string | null
  publishedBy: string | null
  active: boolean
}

/** 钉钉集成 › 应用配置（2026-11-06 起在页面填写；AppSecret 加密保存，不回显）。 */
export interface DingTalkSettings {
  configured: boolean
  source: 'deployment-config' | 'admin' | null
  corpId: string | null
  agentId: string | null
  appKey: string | null
  secretHint: string | null
  secretReadable: boolean
  secretProblem: 'deployment_secret_missing' | 'master_key' | null
  sessionTtlSeconds: number
  bindingTicketTtlSeconds: number
  adminDailyBindLimit: number
  timeoutMs: number
  canStoreSecret: boolean
  updatedAt: string | null
  updatedByName: string | null
}

/** 钉钉应用凭据；会话有效期等四项改在“平台配置”中修改（运行参数配置方案 RP14），保存时不再提交。 */
export interface DingTalkSettingsInput {
  corpId: string
  agentId: string
  appKey: string
  appSecret?: string
}

/** 错误记录（错误记录方案 6.5，OBS-S1），与 Admin OpenAPI 的 error-records 接口对应。 */
export type ErrorSource = 'workbench' | 'admin' | 'server' | 'process'
export type ErrorKind = 'render' | 'script' | 'promise' | 'api' | 'notice' | 'load' | 'stream' | 'http' | 'uncaught' | 'overflow'
export type ErrorRange = '7d' | '30d' | '90d'

export interface ErrorGroupFilter {
  range: ErrorRange
  source?: ErrorSource
  includeNotice: boolean
  release?: string
  sort: 'recent' | 'count'
}

export interface ErrorGroupSummary {
  id: string
  source: ErrorSource
  kind: ErrorKind
  message: string
  route: string | null
  count: number
  people: number
  anonymous: boolean
  firstSeenAt: string
  lastSeenAt: string
  lastRelease: string | null
}

export interface ErrorSample {
  occurredAt: string
  userId: string | null
  userName: string | null
  route: string | null
  client: string | null
  release: string | null
  traceId: string | null
  runId: string | null
  repeatCount: number
}

export interface ErrorGroupDetail extends ErrorGroupSummary {
  totalCount: number
  stack: string | null
  stackResolved: boolean
  samples: ErrorSample[]
}

export interface RunProblemSummary {
  failed: number
  timedOut: number
  cancelled: number
  emptyAnswer: number
  totalRuns: number
  reasons: Array<{ code: string; label: string; runs: number; people: number; lastAt: string }>
  tools: Array<{ tool: string; failed: number; denied: number; topReason: string }>
}

export interface ErrorLookupResult {
  query: string
  kind: 'trace' | 'run' | 'unknown'
  serverFailures: Array<ErrorSample & { groupId: string; message: string }>
  clientReports: Array<ErrorSample & { groupId: string; message: string; source: ErrorSource }>
  runs: Array<{ runId: string; status: string; errorCode: string | null; agentName: string | null; requestedBy: string | null; createdAt: string }>
}

/** 运营概览与员工使用（OBS-S2、UO-S1/S2），与服务端 domain/usage-analytics.ts 同构。 */
export type UsageRange = '7d' | '30d' | '90d'
export type UsageEntry = 'personal' | 'project' | 'automation' | 'routine'
export type ClientTerminal = 'desktop-browser' | 'dingtalk-desktop' | 'dingtalk-mobile' | 'mobile-browser' | 'android-app'

export interface UsageOverview {
  range: UsageRange
  from: string
  to: string
  totals: {
    employees: number
    activeEmployees: number
    averageDailyActive: number
    newConversations: number
    runs: number
    succeededRuns: number
    finishedRuns: number
    tokens: number
    dingtalkEmployees: number
    /** 不来自终端的员工侧运行（定时任务、主动任务等）。 */
    scheduledRuns: number
  }
  daily: Array<{ day: string; activeEmployees: number; runs: number }>
  agents: Array<{ name: string; runs: number; people: number }>
  pages: Array<{ page: string; people: number; views: number }>
  entries: Array<{ entry: UsageEntry; runs: number }>
  terminals: Array<{ terminal: ClientTerminal; people: number; runs: number }>
  departments: Array<{ name: string; employees: number; activeEmployees: number }>
  departmentOptions: string[]
}

export interface UsagePerson {
  userId: string
  name: string
  department: string
  lastActiveAt: string | null
  activeDays: number
  conversations: number
  runs: number
  succeededRuns: number
  finishedRuns: number
  tokens: number
  topAgent: string | null
  topPage: string | null
}

export interface UsageIdlePerson {
  userId: string
  name: string
  department: string
  createdAt: string
  lastActiveAt: string | null
}

export interface UsagePersonDetail extends UsagePerson {
  daily: Array<{ day: string; runs: number; failedRuns: number }>
  terminals: Array<{ terminal: ClientTerminal; runs: number }>
  pages: Array<{ page: string; views: number }>
  entries: Array<{ entry: UsageEntry; runs: number }>
}

/** 平台配置（运行参数配置方案 6.6）：登记表中的参数，键、范围与保存权限以服务端为准。 */
export type PlatformSettingGroup = 'disk' | 'run' | 'retention' | 'runtime' | 'login' | 'external'

export interface PlatformSetting {
  key: string
  storage: 'platform' | 'runtime' | 'dingtalk'
  /** `platform-admin`：只有平台管理员能保存（安全类）；`config`：平台配置修改权限。 */
  savePermission: 'platform-admin' | 'config'
  /** 乐观锁分组：同一组的多项一起提交同一个版本号。 */
  versionKey: string
  available: boolean
  unavailableReason?: string
  /** 当前管理员能否修改（服务端按权限计算，只用于展示）。 */
  canEdit: boolean
  group: PlatformSettingGroup
  label: string
  description: string
  unit: string
  value: number
  defaultValue: number
  min: number
  max: number
  timing: string
  lowerRisk?: string
  belowDefaultRisk?: string
  raiseRisk?: string
  source: 'page' | 'default' | 'env'
  /** 存储值不是整页面单位时为 false，`actual` 为真实值；页面不预填，填入任何值都按修改处理。 */
  exact: boolean
  actual?: string
  revision: number
  updatedAt?: string
  updatedBy?: string
}

export type RuntimeParameterSource = 'page' | 'default' | 'env' | 'builtin' | 'deploy'

export interface RuntimeParameterEntry {
  id: string
  group: 'config' | 'other' | 'fixed'
  name: string
  value: string
  source: RuntimeParameterSource
  timing: string
  where: string
  link?: string
  owner: { kind: 'platform-admin' } | { kind: 'module'; module: 'agent' | 'config' | 'dingtalk' | 'knowledge' } | null
  canEdit: boolean
}

export interface TimeoutChain {
  id: string
  name: string
  actual: string
  limiter: string
  layers: string[]
  warning?: string
}

/** Runtime 的单次执行超时（Agent 能力页提示实际生效超时，RP-S3）。 */
export interface RuntimeLimit {
  id: string
  name: string
  timeoutSeconds: number
}

export interface PlatformConfig {
  groups: Array<{ id: PlatformSettingGroup; title: string; description: string }>
  settings: PlatformSetting[]
  canSave: boolean
  /** 数据卷当前剩余空间；读取失败时为 null。 */
  disk: { freeBytes: number; totalBytes: number } | null
  overview: { entries: RuntimeParameterEntry[]; timeoutChains: TimeoutChain[] }
}
