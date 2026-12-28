/** Prototype server domain model. Frontend applications own their API DTOs independently. */
import type { AgentCapabilityFlags } from './agent-capabilities.ts'
import type { TaskResult } from './task-result.ts'

/** 可见范围（RO-S2）：全体员工，或部门（含下级与否）与指定人员。已删除的部门、停用的人员标为 active=false。 */
export interface ResourceVisibility {
  all: boolean
  departments: Array<{ id: string; name: string; includeDescendants: boolean; active: boolean }>
  users: Array<{ id: string; name: string; active: boolean }>
}

export type UserRole = 'employee' | 'department_manager' | 'business_admin' | 'platform_admin'

/** Versioned Agent policy; Connector administration and credentials stay tenant-owned. */
export type AgentMcpScope =
  | { mode: 'none'; connectorIds: [] }
  | { mode: 'selected'; connectorIds: string[] }

export interface UserProfile {
  id: string
  name: string
  title: string
  department: string
  avatarText: string
  role: UserRole
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'awaiting_approval'

export interface RunStep {
  id: string
  title: string
  detail: string
  status: StepStatus
  tool?: string
  /** EX-01：工具调用步骤所属的调用；快照与实时事件按它合并为同一行。 */
  callId?: string
  duration?: string
  /** EX-PROGRESS-01：步骤来源的运行事件类型（如 `run.started`、`tool.completed`）。 */
  event?: string
  /** 来源事件的服务端发生时间（ISO）；工具调用结果步骤为调用结束时间。 */
  at?: string
  /** 工具调用开始时间（ISO，取同一调用的 `tool.started`）；未收到开始事件时缺省。 */
  startedAt?: string
}

/** 启动时没有加载个人授权 Connector 的原因。 */
export type McpSkipReason = 'not_authorized' | 'needs_reauth' | 'unavailable'

/** 一次运行没有加载的个人授权 Connector。 */
export interface McpSkipView {
  runId: string
  connectorId: string
  name: string
  authType: 'user_token' | 'user_oauth'
  reason: McpSkipReason
  /** 本次读取授权的时间；此后的授权下次可用。 */
  skippedAt: string
  /** 查看者在这次跳过之后是否已授权：已授权则改为“下次提问时使用”。 */
  authorized: boolean
  /** Connector 仍启用，可以授权。 */
  authorizable: boolean
  /** 定时任务的运行：写“下次执行时使用”。 */
  scheduled: boolean
}

/** 用户中心 › 已连接的应用：员工对一个个人授权 Connector 的授权情况，不含凭据。 */
export interface McpUserConnection {
  connectorId: string
  name: string
  authType: 'user_token' | 'user_oauth'
  /** 用到它的 Agent 名称；为空时只能断开。 */
  agents: string[]
  status: 'not_authorized' | 'active' | 'needs_reauth'
  /** 管理员是否启用。 */
  enabled: boolean
  authorizedAt: string | null
  lastUsedAt: string | null
  tokenInstructions: string
  /** OAuth 提供方有撤销端点，断开时平台会通知它；个人 Token 为 false。不检查令牌能否解开，解不开时不会通知。 */
  revocable: boolean
}

/** 一次员工 OAuth 授权没有完成的原因；过期没有完成的为 `expired`。 */
export type McpAuthorizationFailure =
  | 'denied' | 'wrong_account' | 'rejected' | 'insufficient_scope' | 'unreachable'
  | 'client_rejected' | 'token_too_large' | 'connector_changed'

/** 原页面轮询的授权进度（MCP 员工个人授权方案 5.3“原页面更新”）。 */
export type McpAuthorizationStatus = 'pending' | 'authorized' | 'expired' | McpAuthorizationFailure

/** 新标签页中的发起与回调结果；`invalid`：链接已用过或不存在。另一个账号打开时不给出应用名称。 */
export interface McpAuthorizationOutcome {
  status: Exclude<McpAuthorizationStatus, 'pending'> | 'invalid' | 'redirect'
  name: string | null
  /** `redirect`：提供方的授权页。 */
  url?: string
}

export interface TaskSource {
  id: string
  type: 'knowledge' | 'erp' | 'mes' | 'file'
  title: string
  description: string
  version?: string
  effectiveAt?: string
  /** 企业知识引用快照：原文件名与所属知识库名称。 */
  fileName?: string
  knowledgeBaseName?: string
  updatedAt?: string
}

export interface Artifact {
  id: string
  name: string
  type: 'xlsx' | 'docx' | 'pptx' | 'pdf' | 'png' | 'jpg' | 'markdown' | 'csv' | 'text' | 'html'
  version: number
  size: string
  createdAt: string
  runId: string
  workspaceId: string
  /** The artifact version's file; with canReference it can be attached to the next message. */
  fileId?: string
  canReference?: boolean
  /**
   * Office/PDF artifacts only (execution isolation 2b-5): whether the version's extracted text can be
   * previewed (`pending` while it has not been extracted); `textPreviewError` says why it failed.
   */
  textPreview?: 'available' | 'failed' | 'pending'
  textPreviewError?: string
  summary: string
  /**
   * 项目空间成果的来源（团队空间才返回）：所属项目任务、承接 Agent 及版本、发起人。
   * 个人空间与无法解析时为 null。
   */
  origin?: ArtifactOrigin | null
}

export interface ArtifactOrigin {
  projectTask: { id: string; title: string } | null
  agent: { name: string; version: string } | null
  initiatedBy: string | null
}

export interface ChatMessage {
  /** 输入预检拦截：消息未发送给模型（数据防护 D7）。 */
  notSentToModel?: boolean
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** 该消息所属的 Run；共享讨论消息为 null。 */
  runId?: string | null
  /** TW-10 共享讨论归因：用户消息作者；assistant 消息记录触发人与 Agent。 */
  senderId?: string
  senderName?: string
  runRequesterId?: string
  runRequesterName?: string
  agentName?: string
  /** D38：该消息 @ 并登记了提醒的同事（用户 id）；没有时缺省。 */
  mentionedUserIds?: string[]
  /** 用户消息随发送附带的输入文件名（上传附件与引用文件）；无文件时缺省。 */
  attachments?: string[]
}

/** Run 失败的结构化错误（错误目录投影；I-06 起收敛进 TaskResult.error）。 */
export interface TaskRunError {
  code: string
  message: string
  object: string
  reason: string
  suggestion: string
  retryable: boolean
}

export interface TaskRun {
  /** Current Attempt manifest; never inferred from assistant text. */
  knowledgeUnavailable?: boolean
  id: string
  attemptId: string | null
  title: string
  prompt: string
  status: RunStatus
  workspaceId: string
  workspaceName: string
  /** Run 所属空间类型/状态，供客户端按服务端事实判定团队共享与归档只读。 */
  workspaceType?: 'personal' | 'team'
  workspaceStatus?: 'active' | 'archived'
  sessionId: string
  agentVersion: string
  createdAt: string
  updatedAt: string
  duration?: string
  tokenUsage?: number
  owner: string
  /** 触发人用户 id（TW-10 共享线程里用于区分「我发起的」与他人发起的 Run）。 */
  requestedBy: string
  /** 已停止的 Run：请求停止的员工姓名（项目空间方案第 5 节，线程中标注由谁停止）。 */
  stoppedBy?: string | null
  /** 调用者在 Run 所属空间的当前角色（TW-10 读轨）；个人/独立空间为 null。 */
  currentUserRole?: 'owner' | 'member' | null
  messages: ChatMessage[]
  steps: RunStep[]
  /**
   * 个人会话详情会带回整段多轮消息：threadArtifacts 是这些消息所属各 Run
   * 的成果合集（按各自 current attempt 登记），供气泡按 runId 挂到对应回复下。
   * 本轮核验仍只用 result.artifacts（当前 Run）。团队 Run 详情与本轮一致时可省略。
   */
  threadArtifacts?: Artifact[]
  /**
   * 个人会话多轮详情中各轮的执行状态（按创建时间）：前端在停止或失败、没有回复的历史轮次下标出结果，
   * 不随新一轮消失。只有一轮或团队 Run 详情时省略。
   */
  threadRuns?: Array<{ runId: string; status: TaskRun['status']; stoppedBy: string | null }>
  /** 功能规则 2.4：个人会话中各 Run 当前 Attempt 的推荐卡片，前端按 runId 挂到该 Run 的回复下。 */
  recommendations?: AgentRecommendationView[]
  /** 功能规则 5.6：各 Run 当前 Attempt 保存的 Skill 草稿，只给提交人本人看。 */
  skillDrafts?: SkillDraftView[]
  /** 功能规则 2.5：各 Run 当前 Attempt 向员工提出的问题，只给被提问的员工本人看。 */
  userQuestions?: AgentUserQuestionView[]
  /** 功能规则 2.6：各 Run 当前 Attempt 提出的执行计划，只给发起员工本人看。 */
  plans?: AgentPlanView[]
  /** MCP 员工个人授权方案 5.2：各 Run 当前 Attempt 没有加载的个人授权 Connector，只给发起员工本人看。 */
  mcpSkips?: McpSkipView[]
  attachments: string[]
  skill?: {
    id: string
    name: string
    version: string
  }
  /**
   * I-06 版本化任务结果外层（task-result/v1）：业务核验状态、回执、待处理
   * 事项、来源、成果与错误统一收敛在此投影；执行状态仍以 status 为准，
   * succeeded 不直接等于业务目标达成。
   */
  result: TaskResult
  approval?: {
    object: string
    reason: string
    nextStep: string
    toolName: string
  }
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
  /** Runtime 配置紧急停用的内置工具。 */
  disabledTools: string[]
  /** Runtime 配置紧急停用的平台内置 Skill。 */
  disabledBuiltinSkills: string[]
  lastHeartbeat: string
  checkedAt: string
  healthMessage: string
  capabilities: string[]
}

export interface UpdateRuntimeConfigurationInput {
  runtimeId: string
  /** 已改在“平台配置”中修改（运行参数配置方案 RP11、6.6.5）：带上时拒绝。 */
  maxConcurrentWorkers?: number
  /** 同上。 */
  attemptTimeoutMinutes?: number
  /** 省略时保留当前调度状态。 */
  schedulingStatus?: RuntimeDefinition['schedulingStatus']
  /** 省略时保留当前停用清单。 */
  disabledTools?: string[]
  /** 省略时保留当前内置 Skill 停用清单。 */
  disabledBuiltinSkills?: string[]
  actor: string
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
  /** 最近一次运行的状态；还没有运行（如首条消息没发出）为 not_started。 */
  status: RunStatus | 'not_started'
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

export interface WorkspaceFile {
  id: string
  name: string
  type: string
  size: string
  uploadedBy: string
  uploadedAt: string
  /** TW-07 logical file id; present for team workspace files only. */
  logicalFileId?: string
  /** Version number the `id` object belongs to (latest effective version). */
  versionNo?: number
  /** Total recorded versions under the logical file. */
  versionCount?: number
  /** Scan/parse status of the displayed version (team summaries). */
  scanStatus?: string
  parseStatus?: string
  /** Server-resolved capabilities; 评审低1：前端不得缺省放行引用。 */
  canDownload?: boolean
  canReference?: boolean
}

export interface Workspace {
  id: string
  name: string
  description: string
  type: 'personal' | 'team'
  /** 团队归档态（3-T2）；个人空间恒为 active（AC-23）。 */
  status: 'active' | 'archived'
  /** 最近一次归档时间（ISO 8601），未归档为 null。 */
  archivedAt: string | null
  memberCount: number
  sessionCount: number
  artifactCount: number
  updatedAt: string
  owner: string
  members: string[]
  files: WorkspaceFile[]
}

export type PublishStatus = 'draft' | 'published' | 'disabled'

/** S3：验证时草稿冻结为 candidate（不可变），通过验证后发布为 published。 */
export type AgentVersionStatus = PublishStatus | 'candidate'

/** 能力开关字段见 agent-capabilities.ts 注册表。 */
/** 管理端 Agent 列表行：不带 SOUL.md、AGENTS.md 等正文；详情与编辑读取 GET /agents/:agentId。 */
export type AgentSummary = Pick<AgentDefinition,
  | 'id' | 'name' | 'description' | 'owner' | 'department' | 'visibility' | 'allowWorkspaceJoin'
  | 'status' | 'version' | 'activeVersion' | 'pendingVersionStatus' | 'updatedAt' | 'revision'>

export interface AgentDefinition {
  id: string
  name: string
  description: string
  owner: string
  department: string
  /** 员工可见范围的摘要文字（RO-S2）。 */
  visibility: string
  /** 平台治理开关：关闭后不再出现在团队空间「添加 Agent」候选，也不能被加入（convergence §1）。 */
  allowWorkspaceJoin: boolean
  status: PublishStatus
  version: string
  /** 当前版本指针指向的已发布版本；从未发布时为 null。`version` 是工作版本（有草稿时为草稿）。 */
  activeVersion?: string | null
  /** 工作版本指针上尚未发布的版本状态：可编辑草稿为 draft，验证时冻结为 candidate；没有待发布版本时为 null。 */
  pendingVersionStatus?: 'draft' | 'candidate' | null
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions?: string | null
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  mcpScope?: AgentMcpScope
  /** 全部能力开关（API 字段名 → 是否开启）；管理端能力页按注册表遍历它。 */
  capabilities: AgentCapabilityFlags
  /** ISO 8601（UTC）。 */
  updatedAt: string
  /** Agent 修改的乐观并发修订号（agents.revision）：启停、回滚、保存草稿时原样回传为 expectedRevision。 */
  revision?: string
}

/** 能力开关（见 agent-capabilities.ts）：编辑时省略则保留当前设置，新建时默认关闭。 */
export interface AgentDraftConfiguration extends Partial<AgentCapabilityFlags> {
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
  mcpScope?: AgentMcpScope
  changeSummary: string
}

export interface CreateAgentDraftInput extends AgentDraftConfiguration {
  actor: string
  /** 初始可见范围（选填，RO-S2）；之后通过 Agent 访问授权接口调整。 */
  visibility?: unknown
  executionRoleIds?: string[]
  executionDataScopes?: string[]
}

export interface UpdateAgentDraftInput extends Omit<AgentDraftConfiguration, 'id'> {
  agentId: string
  actor: string
  /** HTTP 编辑入口必填：读取草稿时的修订，过期则拒绝保存（F-05）。 */
  expectedRevision?: string
}

export interface AgentVersionRecord {
  id: string
  agentId: string
  version: string
  status: AgentVersionStatus
  /** ISO 8601（UTC）。 */
  createdAt: string
  createdBy: string
  publishedAt?: string
  publishedBy?: string
  sourceVersion?: string
  summary: string
  name: string
  description: string
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions?: string | null
  maxOutputBytes: number
  maxToolCalls: number
  timeoutSeconds: number
  skills: string[]
  capabilities: AgentCapabilityFlags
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
  coveredBuiltinScenarios: string[]
  /** Skill 可见范围（RO-S2）：只有范围内的员工能在 Skill 广场选用（Agent 固定引用不受限）。 */
  visibility: ResourceVisibility
  /** 待发布版本来自员工提交：只能在“待审核”中审核发布，详情页不提供发布。 */
  submissionDraft?: boolean
  /** 当前执行镜像缺少的、活动版本需要的 Python 依赖（包名或“模块 X”）；为空时不返回。 */
  missingPythonDependencies?: string[]
  updatedAt: string
}

/** 管理员审核时看到的严格试运行状态：未开始、进行中、已结束待查看结果、通过、未通过。 */
export type SkillSubmissionTrialStatus = 'not_started' | 'running' | 'unconfirmed' | 'passed' | 'failed'

/** 管理端“待审核”列表中的一条员工 Skill 提交（功能规则 5.6）。 */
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
  /** 通过后的修订：已发布 Skill 的 ID 与当前可见范围，审核时默认沿用。 */
  publishedSkillId?: string
  publishedVisibility?: ResourceVisibility
  trial: { status: SkillSubmissionTrialStatus; runId?: string; testedAt?: string }
  submittedAt: string
}

/** 待审核详情：文件清单、包校验结论与最近一次严格试运行。 */
export interface SkillSubmissionReviewDetail extends SkillSubmissionReviewItem {
  category: string
  files: Array<{ path: string; size: number; script: boolean }>
  compatibility: SkillDraftView['compatibility']
  trial: SkillSubmissionReviewItem['trial'] & { skillId?: string; resultSummary?: string }
}

/**
 * 会话详情中的一张 Skill 草稿卡片（功能规则 5.6）：某个 Run 当前 Attempt 保存的草稿版本，
 * 带所属提交的当前状态。只给提交人本人看。
 */
export interface SkillDraftView {
  submissionId: string
  versionId: string
  versionNumber: number
  runId: string
  name: string
  description: string
  files: Array<{ path: string; size: number; script: boolean }>
  compatibility: { status: 'compatible' | 'needs_review' | 'incompatible'; issues: Array<{ code: string; severity: 'warning' | 'error'; message: string }> }
  status: 'draft' | 'pending' | 'approved' | 'rejected'
  /** 是否为该提交的当前版本；被新版本替代的卡片只显示一行说明。 */
  latest: boolean
  reviewNote?: string
  submittedAt?: string
  reviewedAt?: string
}

/** 会话详情中的一张推荐卡片：名称与说明取同事当前启用版本，理由来自推荐时的模型输出。 */
export interface AgentRecommendationView {
  id: string
  runId: string
  agentId: string
  name: string
  description: string
  reason: string
  /** 推荐时写给该同事的问题（员工口吻）；“去聊天”优先预填它，没有时预填该轮员工的原问题。 */
  suggestedPrompt?: string
  /** 查看时该同事是否仍对查看者可用。 */
  available: boolean
}

/**
 * 群里的一条推荐（GC-S4）：同一条推荐，不同的人看到不同的按钮；没有按钮、也没有交出去的不返回。
 * `handoff` 交给群里的这个 Agent，`chat` 由提问者去单聊，预填内容只给提问者。
 */
export interface GroupRecommendationView {
  id: string
  agentId: string
  name: string
  action: 'handoff' | 'chat' | null
  suggestedPrompt?: string
  /** 已经由谁交给它。 */
  handedOffBy: { userId: string; userName: string } | null
}

/** Agent 向员工提出的一个问题（功能规则 2.5）：给出选项时员工可点选，也可另外补充说明。 */
export interface AgentUserQuestionItem {
  id: string
  question: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

/** 会话详情中的一张提问卡片：挂在该 Run 最后一条回复下，员工作答后作为下一条消息发出。 */
export interface AgentUserQuestionView {
  id: string
  runId: string
  questions: AgentUserQuestionItem[]
}

/** 对一个问题的作答（GC-S3）：选中的选项与补充说明，没有补充说明时 `note` 为空字符串。 */
export interface UserQuestionResponse {
  id: string
  selected: string[]
  note: string
}

/** 群聊中的提问卡片（GC-S3）：全体成员可见；`answer` 是已受理的那一份回答。 */
export interface GroupQuestionView extends AgentUserQuestionView {
  /** 原提问者：最初问这件事的人，不一定是那次执行的发起人。 */
  askedUserId: string
  askedUserName: string
  answer: {
    userId: string
    userName: string
    responses: UserQuestionResponse[]
    /** 原提问者直接“回复”这条提问时的正文开头；在卡片上作答时为 null。 */
    text: string | null
  } | null
}

/** 执行计划中的一步（功能规则 2.6）。 */
export interface AgentPlanStep {
  title: string
  detail?: string
}

/** 会话详情中的一张计划卡片：挂在该 Run 最后一条回复下，员工确认或提出修改意见后作为下一条消息发出。 */
export interface AgentPlanView {
  id: string
  runId: string
  summary: string
  steps: AgentPlanStep[]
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

export interface SkillConfiguration {
  id: string
  name: string
  category: string
  description: string
  instructions: string
  toolIds: string[]
  testPrompt: string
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
    /** 员工个人授权的 Connector（UA12）：已授权的员工人数，含需要重新授权的。 */
    authorizedUserCount?: number
    /** 员工个人 Token 的 Connector（UA10）：员工获取 Token 的方法。 */
    tokenInstructions?: string
    /** 员工 OAuth 的 Connector（方案 5.5）：登记的客户端，不含密钥。 */
    oauth?: {
      registration: 'dynamic' | 'manual'
      clientId: string
      /** 向员工请求的权限（UA15）；空表示服务没有列出。 */
      scopes: string[]
      redirectUri: string
      /** 平台的回调地址已改变：更新之前员工不能授权。 */
      nextRedirectUri?: string
      /**
       * 保存的 OAuth 地址（issuer、授权、令牌、注册、撤销）含非回环 HTTP 时才有（UA22）：`allowed` 内网 HTTP 开关已开启；
       * `blocked` 开关未开启，员工暂时不能授权与使用。
       */
      httpAuthorization?: 'allowed' | 'blocked'
    }
  }
}

export interface ConnectorConfiguration {
  id: string
  name: string
  system: string
  protocol: ConnectorDefinition['protocol']
  endpoint: string
  authType: string
  credentialRef: string
  scopeDescription: string
}

export interface RegisterMcpConnectorInput {
  name: string
  endpoint: string
  /** `user_token`：员工个人 Token（MCP 员工个人授权方案 5.5），登记时不连接服务、不发现工具。 */
  authType: 'none' | 'bearer' | 'user_token'
  bearerToken?: string
  /** 员工获取 Token 的方法（UA10，选填），只对 `user_token` 有意义。 */
  tokenInstructions?: string
  scopeDescription: string
  actor: string
}

/** 员工 OAuth 的检查结果（方案 5.5）；不注册客户端，也不保存。 */
export interface McpOAuthInspection {
  /** `dynamic`：登记时平台自动注册客户端；`manual`：管理员填写 Client ID 与 Client Secret（UA6）。 */
  registration: 'dynamic' | 'manual'
  scopes: string[]
  callbackUrl: string
}

export interface RegisterMcpOAuthConnectorInput {
  name: string
  endpoint: string
  scopeDescription: string
  /** 检查时看到的方式，登记时已改变的须重新检查；自动注册被拒后可改为 `manual`。 */
  registration: 'dynamic' | 'manual'
  scopes: string[]
  clientId?: string
  clientSecret?: string
  actor: string
}

export interface TestMcpConnectionInput {
  name: string
  endpoint: string
  authType: 'none' | 'bearer'
  bearerToken?: string
  actor: string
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
  /** 已取消的“发送员工身份”（UA-S0）留下的历史记录：当时该次调用携带的调用上下文；此后的调用都为 null。 */
  callContext?: 'personal' | 'shared' | null
  occurredAt: Date
  resolvedResult: 'success' | 'failed' | null
  resolvedBy: string | null
  resolvedAt: Date | null
  resolutionNote: string | null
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

export interface ListPageQuery {
  page?: number
  pageSize?: number
}

export interface SessionListQuery extends ListPageQuery {
  query?: string
  status?: string
  workspace?: string
  /** 员工 ID：只列该员工创建或发起过运行的会话（运营概览改版方案 6.5）。 */
  user?: string
  /** 运行编号：只列该运行所在的会话（错误记录定位优化 EL3）。 */
  runId?: string
  /** 会话编号：只列该会话。 */
  sessionId?: string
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
  /** 按员工筛选时的员工姓名，供页面显示筛选标签；员工不存在时为 null。 */
  filterUser?: { id: string; name: string } | null
  /** 按运行编号或会话编号定位时的结果；找不到时为 null。 */
  located?: { runId: string | null; sessionId: string } | null
}

export interface AuditEventListQuery extends ListPageQuery {
  query?: string
  status?: string
  category?: string
}

