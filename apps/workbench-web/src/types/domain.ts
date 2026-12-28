/** Workbench API DTOs. They are intentionally owned by the employee application. */
export type UserRole = 'employee' | 'department_manager' | 'business_admin' | 'platform_admin'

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

/** Office/PDF 成果版本的解析文本预览（GET /artifacts/{id}/versions/{v}/text）。 */
export type ArtifactTextPreview =
  | { status: 'available'; type: 'xlsx' | 'docx' | 'pptx' | 'pdf'; text: string; pageCount: number | null; sheetCount: number | null; rowCount: number | null }
  | { status: 'failed'; type: 'xlsx' | 'docx' | 'pptx' | 'pdf'; message: string }
  | { status: 'pending'; type: 'xlsx' | 'docx' | 'pptx' | 'pdf' }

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
  /** Office/PDF 成果的解析文本预览状态（执行隔离 2b-5）；其他类型不返回。 */
  textPreview?: 'available' | 'failed' | 'pending'
  /** textPreview 为 failed 时的原因，如“PDF 无法读取”。 */
  textPreviewError?: string
  summary: string
  /** 项目空间成果的来源：所属项目任务、承接 Agent 及版本、发起人；个人空间为 null。 */
  origin?: {
    projectTask: { id: string; title: string } | null
    agent: { name: string; version: string } | null
    initiatedBy: string | null
  } | null
}

/**
 * I-06 任务结果外层（task-result/v1）的业务核验状态，独立于 Run 执行终态：
 * pending=执行未结束；achieved=执行成功且当前 Attempt 有已登记成果或已完成
 * 工具动作等可核验证据、其余证据无缺口；unverified=执行已结束但缺少可核验
 * 证据——仅登记回答内容不构成达成判据（不等于达成）；not_achieved=失败/取消。
 */
export type TaskResultOutcome = 'pending' | 'achieved' | 'unverified' | 'not_achieved'

/** Run 执行状态原文（含 waiting/cancel_requested）；比展示用 RunStatus 更原始。 */
export type TaskResultExecution = 'queued' | 'running' | 'waiting' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled'

export type TaskResultReceiptKind = 'answer' | 'artifact' | 'tool'

/**
 * 回执核验状态：completed=已完成且有持久化登记；accepted=仅受理/获准——
 * 工具审批记录在执行前写入，不代表执行完成（也预留异步外部写操作）；
 * rejected=授权/策略拒绝；failed=执行失败；missing=Runtime 声明但登记缺失。
 */
export type TaskResultReceiptStatus = 'completed' | 'accepted' | 'rejected' | 'failed' | 'missing'

export interface TaskResultReceipt {
  kind: TaskResultReceiptKind
  status: TaskResultReceiptStatus
  /** 可核验引用：消息、成果版本、工具审计或结构化记录版本 id；无引用为 null。 */
  ref: string | null
  label: string
  detail?: string
}

export type TaskResultPendingKind =
  | 'answer_uncommitted'
  | 'artifact_registration_gap'
  /** 执行隔离 2b-2：output 中的文件不合规，未登记为成果（回答下方列出文件与原因）。 */
  | 'artifact_skipped'
  | 'no_deliverable'
  | 'no_verified_deliverable'
  | 'output_truncated'
  | 'output_interrupted'
  | 'external_effect_unknown'
  | 'external_effect_applied'

export interface TaskResultPendingItem {
  kind: TaskResultPendingKind
  message: string
}

/** 执行遥测证据：来自持久化事件 safe_metadata 与登记记录，不从正文猜测。 */
export interface TaskResultTelemetry {
  stopReason: string | null
  toolCalls: number | null
  toolResults: number | null
  toolFailures?: number | null
  artifactsClaimed: number | null
  artifactsRegistered: number
  inputTokens: number | null
  outputTokens: number | null
  elapsedMs: number | null
  outputTruncated: boolean
  interrupted: string | null
}

/**
 * I-06 版本化任务结果外层：由持久化证据确定性推导的读时投影。
 * `execution` 是 Run 执行状态原文；`outcome` 是业务核验状态——
 * 前端展示业务结论必须以 outcome 为准，不得由 status === 'succeeded' 推断达成。
 */
export interface TaskResult {
  version: 'task-result/v1'
  runId: string
  attemptId: string | null
  execution: TaskResultExecution
  outcome: TaskResultOutcome
  /** 平台按核验状态生成的结果说明，不是模型自述。 */
  summary: string
  primaryOutput: {
    kind: 'text'
    messageId: string
    truncated: boolean
    interrupted: string | null
  } | null
  receipts: TaskResultReceipt[]
  pendingItems: TaskResultPendingItem[]
  sources: TaskSource[]
  artifacts: Artifact[]
  error: TaskRunError | null
  evidence: TaskResultTelemetry
  completedAt: string | null
}

/** Run 失败的结构化错误（I-06 起收敛进 TaskResult.error）。 */
/** 推荐卡片：名称与说明取同事当前启用版本；available 是查看时该同事是否仍对本人可用。 */
export interface AgentRecommendation {
  id: string
  runId: string
  agentId: string
  name: string
  description: string
  reason: string
  /** 推荐时写给该同事的问题（员工口吻）；“去聊天”优先预填它，没有时预填该轮员工的原问题。 */
  suggestedPrompt?: string
  available: boolean
}

/** Agent 向员工提出的一个问题（功能规则 2.5）：给出选项时可点选，也可另外补充说明。 */
export interface AgentUserQuestionItem {
  id: string
  question: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

/** 提问卡片：挂在该 Run 最后一条回复下，员工作答后作为同一对话的下一条消息发出。 */
export interface AgentUserQuestion {
  id: string
  runId: string
  questions: AgentUserQuestionItem[]
}

/** 群聊提问卡片上对一个问题的作答（GC-S3）；没有补充说明时 `note` 为空字符串。 */
export interface QuestionResponse {
  id: string
  selected: string[]
  note: string
}

/** 群聊里的提问卡片（GC-S3）：全体成员可见，只受理第一份回答。 */
export interface GroupQuestion extends AgentUserQuestion {
  /** 原提问者，不一定是那次执行的发起人。 */
  askedUserId: string
  askedUserName: string
  /** `text`：原提问者直接回复这条提问时的正文开头；在卡片上作答时为 null。 */
  answer: { userId: string; userName: string; responses: QuestionResponse[]; text: string | null } | null
}

/** 计划卡片（功能规则 2.6）：挂在该 Run 最后一条回复下，员工确认或提出修改意见后作为下一条消息发出。 */
export interface AgentPlan {
  id: string
  runId: string
  summary: string
  steps: Array<{ title: string; detail?: string }>
}

/**
 * Skill 草稿卡片（功能规则 5.6）：某个 Run 当前 Attempt 保存的草稿版本，带所属提交的当前状态。
 * 只给提交人本人看；提交审核只能由员工在卡片上发起。
 */
export interface SkillDraft {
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

export interface TaskRunError {
  code: string
  message: string
  object: string
  reason: string
  suggestion: string
  retryable: boolean
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** 输入预检拦截：消息未发送给模型（数据防护 D7）。 */
  notSentToModel?: boolean
  /** 该消息所属的 Run；共享讨论消息为 null。 */
  runId?: string | null
  /** TW-10 共享讨论归因：用户消息作者；assistant 消息记录触发人与 Agent。 */
  senderId?: string
  senderName?: string
  runRequesterId?: string
  runRequesterName?: string
  agentName?: string
  /** 用户消息随发送附带的输入文件名（上传附件与引用文件）；无文件时缺省。 */
  attachments?: string[]
  /** D38：该消息 @ 并登记了提醒的同事（用户 id）；没有时缺省。 */
  mentionedUserIds?: string[]
}

/**
 * TW-10 团队共享讨论线程（GET /sessions/:id）：消息流带发送者与 @ 触发归因，
 * runs 供前端内联展示每条执行的最新状态；个人会话不返回此结构。
 */
/** 共享线程消息：归因字段恒返回（无值时为 null），runId 为 null 即讨论消息。 */
export interface SessionThreadMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** ISO 发送时间（createdAt 只是展示用的时分）；旧服务端可能缺省。 */
  sentAt?: string
  runId: string | null
  senderId: string | null
  senderName: string | null
  runRequesterId: string | null
  runRequesterName: string | null
  agentName: string | null
  /** 用户消息随发送附带的输入文件名；无文件时缺省。 */
  attachments?: string[]
  /** D38：该消息 @ 并登记了提醒的同事（用户 id）；没有时缺省。 */
  mentionedUserIds?: string[]
}

export interface SessionThread {
  sessionId: string
  title: string
  workspaceId: string
  workspaceType?: 'personal' | 'team'
  workspaceStatus?: 'active' | 'archived'
  createdBy: string
  creatorName: string
  createdAt: string
  lastActiveAt: string
  /** 调用者的当前成员角色（读轨）；个人会话恒为 null。 */
  currentUserRole: TeamMemberRole | null
  messages: SessionThreadMessage[]
  runs: Array<{
    runId: string
    status: string
    requestedBy: string
    requesterName: string
    /** 已停止的执行：请求停止的员工姓名。 */
    stoppedByName?: string | null
    createdAt: string
  }>
  /** 本页消息所属各 Run 当前 Attempt 登记的成果（带 runId）；旧服务端缺省。 */
  artifacts?: Artifact[]
  /** 还有更早的消息页时 true；用 messagesCursor 作 before 翻页。 */
  hasMoreMessages?: boolean
  messagesCursor?: string | null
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
  /** 触发人用户 id（TW-10 共享线程里区分「我发起的」与他人发起的 Run）。 */
  requestedBy: string
  /** 已停止的 Run：请求停止的员工姓名（项目空间方案第 5 节）；系统撤权取消为 null。 */
  stoppedBy?: string | null
  /** 调用者在 Run 所属空间的当前角色（TW-10 读轨）；个人/独立空间为 null。 */
  currentUserRole?: TeamMemberRole | null
  messages: ChatMessage[]
  steps: RunStep[]
  /**
   * 个人会话详情会带回整段多轮消息：threadArtifacts 是这些消息所属各 Run
   * 的成果合集，供气泡按 runId 挂到对应回复下。本轮核验仍只用 result.artifacts。
   */
  threadArtifacts?: Artifact[]
  /**
   * 个人会话多轮详情中各轮的执行状态：停止或失败、没有回复的历史轮次在其问题下标出结果，
   * 不随新一轮消失。只有一轮或团队详情时缺省。
   */
  threadRuns?: Array<{ runId: string; status: RunStatus; stoppedBy: string | null }>
  /** 推荐 AI 同事：个人会话中各 Run 当前 Attempt 的推荐卡片，按 runId 挂到该 Run 的回复下。 */
  recommendations?: AgentRecommendation[]
  skillDrafts?: SkillDraft[]
  userQuestions?: AgentUserQuestion[]
  plans?: AgentPlan[]
  mcpSkips?: McpSkip[]
  /**
   * EX-PROGRESS-01：客户端时钟减服务端事件时间（毫秒），收到实时事件时更新。进行中步骤的
   * 计时据此把服务端时间换算到本机，避免两边时钟不一致；只有快照时缺省，按 0 计。
   */
  clockOffsetMs?: number
  attachments: string[]
  skill?: Pick<WorkbenchSkill, 'id' | 'name' | 'version'>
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


export interface WorkspaceFile {
  id: string
  name: string
  type: string
  size: string
  uploadedBy: string
  uploadedAt: string
  extractionStatus?: 'succeeded' | 'failed'
  /**
   * 逻辑文件 id（TW-07 起团队共享文件按逻辑文件聚合返回）。团队动态的
   * `objectId` 是逻辑文件 id，前端据此从已加载文件列表解析名称，不把它当名称显示。
   */
  logicalFileId?: string
  /**
   * 文件列表当前展示的版本号（TW-07：最高解析成功版本，无成功版本时退化为最高
   * 版本）。个人空间文件没有逻辑文件与版本，因此保持可选；缺失时前端不渲染版本 UI。
   */
  versionNo?: number
  /** 逻辑文件下的版本总数（含失败版本，用于追溯）。 */
  versionCount?: number
  /** 展示版本的安全扫描状态（评审低1）。 */
  scanStatus?: string
  /** 展示版本的解析状态（评审低1）：与安全扫描 scanStatus 区分。 */
  parseStatus?: string
  /** 可下载（安全扫描通过）。 */
  canDownload?: boolean
  /** 可引用给 Agent（扫描通过且展示版本解析成功）。 */
  canReference?: boolean
}

/** 版本解析状态（迁移 0025 的 CHECK 闭合集合，TW-07 契约）。 */
export type WorkspaceFileVersionParseStatus = 'pending' | 'succeeded' | 'failed'

/** 一个逻辑文件下的单个不可变版本（`GET …/files/:logicalFileId/versions`）。 */
export interface WorkspaceFileVersion {
  versionNo: number
  /** 不可变对象 id：下载与「引用此版本」都必须固定到它，而不是逻辑文件 id。 */
  fileId: string
  logicalFileId: string
  name: string
  type: string
  size: string
  /** 上传新版本时填写的更新说明；未填写为 `null`。 */
  note: string | null
  uploadedBy: string
  uploadedAt: string
  scanStatus: string
  parseStatus: WorkspaceFileVersionParseStatus
  /** 文件列表当前展示的版本（服务端判定，前端不自行比较）。 */
  current: boolean
  /** 是否可下载；一律以服务端为准，前端不按扫描/解析状态自行推断。 */
  canDownload: boolean
}

export interface WorkspaceFileVersionPage {
  logicalFileId: string
  name: string
  status: string
  latestVersionNo: number
  versionCount: number
  items: WorkspaceFileVersion[]
}

/** `POST …/files/:logicalFileId/versions` 的 201 返回：新版本的最小摘要。 */
export interface UploadedWorkspaceFileVersion {
  id: string
  logicalFileId: string
  versionNo: number
  name: string
  type: string
  size: string
  uploadedBy: string
  uploadedAt: string
  extractionStatus: 'succeeded'
}

export interface Workspace {
  id: string
  name: string
  description: string
  type: 'personal' | 'team'
  memberCount: number
  sessionCount: number
  artifactCount: number
  updatedAt: string
  owner: string
  members: string[]
  files: WorkspaceFile[]
  /**
   * 团队空间归档状态（design §2.1/§2.5 归档态）。3-T2 起服务端 `/workspaces`
   * 恒返回该字段（个人空间恒为 `active`），前端据此渲染归档只读态；不再可选，
   * 缺省即视为契约破损而不是活动空间。
   */
  status: WorkspaceStatus
  /** 归档时间；活动空间为 `null`。 */
  archivedAt: string | null
}

export type WorkspaceStatus = 'active' | 'archived'

/** `GET /workspaces?status=` 的筛选口径（design §2.1 / §6：默认全部，个人空间恒显）。 */
export type WorkspaceStatusFilter = 'active' | 'archived' | 'all'

/** 归档/恢复接口返回的最小状态（`POST /workspaces/:id/archive|restore`）。 */
export interface WorkspaceLifecycleResult {
  id: string
  status: WorkspaceStatus
  archivedAt: string | null
}

/** `PATCH /workspaces/:id` 的入参；`description: null` 显式清空说明（方案 3.3）。 */
export interface WorkspaceUpdateInput {
  name?: string
  description?: string | null
}

/**
 * 团队动态 kind 的闭合集合（迁移 0026 CHECK 约束，TW-08 / 3-T7 契约）。
 * 服务端不返回任何名称字段：动态文案由 kind + safeMetadata + 演员名生成。
 */
export type WorkspaceActivityKind =
  | 'member_added'
  | 'member_removed'
  | 'member_exit'
  | 'role_changed'
  | 'owner_transferred'
  | 'agent_member_added'
  | 'agent_member_removed'
  | 'file_uploaded'
  | 'file_removed'
  | 'file_version_added'
  | 'workspace_archived'
  | 'workspace_restored'
  | 'brief_updated'
  | 'auto_reply_changed'
  | 'project_task_created'
  | 'project_task_completed'
  | 'project_task_reassigned'
  | 'project_task_run_succeeded'
  | 'project_task_run_failed'
  | 'project_task_progress_updated'

export type WorkspaceActivityObjectType = 'member' | 'agent_member' | 'file' | 'workspace' | 'brief' | 'project_task'

/** 项目空间 S1：项目简报（最新版本）。 */
export interface ProjectBrief {
  versionId: string
  versionNo: number
  content: string
  dueDate: string | null
  updatedBy: { userId: string; displayName: string }
  updatedAt: string
}

/** S4：两类任务状态相同，由人推进；单次执行的结果见 `latestRunStatus`。 */
export type ProjectTaskStatus = 'todo' | 'in_progress' | 'done'
export type ProjectTaskAction = 'edit' | 'remove' | 'start' | 'set_status' | 'complete' | 'resume' | 'update_progress'

/** S4：Agent 任务的执行规则；“工作日”是 weekly + 周一至周五。 */
export interface ProjectTaskSchedule {
  kind: 'manual' | 'daily' | 'weekly'
  timezone: string
  timeOfDay?: string
  /** 0=周日 … 6=周六 */
  weekdays?: number[]
}

export type ProjectTaskScheduleState = 'active' | 'paused' | 'stopped'

/** 新建 / 编辑时提交的执行规则（时区由服务端取平台默认时区）。 */
export interface ProjectTaskScheduleInput {
  kind: 'manual' | 'daily' | 'weekly'
  timeOfDay?: string
  weekdays?: number[]
}

export interface ProjectTaskFile {
  fileObjectId: string
  logicalFileId: string
  name: string
  versionNo: number
}

export interface ProjectTask {
  id: string
  title: string
  description: string
  createdBy: { userId: string; displayName: string }
  /** TK-S2：跟进人（默认创建人，可更改）；退出或被移除后为 null，通知改发空间创建人。 */
  follower: { userId: string; displayName: string } | null
  assignee:
    | { type: 'employee'; userId: string; displayName: string }
    | { type: 'agent'; agentMemberId: string; name: string }
  status: ProjectTaskStatus
  /** 任务对话（S3 起两类任务创建时都有）。 */
  sessionId: string | null
  latestRunId: string | null
  /** 最近一次执行的状态与时间（Agent 任务）。 */
  latestRunStatus: string | null
  latestRunAt: string | null
  /** S4：Agent 任务的执行规则；员工任务为 null。 */
  schedule: ProjectTaskSchedule | null
  scheduleState: ProjectTaskScheduleState | null
  scheduleReason: string | null
  nextRunAt: string | null
  inputFiles: ProjectTaskFile[]
  deliverableFiles: ProjectTaskFile[]
  completionNote: string | null
  completedAt: string | null
  /** 当前进展：一句话；Agent 任务执行成功后自动写入，成员可改写。 */
  progress: string | null
  progressUpdatedAt: string | null
  dueDate: string | null
  createdAt: string
  updatedAt: string
  allowedActions: ProjectTaskAction[]
}

/** 项目任务分页：`nextCursor` 非空时可用它加载下一页；`total` 是当前空间的全部未移除任务数。 */
/**
 * 任务事件，在任务对话中作为系统记录展示：状态推进、完成、改派（S3），
 * 执行规则变更、暂停 / 恢复 / 停止与定时执行的受理、跳过、错过（S4），
 * 以及经 Agent 的标题 / 说明 / 截止日期修改（S6 edited）。
 */
export interface ProjectTaskEvent {
  id: string
  kind:
    | 'status_changed' | 'completed' | 'reassigned' | 'edited'
    | 'schedule_changed' | 'schedule_paused' | 'schedule_resumed' | 'schedule_stopped'
    | 'scheduled_run' | 'execution_skipped' | 'execution_missed'
    | 'progress_updated' | 'follower_changed'
  sessionId: string | null
  /** 定时执行类事件的 actor 是规则设置人（仅归因），界面显示为“定时执行”。 */
  actor: { userId: string; displayName: string }
  metadata: {
    from?: string
    to?: string
    auto?: boolean
    note?: string | null
    deliverables?: string[]
    schedule?: ProjectTaskSchedule
    reason?: string
    runId?: string | null
    slot?: string
    /** 服务重启中断后的自动重试：被重试的那次执行的 Run。 */
    retryOf?: string
    /** progress_updated：新的当前进展；auto 为 Agent 执行后自动写入。 */
    progress?: string
    agentName?: string
    /** follower_changed：新的跟进人名称。 */
    followerName?: string
    title?: string
    description?: string
    dueDate?: string | null
    /** 经 Agent 写入时的归因（S6）。 */
    via?: { agentMemberId: string; agentName: string; runId: string }
    /** completed：TK-S3 由 Agent 在执行中判断已完成。 */
    agentJudged?: boolean
    count?: number
    failures?: number
  }
  createdAt: string
}

export interface ProjectTaskPage {
  items: ProjectTask[]
  nextCursor: string | null
  total: number
}

export interface ProjectTaskInput {
  title: string
  description?: string
  assignee: { type: 'employee' | 'agent'; id: string }
  inputFileIds?: string[]
  dueDate?: string | null
  /** S4：Agent 任务的执行规则；不传时服务端默认手动。 */
  schedule?: ProjectTaskScheduleInput
  /** S4：新建时“保存并立即执行”。 */
  startNow?: boolean
}

/**
 * 一条团队动态。`objectId` 只是安全对象引用（成员／Agent／逻辑文件／空间 id），
 * 读取时由调用方按当前读取轨重新解析；它绝不是可展示的名称。
 */
export interface WorkspaceActivityItem {
  id: string
  kind: WorkspaceActivityKind
  actorUserId: string
  actorDisplayName: string
  /** 动态指向的成员或 Agent 的名称（服务端解析，SM2）；其他种类或取不到时为 null。 */
  subjectDisplayName?: string | null
  objectType: WorkspaceActivityObjectType
  objectId: string
  /** safeMetadata：仅含 id／角色／版本号白名单，不含名称与正文。 */
  safeMetadata: Record<string, unknown>
  /** 任务类动态：服务端按当前任务解析的标题；任务已移除时为 null。 */
  taskTitle?: string | null
  occurredAt: string
}

export interface WorkspaceActivityPage {
  workspaceId: string
  items: WorkspaceActivityItem[]
  /** null 表示已到末尾。 */
  nextCursor: string | null
}

/** 动态与通知分页参数；`limit` 服务端限定 1..100。 */
export interface WorkspaceActivityQuery {
  cursor?: string
  limit?: number
}

/** 未读／静音状态（`POST …/notifications/read|mute|unmute` 的最小返回）。 */
export interface WorkspaceNotificationState {
  workspaceId: string
  muted: boolean
  mutedAt: string | null
  lastReadAt: string | null
  /** `last_read_at` 之后的动态条数；静音时为 0。 */
  unreadCount: number
}

/**
 * 未读通知分页：与服务端「未读」口径一致（`items` 是未读条目），并附带调用者
 * 本人的静音与已读位置。静音不影响动态 feed。
 */
export interface WorkspaceNotificationView extends WorkspaceActivityPage {
  muted: boolean
  mutedAt: string | null
  lastReadAt: string | null
  unreadCount: number
}

/**
 * 空间用量时间窗（TW-09 / 4-T2 契约 §2）：只接受 `7d`/`30d`，缺省 `7d`。
 * 服务端按日零填充返回该窗口内的 token 与调用次数，不返回金额或币种。
 */
export type WorkspaceUsageRange = '7d' | '30d'

/** 空间用量合计。`totalTokens = inputTokens + outputTokens`，`estimatedCount` 是其中平台估算的次数。 */
export interface WorkspaceUsageTotals {
  callCount: number
  successCount: number
  failedCount: number
  estimatedCount: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/** 按日分桶的一行；`day` 为 `MM-DD`，无消耗的日子零填充。 */
export interface WorkspaceUsageDay {
  day: string
  callCount: number
  successCount: number
  failedCount: number
  inputTokens: number
  outputTokens: number
}

/**
 * `GET /workspaces/:workspaceId/usage` 的 200 响应。契约字段严格按 §2，不新增金额、
 * 币种、provider/model 或员工身份字段（最小必要面）。
 */
export interface WorkspaceUsage {
  workspaceId: string
  range: WorkspaceUsageRange
  rangeDays: number
  totals: WorkspaceUsageTotals
  /** 长度恒为 `rangeDays`，升序，零填充。 */
  daily: WorkspaceUsageDay[]
}

/** 用量查询参数；`range` 缺省时服务端按 `7d`。 */
export interface WorkspaceUsageQuery {
  range?: WorkspaceUsageRange
}

/** 空间身份（员工）：创建人与成员；成员权限相同，归档、恢复与转交只属于创建人。 */
export type TeamMemberRole = 'owner' | 'member'

/** 成员选择所需的最小员工字段；不暴露管理端全量身份数据。 */
export interface MemberCandidate {
  id: string
  displayName: string
  department: string
}

export interface MemberCandidatePage {
  items: MemberCandidate[]
  nextCursor: string | null
}

export interface WorkspaceMember {
  userId: string
  displayName: string
  role: TeamMemberRole
  joinedAt: string
  /**
   * 成员所属部门（5-T2）；服务端与候选名册同一口径
   * `coalesce(users.department_id, '未分配部门')`。添加/角色变更响应不带该字段，
   * 因此可选，名册渲染时按有无决定是否展示。
   */
  department?: string
}

/**
 * 团队员工成员名册 + 调用者自己的角色。服务端返回调用者角色，使员工端按服务端
 * 状态渲染允许动作：创建人转交后原创建者不再是创建人，不能按内容创建者推断权限。
 */
export interface WorkspaceMemberDirectory {
  items: WorkspaceMember[]
  currentUserRole: TeamMemberRole | null
}

/**
 * 团队历史会话摘要（1B-T1，design §2.2）：一条对应一个稳定 Session，只带最新
 * Run 指针与状态，不携带对话正文。个人空间不会请求该数据（AC-23）。
 */
export interface WorkspaceSessionSummary {
  sessionId: string
  title: string
  creatorId: string
  creatorName: string
  /** ISO 时间；列表固定按该字段倒序（服务端排序，前端不重排）。 */
  lastActiveAt: string
  runCount: number
  latestRun: { id: string; status: RunStatus } | null
  /** 任务线程所属的项目任务；普通讨论为 null（旧数据可能缺省）。 */
  projectTaskId?: string | null
}

export interface WorkspaceSessionPage {
  items: WorkspaceSessionSummary[]
  /** null 表示已到末尾。 */
  nextCursor: string | null
}

/**
 * 团队历史会话查询参数；`limit` 服务端限定 1..100。
 *
 * 范围固定为调用者本人发起的会话：服务端按 `created_by` 强制过滤，没有范围参数
 * （原 `scope=mine/team` 已随 2A／2B 放弃一并移除）。
 */
export interface WorkspaceSessionQuery {
  query?: string
  cursor?: string
  limit?: number
}

/** Agent 成员候选的最小字段；不暴露模型、凭据与 Skill/Tool 配置明细。 */
export interface AgentCandidate {
  agentId: string
  name: string
  description: string
  activeVersionId: string
  activeVersion: string
  status: 'published'
  /**
   * 加入确认区展示项（design §2.6）。当前 T4 契约只返回职责与版本，这三项
   * 为可选：服务端补齐前前端显示「详情待平台补充」，不伪造内容。
   */
  skillNames?: string[]
  toolNames?: string[]
}

export interface AgentCandidatePage {
  items: AgentCandidate[]
  nextCursor: string | null
}

/** Agent 成员状态：可用、已停用；移出不出现在列表中。 */
export type AgentMemberStatus = 'available' | 'disabled'

/** 当前操作人允许的动作；Agent 成员不套用员工角色语义。 */
export type AgentMemberAction = 'start_conversation' | 'disable' | 'enable' | 'upgrade' | 'remove'

export type AgentMemberPatchAction = 'disable' | 'enable' | 'upgrade'

export interface WorkspaceAgentMember {
  id: string
  agentId: string
  name: string
  description: string
  status: AgentMemberStatus
  version: string
  addedBy: string
  createdAt: string
  allowedActions: AgentMemberAction[]
  /**
   * 状态为不可用时的具体原因（平台未授权／版本失效／Runtime 不可用，design
   * §2.6）。status 仍为 available，服务端按优先级给出；status 为 disabled 时
   * 恒为 null，前端只在非空时展示行内 tooltip 与红色状态点。
   */
  unavailableReason?: string | null
  /**
   * 项目空间 S0：Agent 在本空间可交付的数据范围（Agent 授权 ∩ 全体现任成员共同范围）。
   * 全体成员可见。
   */
  deliverableDataScopes?: string[]
}

/** 项目空间 S0：添加某位员工后会失去部分可交付数据范围的 Agent 成员。 */
/** 新建项目空间前的数据范围影响预览（按所选 Agent）。 */
export interface NewSpaceDisclosureImpact {
  agentId: string
  name: string
  lostDataScopes: string[]
}

export interface MemberDisclosureImpact {
  agentMemberId: string
  name: string
  lostDataScopes: string[]
}

/** 协作模式对话列表的一行（S5c）：与某个 AI 同事的单聊或一个群组，而不是单个 Session。 */
export interface ConversationTarget {
  type: 'agent' | 'group'
  /** 单聊为 Agent ID，群组为项目空间 ID。 */
  id: string
  name: string
  description: string
  avatarNames: string[]
  lastMessage: { role: 'user' | 'assistant'; authorName: string; text: string; sentAt: string } | null
  lastActiveAt: string
  /** 单聊：AI 同事当前是否可用；群组恒为 true。 */
  available: boolean
  /** 已读位置之后他人发送的消息数，最多 100（S5e）。 */
  unreadCount: number
  /** 群组已按空间静音：未读以弱化样式显示。 */
  muted: boolean
  /** D38：群组中有 @ 本人的未读提醒（不受静音影响）；单聊恒为 false。 */
  mentioned?: boolean
  /** GC-S2：群组中有本人未读的 Agent 执行结果通知；没有未读消息时，打开群组也据此标记已读。 */
  agentNotice?: boolean
  /** 对话删除：与这位 AI 同事有运行在途的对话，暂不能删除全部对话。 */
  hasActiveRun?: boolean
}

export interface AgentConversationSegment {
  sessionId: string
  title: string
  createdAt: string
  lastActiveAt: string
  agentVersion: string
  runCount: number
  latestRun: { id: string; status: string } | null
}

/** 与某个 AI 同事的单聊：会话分段（新到旧）与发送时续写的会话。 */
export interface AgentConversation {
  agent: { id: string; name: string; description: string; version: string; available: boolean }
  items: AgentConversationSegment[]
  nextCursor: string | null
  /** null：发送时开启新会话（首次对话或 Agent 版本已变化）。 */
  continueSessionId: string | null
}

/** 群里推荐的一位 AI 同事（GC-S4）：只含本人能点的，以及已经交出的那一位。 */
export interface GroupRecommendation {
  id: string
  agentId: string
  name: string
  /** `handoff` 交给它；`chat` 去单聊，只给提问者；已交出时为 null。 */
  action: 'handoff' | 'chat' | null
  /** 去单聊时预填的完整问题。 */
  suggestedPrompt?: string
  handedOffBy: { userId: string; userName: string } | null
}

/** 群助手自动回复的档位（GC-S5）：关闭、没人回应时、立即。 */
export type GroupAutoReplyMode = 'off' | 'idle' | 'now'

export interface GroupAutoReplySettings {
  mode: GroupAutoReplyMode
  /** “立即”档答不上时可请的同事。 */
  helper: { userId: string; name: string } | null
}

/** 自动回复的依据：知识库文档或项目简报。 */
export type AutoReplySource = { kind: 'knowledge'; knowledgeBaseId: string; documentId: string; title: string; fileName: string } | { kind: 'brief' }

export interface TimelineAutoReply {
  id: string
  sources: AutoReplySource[]
  /** 可以请来协助的同事，只有提问者能点。 */
  helper: { userId: string; name: string } | null
  /** 已经请过同事：全体可见。 */
  asked: { askerName: string; helperName: string } | null
}

/** 输入区上方的提示，只有提问者自己看得到。 */
export interface AutoReplyPrompt {
  text: string
  searching: boolean
}

export interface WorkspaceTimelinePage {
  workspaceId: string
  items: WorkspaceTimelineItem[]
  nextCursor: string | null
  autoReplyPrompt?: AutoReplyPrompt | null
}

/** 群聊里的引用（GC-S2）：回复的消息，或 Agent 所答的问题。原消息不可用时 text 为 null。 */
export interface TimelineMessageQuote {
  messageId: string
  senderName: string
  text: string | null
}

/** 群聊时间线的一项（S5d，GET /workspaces/:id/timeline）。 */
export type WorkspaceTimelineItem =
  | {
      kind: 'message'; id: string; at: string; sessionId: string; sessionTitle: string
      role: 'user' | 'assistant'; content: string; senderId: string | null; senderName: string | null
      agentName: string | null; runId: string | null; runRequesterName: string | null
      attachments?: string[] | null
      /** D38：该发言 @ 并登记了提醒的同事。 */
      mentionedUserIds?: string[]
      /** GC-S2：用户发言回复的消息。 */
      replyTo?: TimelineMessageQuote | null
      /** GC-S2：Agent 回复所答的问题。 */
      question?: TimelineMessageQuote | null
      /** GC-S2：Agent 回复对应的 Agent 成员；已移出时为 null。 */
      agentMemberId?: string | null
      /** GC-S2：Agent 回复那次执行用的附件；回复它时带上。 */
      files?: Array<{ id: string; name: string }> | null
      /** GC-S3：这次执行向原提问者提出的问题，挂在最后一条回复上。 */
      userQuestion?: GroupQuestion
      /** GC-S4：这次执行推荐的 AI 同事，挂在最后一条回复上。 */
      recommendations?: GroupRecommendation[]
      /** GC-S5：群助手的自动回复；其他消息没有。 */
      autoReply?: TimelineAutoReply | null
    }
  | {
      kind: 'run'; id: string; at: string; sessionId: string; sessionTitle: string; runId: string
      status: string; requesterName: string; agentName: string | null; stoppedByName: string | null
      /** GC-S2：这次执行所答的问题。 */
      question?: TimelineMessageQuote | null
      /** GC-S3、GC-S4：没有写回复的执行带提问卡片、推荐与对应的 Agent 成员。 */
      userQuestion?: GroupQuestion
      recommendations?: GroupRecommendation[]
      agentMemberId?: string | null
    }
  | {
      kind: 'task'; id: string; at: string
      event: 'created' | 'run_finished' | 'completed' | 'edited' | 'reassigned' | 'status_changed'
      actorName: string | null
      viaAgentName: string | null
      /** TK-S3：Agent 在执行中判断任务已完成。 */
      agentJudged?: boolean
      /** 经 Agent 新建任务的那次执行：同一执行新建的多个任务合为一张汇总卡片。 */
      viaRunId?: string | null
      task: {
        id: string; title: string; status: 'todo' | 'in_progress' | 'done'; assigneeType: 'employee' | 'agent'
        assigneeName: string; schedule: ProjectTaskSchedule | null; removed: boolean
      }
      run: { id: string; status: string; scheduled: boolean; quiet: boolean; summary: string | null } | null
      /** 完成说明（completed）。 */
      note: string | null
      /** 经 Agent 的修改内容（S6）：edited 为新值与 previous，reassigned / status_changed 为 from / to。 */
      changes?: TimelineTaskChanges | null
    }
  | {
      kind: 'system'; id: string; at: string; activityKind: string
      /** 操作人 id（SM8 按它合并连续系统消息）。 */
      actorId?: string | null
      actorName: string
      /** 动态指向的成员或 Agent 的名称（SM2）；取不到时为 null。 */
      subjectName?: string | null
      safeMetadata: Record<string, unknown>
    }

export interface TimelineTaskChanges {
  title?: string
  description?: string
  dueDate?: string | null
  previous?: { title?: string; dueDate?: string | null }
  from?: string
  to?: string
}

export type ConversationLocation =
  | { type: 'agent'; agentId: string; sessionId: string }
  | { type: 'group'; workspaceId: string; sessionId: string }

export interface WorkbenchSession {
  user: UserProfile
  identityProvider: 'prototype-sso' | 'local-password' | 'dingtalk' | 'mobile-app'
  /** 本人的登录账号（手机号或邮箱）；没有密码凭据的账号为 null，旧服务端缺省。 */
  loginAccount?: string | null
  apiAudience: 'workbench'
}

export interface WorkbenchAgent {
  id: string
  name: string
  description: string
  welcomeMessage: string
  version: string
  examplePrompts: string[]
  /** 当前启用版本开启了“可创建 Skill”（功能规则 5.6）；旧服务端缺省。 */
  canCreateSkills?: boolean
  canRecommendAgents?: boolean
}


export interface WorkbenchSkill {
  id: string
  reference: string
  name: string
  version: string
  category: string
  description: string
  owner: string
  testPrompt: string
  updatedAt: string
}

/** AG-03 自动任务调度规则：manual 仅手动触发；daily/weekly 需 timeOfDay。 */
export interface AgentRoutineResult {
  executionId: string
  routineName: string
  agentName: string
  workspaceId: string
  runId: string
  runStatus: string
  resultOutcome: string | null
  answer: string | null
  createdAt: string
}

export interface AutomationSchedule {
  kind: 'manual' | 'daily' | 'weekly'
  timezone: string
  timeOfDay?: string
  /** weekly 必填；0=周日 … 6=周六。 */
  weekdays?: number[]
}

export interface AutomationBudget {
  timeoutSeconds?: number
  maxToolCalls?: number
  maxOutputBytes?: number
}

export interface AutomationInputTemplate {
  prompt: string
  fileIds?: string[]
  budget?: AutomationBudget
}

export type AutomationStatus = 'draft' | 'enabled' | 'paused' | 'disabled'

/** 列表投影：最近一次执行摘要，状态口径与执行记录一致。 */
export interface AutomationLastExecution {
  id: string
  kind: AutomationExecutionKind
  plannedSlotUtc: string | null
  missedFromUtc: string | null
  missedToUtc: string | null
  admissionStatus: AutomationAdmissionStatus
  reasonCode: string | null
  runStatus: string | null
  resultOutcome: TaskResultOutcome | null
  createdAt: string
}

export interface Automation {
  id: string
  name: string
  agentVersionId: string
  /** 钉住版本所属的业务 Agent / 名称 / 版本号；Agent 删除后为 null。 */
  agentId: string | null
  agentName: string | null
  agentVersion: string | null
  workspaceId: string
  schedule: AutomationSchedule
  scheduleRevision: number
  nextSlotUtc: string | null
  inputTemplate: AutomationInputTemplate
  scopeCeiling: { roleIds?: string[]; dataScopes?: string[] }
  confirmedConfigRevision: string
  revision: number
  status: AutomationStatus
  /** 平台自动暂停的原因；手动暂停时为 null。 */
  pauseReason?: 'authorization_denied' | 'subject_invalid' | 'data_policy_blocked' | null
  createdAt: string
  updatedAt: string
  /** 仅列表接口返回；从未执行为 null。 */
  lastExecution?: AutomationLastExecution | null
}

export type AutomationExecutionKind = 'scheduled' | 'manual' | 'missed' | 'retry'
export type AutomationAdmissionStatus = 'accepted' | 'skipped' | 'interrupted'

export interface AutomationExecution {
  id: string
  automationId: string
  triggerId: string
  kind: AutomationExecutionKind
  plannedSlotUtc: string | null
  missedFromUtc: string | null
  missedToUtc: string | null
  taskRevision: number
  scheduleRevision: number
  sessionId: string | null
  runId: string | null
  /** 关联 Run 的当前状态投影；未受理为 null。 */
  runStatus: string | null
  /** 关联 Run 的业务结果核验状态（task-result/v1 outcome 投影）；未受理或缺失为 null。 */
  resultOutcome: TaskResultOutcome | null
  admissionStatus: AutomationAdmissionStatus
  reasonCode: string | null
  createdAt: string
  updatedAt: string
}

/** Owner-scoped history, including old and zero-Run Sessions. */
export interface UserSessionSummary {
  sessionId: string
  title: string
  creatorId: string
  creatorName: string
  lastActiveAt: string
  runCount: number
  latestRun: { id: string; status: string } | null
  workspaceId: string
  workspaceName: string
  workspaceType: 'personal' | 'team'
  workspaceStatus: 'active' | 'archived'
  canContinue: boolean
  canRemove: boolean
  /** 单聊对话的 AI 同事；群组对话为 null，旧服务端缺省。 */
  agent?: { id: string; name: string } | null
}
export interface UserSessionQuery {
  scope?: 'personal' | 'team' | 'all'
  query?: string
  cursor?: string
  limit?: number
}

export interface PersonalFile {
  id: string
  name: string
  type: string
  size: string
  createdAt: string
  source: 'material' | 'attachment' | 'artifact'
  sessionId: string | null
  sourceSessionState: 'active' | 'removed' | null
  artifactId: string | null
  version: number | null
  scanStatus: string
  parseStatus: string
  canDownload: boolean
  canReference: boolean
  removable: boolean
}
export interface PersonalFileQuery {
  source?: PersonalFile['source'] | 'all'
  query?: string
  cursor?: string
  limit?: number
}

/** D38：本人未读 @ 提醒，按项目空间与讨论汇总。 */
/** 站内通知（方案 NC-S1）：与本人相关的事件；`visible` 为 false 时名称与跳转目标均为 null。 */
export interface UserNotification {
  id: string
  kind:
    | 'mention' | 'task_assigned' | 'task_completed' | 'workspace_member_added'
    | 'task_schedule_stopped' | 'automation_failed' | 'skill_review_result'
    | 'dingtalk_bound_by_admin' | 'dingtalk_binding_revoked' | 'dingtalk_bind_reminder'
    | 'agent_replied' | 'agent_waiting' | 'agent_run_failed'
  createdAt: string
  read: boolean
  visible: boolean
  actor: { id: string; name: string } | null
  workspace: { id: string; name: string } | null
  objectName: string | null
  /** 事件代码（NC-S3）：`state`、`reason`、`outcome`、`result`。 */
  detail: Record<string, string> | null
  target: {
    type: 'message' | 'project_task' | 'workspace' | 'automation' | 'skill_submission' | 'dingtalk_binding' | 'run'
    id: string
    sessionId: string | null
  } | null
}

/** 一次执行没有加载的个人授权应用（MCP 员工个人授权 UA-S1c），列在该 Run 的回答下方。 */
export interface McpSkip {
  runId: string
  connectorId: string
  name: string
  authType: 'user_token' | 'user_oauth'
  reason: 'not_authorized' | 'needs_reauth' | 'unavailable'
  skippedAt: string
  /** 本人在这次跳过之后已授权。 */
  authorized: boolean
  /** 应用仍启用，可以授权。 */
  authorizable: boolean
  scheduled: boolean
}

/** 用户中心 › 已连接的应用（UA-S1c）；不含 Token。 */
export interface McpUserConnection {
  connectorId: string
  name: string
  authType: 'user_token' | 'user_oauth'
  /** 用到它的 AI 同事；为空时只能断开。 */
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

/** 提供方带回回调页的参数（UA-S2b）。 */
export interface McpOAuthCallbackParameters {
  state?: string
  code?: string
  error?: string
  iss?: string
}

/** 一次员工 OAuth 授权没有完成的原因（UA-S2b）。 */
export type McpAuthorizationFailure =
  | 'expired' | 'denied' | 'wrong_account' | 'rejected' | 'insufficient_scope' | 'unreachable'
  | 'client_rejected' | 'token_too_large' | 'connector_changed'

/** 新标签页中的发起与回调结果；`invalid`：链接已用过或不存在，`redirect`：前往 `url`。 */
export interface McpAuthorizationOutcome {
  status: 'authorized' | 'invalid' | 'redirect' | McpAuthorizationFailure
  name: string | null
  url?: string
}

/** 用户中心 › 钉钉（钉钉接入 DT-S1）。`enabled` 为部署是否配置了钉钉应用。 */
export interface DingTalkSelfBinding {
  enabled: boolean
  status: 'bound' | 'unbound' | 'invalid'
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

/** 个人应用目录快捷入口（功能规则 5.7）：仅本人可见，由应用开发专家发布到 Ferry 后自动收录。 */
export interface AppShortcutItem {
  id: string
  appKey: string
  name: string
  url: string
  description: string
  sourceSessionId: string | null
  sourceRunId: string | null
  createdAt: string
  updatedAt: string
}
