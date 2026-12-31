import type { PlatformRules } from '../../domain/agent-global-rules.ts'
import type { HistoryMessage, QuotedMessage } from '../../domain/conversation-context.ts'
import type { SkillTestScenario } from '../../domain/skill-test-scenario.ts'

export type RuntimeRunStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'cancel_requested'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type RuntimeEventType =
  | 'run.queued'
  | 'run.started'
  | 'assistant.delta'
  | 'assistant.completed'
  | 'tool.started'
  | 'tool.completed'
  | 'approval.required'
  | 'approval.resolved'
  /** D2 截断方案 A：知识库展开超过单次上限时由平台补记，必须先确认落库再生成回答页脚。 */
  | 'knowledge.scope.truncated'
  | 'run.waiting'
  | 'run.cancel_requested'
  | 'run.cancelled'
  | 'run.failed'
  | 'run.completed'

/**
 * Admin-side manifest purposes. Admin runs have no workspace/agent binding and
 * skip employee artifact delivery; workbench-facing runs keep `purpose`
 * undefined or use 'automation'. AG-03: 'automation' marks a scheduled
 * background run — it is still an employee run (workspace-bound, artifact
 * delivery applies), so it must NOT be classified as admin-side.
 */
export type AdminRunPurpose =
  | 'admin-assistant'
  | 'admin-skill-install'
  | 'admin-skill-test'
  | 'admin-agent-manage'
  | 'admin-platform-operations'
  | 'agent-release-trial'

export function isAdminRunPurpose(purpose: RuntimeManifest['purpose']): purpose is AdminRunPurpose {
  return purpose !== undefined && (purpose.startsWith('admin-') || purpose === 'agent-release-trial')
}

/** 模型路由方案 4.2：Manifest 中的路由快照，按使用方区分字段；不含密钥值。 */
export interface RuntimeModelRoute {
  route_id: string
  route_key: string
  provider_key: string
  provider_type: 'openai-completions'
  model_key: string
  /** 厂商地址，只供网关转发；不写入 DSH patch。 */
  base_url: string
  /** 平台加密凭据引用，只供网关解析；不含密钥值。 */
  credential_ref_id: string
  trust_level: 'internal' | 'external'
  /** 模型标注了“图片理解”能力时为 true；不支持或升级前创建的快照没有这个字段。 */
  image_input?: true
}

export interface RuntimeManifest {
  manifest_version: '1.0'
  /** Admin-authored, immutable expectations for one trial scenario. */
  test_scenario?: SkillTestScenario
  purpose?: AdminRunPurpose | 'automation' | 'agent-routine' | 'session-summary' | 'prompt-enhancement' | 'group-auto-reply'
  /** EX-02: the Session and last message a `session-summary` run summarizes. */
  summary_target?: { session_id: string; covered_through_message_id: string }
  /** 提示词增强系统运行的目标业务记录与可选对象。 */
  prompt_enhancement_target?: {
    enhancement_id: string
    reasoning_effort?: 'low' | 'medium'
    agent_version_id?: string
    skill_version_id?: string
  }
  installation_source?: string
  /** 管理端安装助手选择的根包分类；只能由平台写入，不交给模型生成。 */
  installation_category?: string
  run_id: string
  attempt_id: string
  task_id: string
  session_id: string | null
  workspace_id: string
  agent_version_id: string | null
  /** 员工在 Skill 广场为本 Session 指定的精确根 Skill；系统/管理运行不得伪造。 */
  selected_skill?: string
  agent_configuration: {
    system_prompt: string
    skill_instructions: Array<{
      id: string
      name?: string
      description?: string
      version: string
      instructions?: string
      artifact_ref?: string
      instructions_sha256?: string
      dependencies?: string[]
      disable_model_invocation?: boolean
      files?: Array<{ path: string; content?: string; sha256: string; size: number }>
    }>
  }
  /** 全局规则（全局规则方案 4.3）：创建 Attempt 时已启用的企业规则；恢复执行沿用，重试取最新。 */
  platform_rules?: PlatformRules
  /** 平台内置 Skill 中本次未装配的：被本次 Skill 覆盖或被 Runtime 紧急停用（功能规则 5.5）。 */
  builtin_skill_exclusions?: Array<{
    skill: string
    reason: 'covered' | 'disabled'
    covered_by?: string
  }>
  /** Agent 固定引用、但执行镜像缺少其 Python 依赖而本次未装配的 Skill；运行说明告知模型（2026-11-04 依赖登记）。 */
  unavailable_skills?: Array<{
    skill: string
    name: string
    reason: 'python_dependency_missing'
    missing: string[]
  }>
  /**
   * 平台工具本次未装配的原因（数据防护方案 D12 补充）：本次路由既不是 DeepSeek 官方、模型也不是 DeepSeek 模型时联网搜索不可用。
   * 运行说明告知模型，避免假装已经搜索。
   */
  /**
   * Agent 开启了但本次没有装配的工具：本次模型不支持联网搜索（D12 补充），或 DSH 有代理配置时
   * 不装配读取网页（读取网页方案 6.3：走代理时 DSH 不做公网地址校验）；本次模型没有标注“图片理解”时不装配读取图片。
   */
  unavailable_tools?: Array<
    | { tool: 'web_search'; reason: 'model_route_unsupported' }
    | { tool: 'web_fetch'; reason: 'proxy_configured' }
    | { tool: 'read_image'; reason: 'model_route_unsupported' }
  >
  user_context: {
    user_id: string
    tenant_id: string
    role_ids: string[]
  }
  /** Distinct origin, executor and human disclosure subject, pinned per Attempt. */
  principal_context?: {
    initiated_by: string
    executed_as: string
    disclosure_user_id: string
    executor_authorization_version: number
  }
  permission_policy: {
    approval_mode: 'always' | 'risk_based' | 'never'
    network_policy: 'deny' | 'allowlist'
    write_policy: 'deny' | 'workspace_only' | 'approved_targets'
  }
  skills: CapabilityReference[]
  tools: CapabilityReference[]
  /** PF-03 Attempt snapshot. Grants remain live and are rechecked before and during execution. */
  mcp_connections?: McpConnectionSnapshot[]
  data_scopes: string[]
  knowledge_context: RuntimeKnowledgeDocument[]
  /**
   * 企业知识检索结果（功能规则第 11 节）。缺省即 not_applicable：本次执行不支持检索。
   */
  knowledge_status?: Exclude<RuntimeKnowledgeStatus, 'not_applicable'>
  /** Retrieval metadata only; never includes the question or chunk contents. */
  knowledge_hits?: number
  knowledge_top_score?: number | null
  knowledge_degraded_reason?: string
  /** 所选但已删除或对员工不可见、本次跳过的知识库名称；只用于回答页脚，不进入提示词。 */
  knowledge_skipped_bases?: string[]
  /**
   * 跳过原因（功能规则第 11 节）：agent_not_permitted 表示会话添加了知识库，但当前 Agent 不具备查看级别；
   * 只用于回答页脚，不进入提示词。只与 knowledge_status = skipped 同时出现。
   */
  knowledge_skipped_reason?: 'agent_not_permitted'
  /** 所选但因更换连接地址标为“原连接已更换”而跳过的知识库名称（功能规则第 11 节）；只用于回答页脚，不进入提示词。 */
  knowledge_moved_bases?: string[]
  /**
   * D2 截断方案 A：执行前检索的知识库（含父库/可见子库）超过单次 20 个上限，本次只检索前 20 个。
   * 与 `knowledge_status`/`knowledge_skipped_bases` 同级，是 Manifest 的顶层标记（`knowledge_context`
   * 只是知识片段数组，不承载该标记）；只用于回答页脚，不进入提示词。
   */
  knowledge_truncated?: boolean
  /** 群聊（GC-S4）：群里有知识库因部分成员无权访问而没有检索，写入“本轮上下文”；不带名称，回复全群可见。 */
  knowledge_group_paused?: true
  /** PF-05 reviewed, ACL-filtered memory versions fixed for this Attempt. */
  memory_context?: RuntimeControlledMemory[]
  /**
   * 群组中由员工发起的执行（群聊与任务对话）：群名、发问人与成员，只有名称，写入“本轮上下文”。
   * 个人对话与定时执行没有这一项。
   */
  group_context?: {
    name: string
    asker: string
    /** 在职的员工成员，含发问人。 */
    members: string[]
    /** 可用的 Agent 成员。 */
    agents: string[]
    /** 本次执行的 Agent 的名称：历史里其他 Agent 的回复也是 assistant，靠它分辨哪些是自己说的。 */
    self: string
    /** GC-S3：当前消息是对 Agent 提问的回答，且由这位成员替发问人作答时的名称。 */
    answered_by?: string
  }
  /**
   * 项目空间的群聊与任务对话固定当时的项目简报版本。参考资料，不是操作授权。
   */
  project_context?: {
    brief?: {
      version_id: string
      version_no: number
      content: string
      content_sha256: string
      due_date: string | null
    }
  }
  /** 本次执行在项目任务的任务对话中：最终回复首句会写入当前进展（功能规则 3.9）。 */
  project_task_thread?: true
  model_route_id?: string | null
  /**
   * 模型路由方案 4.2：本 Attempt 固定的模型路由快照（不含密钥）。Adapter 据此生成 pi-ai 路由，
   * 模型网关据此校验请求模型、解析平台加密凭据并转发。升级后新建的 Attempt 必须携带。
   */
  model_route?: RuntimeModelRoute
  /** Agent 的声明随 Attempt 固定；省略仅表示没有额外能力要求。 */
  model_requirements?: Array<'long-context' | 'structured-output'>
  input: {
    message: string
    /** 群组会话的消息带发言人名称与发送时间（ISO，UTC），个人对话没有这两项。 */
    conversation_history?: HistoryMessage[]
    /** EX-02: DSH-generated summary of the conversation between the first message and the recent history. */
    conversation_summary?: { content: string; covered_message_count: number; sha256: string }
    /** GC-S2：群聊中当前消息回复的原消息，执行时读取；原文已删除或未发送给模型时只标明不可用。 */
    quoted_message?: QuotedMessage
    /** GC-S3：回答 Agent 的提问时，提问那次执行用过、现在已不可用的附件名称。 */
    unavailable_files?: string[]
    file_mounts: FileMount[]
    /**
     * 执行隔离 2b-4：装配 bash 时，输入文件的原始字节另挂在 input/original/。Manifest 只带引用与摘要，
     * 字节由 Runtime Adapter 在 Attempt 开始时按 Run 绑定读取并校验；没有 bash 的 Manifest 不得带此项。
     */
    original_mounts?: OriginalFileMount[]
  }
  /** PF-04 immutable proof used to reconstruct work in a new Attempt. */
  resume?: {
    strategy: 'new-attempt-context-v1'
    checkpoint_id: string
    checkpoint_digest: string
    source_attempt_id: string
    approval_id: string
    action_name: string
    parameter_digest: string
    resource_ref: string
    data_version: string
    approved_by: string
    approved_at: string
    checkpoint_context_sha256: string
    checkpoint_context: RuntimeResumeCheckpointContext
  }
  /** PF-02 immutable cumulative budget scope and this Attempt's reservation. */
  budget: {
    scope_task_id: string
    cumulative_limits: {
      max_duration_ms: number | null
      max_tool_calls: number | null
      max_output_bytes: number | null
    }
    reservation: {
      duration_ms: number
      tool_calls: number
      output_bytes: number
    }
    enforcement: {
      duration: 'hard'
      tool_calls: 'hard'
      output_bytes: 'hard'
      tokens: 'unsupported'
      cost: 'unsupported'
    }
  }
  limits: {
    timeout_seconds: number
    max_output_bytes: number
    max_tool_calls: number
  }
  created_at: string
  /**
   * IANA timezone the run's "now" is expressed in (a routine's schedule zone, otherwise the
   * platform default). The adapter renders `created_at` in this zone for the model.
   */
  timezone?: string
  trace_id?: string
}

export interface RuntimeResumeCheckpointContext {
  pending_action: {
    arguments: Record<string, unknown>
  }
  completed_tool_results: Array<{
    call_id: string
    tool_name: string
    parameter_digest: string
    result: unknown
  }>
  workspace_files: Array<{
    path: string
    content: string
    sha256: string
  }>
  assistant_output: string
}

export interface RuntimeControlledMemory {
  memoryVersionId: string
  title: string
  version: number
  kind: 'preference' | 'experience'
  visibility: 'private' | 'workspace' | 'organization'
  contentDigest: string
  excerpt: string
}

export interface McpConnectionSnapshot {
  connector_id: string
  server_name: string
  transport: 'streamable-http'
  endpoint: string
  /**
   * `user_token`、`user_oauth`：员工个人授权（MCP 员工个人授权方案 5.4）。快照不含凭据，Worker 启动时按 Manifest 的员工解析；
   * 没有能力清单，`capability_digest` 固定为全 0。
   */
  auth_type: McpAuthType
  capability_digest: string
}

export type McpAuthType = 'none' | 'bearer' | 'user_token' | 'user_oauth'

/** 员工个人授权的 Connector（MCP 员工个人授权方案 5.1）。 */
export function isPersonalMcpAuthType(authType: string): authType is 'user_token' | 'user_oauth' {
  return authType === 'user_token' || authType === 'user_oauth'
}

/** Runtime Manifest 与租户当前可用 MCP Connector 共用的硬上限。 */
export const MAX_MCP_CONNECTIONS_PER_ATTEMPT = 20

export interface McpRuntimeConnection {
  snapshot: McpConnectionSnapshot
  headers: Record<string, string>
  /** Current reviewed capability set. Absent only during management-plane discovery. */
  capabilities?: McpInspectionResult['capabilities']
}

export interface McpInspectionResult {
  latencyMs: number
  capabilities: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
}

export type RuntimeKnowledgeStatus = 'not_applicable' | 'not_selected' | 'skipped' | 'ok' | 'unavailable'

export interface RuntimeKnowledgeDocument {
  documentId: string
  title: string
  version: string
  effectiveDate: string
  /** 来源标签，如 `knowledge:<知识库名称>`（RO-S7 前名为 dataScope）。 */
  source: string
  contentChecksum: string
  excerpt: string
}

export interface CapabilityReference {
  id: string
  version: string
}

export interface FileMount {
  file_id: string
  mount_path: string
  access: 'read_only'
  source_name: string
  media_type: string
  content_sha256: string
  content: string
  /** EX-02: the mount is this artifact version; writing a file with the same name to output/ records its next version. */
  artifact_revision?: { artifact_id: string; version: number }
}

export interface OriginalFileMount {
  file_id: string
  mount_path: string
  access: 'read_only'
  source_name: string
  media_type: string
  sha256: string
  size_bytes: number
  /** The original is this artifact version; writing the full file to output/<source_name> records its next version. */
  artifact_revision?: { artifact_id: string; version: number }
}

export interface CompiledRuntimeManifest {
  manifest: RuntimeManifest
  canonicalJson: string
  sha256: string
}

export interface RuntimeEvent {
  event_id: string
  run_id: string
  attempt_id: string
  sequence: number
  event_type: RuntimeEventType
  occurred_at: string
  display_message: string | null
  safe_metadata: Record<string, unknown>
  trace_id: string
  parent_event_id: string | null
}

export interface RuntimeExecutionSnapshot {
  runId: string
  attemptId: string
  status: RuntimeRunStatus
  acceptedAt: string
  startedAt: string | null
  endedAt: string | null
  manifestSha256: string
  attemptDirectory: string
  errorCode: string | null
  errorMessage: string | null
}

export interface RuntimeExecutionHandle {
  runId: string
  attemptId: string
  acceptedAt: string
  done: Promise<RuntimeExecutionSnapshot>
}

export interface RuntimeHealth {
  status: 'healthy' | 'degraded' | 'offline'
  runtimeId: string
  activeExecutions: number
  acceptingRuns: boolean
  dshRepository: string
  runtimeVersion?: string
  runtimeCommit?: string
  protocolVersion?: number
  launchMode?: 'source-checkout' | 'managed-distribution'
  transport: 'acp-stdio'
  message: string
}

export interface RuntimeToolDescriptor {
  id: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  outputValidation: 'runtime' | 'platform' | 'unavailable'
  effect: 'read' | 'write'
  retryPolicy: 'safe' | 'never' | 'verify-first'
  concurrencyPolicy: 'concurrent' | 'serialized'
  completionSemantics: 'completed' | 'accepted'
  timeoutSeconds: number
  /** DSH's own scheduling for the tool when the catalog reports it (execution isolation 3.7). */
  dshScheduling?: 'parallel' | 'exclusive'
}

export type RuntimeEventListener = (event: RuntimeEvent) => void

export type RuntimeCancelCause = 'user' | 'system_revoke' | 'superseded'

export interface AgentRuntimePort {
  /** Optional capability admission gate; negative ports must fail without accepting work. */
  assertAvailable?(manifest?: RuntimeManifest): Promise<void>
  /** Must verify the actual execution model/endpoint and requirements, not just catalog labels.
   * Absence means that no additional model capability can be guaranteed. */
  assertModelRequirements?(requirements: NonNullable<RuntimeManifest['model_requirements']>, target: {
    providerKey: string; modelKey: string; baseUrl: string
  }): Promise<void>
  /** Execute a manifest that the durable scheduler has already admitted. */
  execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle>
  subscribe(runId: string, listener: RuntimeEventListener): () => void
  /**
   * Cancels an accepted execution. `cancelCause` defaults to 'user' (the
   * employee-facing workbench cancel path); the revocation sweep passes
   * 'system_revoke' (1A-T5) so downstream events and audits can tell the
   * two apart. The value flows into the ACP cancel request exactly as
   * before — only the recorded cause changes.
   */
  cancel(runId: string, requestedBy: string, cancelCause?: RuntimeCancelCause): Promise<{ accepted: boolean }>
  /**
   * 只在这次执行还没有调用过工具时停止（群聊连续提问合并），判断与停止不可分割。`not_running`：还没登记或已结束。
   * 未实现时视为已调用过工具，不停止。
   */
  cancelBeforeToolUse?(runId: string, requestedBy: string): Promise<'cancelled' | 'tool_used' | 'not_running'>
  status(runId: string): RuntimeExecutionSnapshot | undefined
  health(): Promise<RuntimeHealth>
  /** Return the model-facing tools registered by the active DSH deployment. */
  listTools?(): Promise<RuntimeToolDescriptor[]>
  /** Inspect one approved Streamable HTTP target through the locked DSH MCP client. */
  inspectMcpConnection?(connection: McpRuntimeConnection): Promise<McpInspectionResult>
  /** Mirror scheduler state for health reporting; admission remains database-owned. */
  configureScheduling?(status: 'accepting' | 'draining' | 'disabled'): Promise<void>
  close(): Promise<void>
}

/** Attempt 令牌绑定（与模型网关模块的 ModelGatewayBinding 结构一致；runtime 不依赖网关模块）。 */
export interface RuntimeModelGatewayBinding {
  tenantId: string
  runId: string
  attemptId: string
  route: {
    routeId: string
    providerKey: string
    modelKey: string
    baseUrl: string
    credentialRefId: string
    trustLevel: 'internal' | 'external'
  }
  expiresAt: number
}

/**
 * 平台模型网关端口（模型路由方案 4.4～4.7）：Adapter 为正式执行签发令牌、终态吊销，并在失败时按网关记录分类。
 */
export interface RuntimeModelGatewayPort {
  readonly baseUrl: string
  issueToken(binding: RuntimeModelGatewayBinding): string
  revokeToken(attemptId: string): void
  /** 按本 Attempt 的对话请求记录分类，一次查询同时给出对话请求数（不含联网搜索）。 */
  inspectAttemptFailure(tenantId: string, attemptId: string): Promise<{
    failure: { code: string; message: string } | undefined
    chatRequests: number
  }>
  /** 读取网页方案 6.2：本 Attempt 联网搜索回复中结构化结果条目的网址。 */
  searchResultUrls?(attemptId: string): ReadonlySet<string>
}

/** 本次运行能否让模型看图：模型支持图片输入，且装配了 read_image。 */
export function canReadImages(manifest: Pick<RuntimeManifest, 'model_route' | 'tools'>): boolean {
  return manifest.model_route?.image_input === true && manifest.tools.some(tool => tool.id === 'read_image')
}
