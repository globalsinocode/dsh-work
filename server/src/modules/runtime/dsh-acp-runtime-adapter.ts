import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  AcpJsonRpcClient,
  AcpProtocolError,
  type AcpPermissionRequest,
  type AcpProcessConfiguration,
  type AcpSessionUpdate,
} from './acp-json-rpc-client.ts'
import { createPlatformToolBridge, type PlatformToolOperationLifecycle } from './platform-tool-bridge.ts'
import {
  AUTHORIZATION_CHECK_SLOW_MS,
  AUTHORIZATION_CHECK_TIMEOUT_MS,
  authorizationCheckLogEntry,
  authorizationToolProbeTimeoutMs,
  writeAuthorizationCheckLog,
  type AuthorizationCheckLogEntry,
  type AuthorizationCheckPhase,
} from './authorization-check.ts'
import { verifyWorkspaceArtifacts } from './artifact-verifier.ts'
import { createRemoteSubprocessGateway, type ContainerCommandAudit } from './remote-subprocess-gateway.ts'
import { assertRealWorkspaceDirectory } from '../../infrastructure/storage/workspace-directory.ts'
import type { ContainerCommand, ContainerCommandResult } from './execution-backend.ts'
import type { ExecutionTool } from './execution-toolchain.ts'
import { formatBytes, WORKSPACE_LIMITS } from './workspace-usage.ts'
import { ATTEMPT_IMAGES_DIRECTORY, retireAttemptWorkspace, sweepAttemptWorkspaces } from './attempt-workspace-retention.ts'
import { collectDiagnosticMatches, type DiagnosticRuleMatch } from './dsh-diagnostic-rules.ts'
import {
  MAX_TOOL_CALL_EVENTS,
  liveToolCallSummary,
  summarizeToolCalls,
  toolCallDisplayMessage,
  toolFailureReason,
  type ToolCallObservation,
  type ToolCallSummary,
} from './tool-call-summary.ts'
import { assertPlatformToolPurpose, platformToolContracts, platformToolDefinitions, type PlatformToolName } from './platform-tool-contracts.ts'
import {
  PlatformToolError,
  toolPreconditionFailed,
  toolUnavailable,
  type PlatformToolRegistration,
} from './platform-tool-contract.ts'
import { compileRuntimeManifest } from './manifest-compiler.ts'
import { prepareAttemptProcess, prepareMcpProcess, type AttemptModelRoutePatch } from './dsh-attempt-patch.ts'
import { canonicalJson } from './canonical-json.ts'
import { isSafeResumeWorkspacePath } from './resume-workspace-path.ts'
import { ExecutionCapabilityUnavailableError } from './execution-capabilities.ts'
import { redactSensitiveText, sanitizeSafeMetadata } from '../../security/safe-observability.ts'
import type {
  AgentRuntimePort,
  RuntimeCancelCause,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeHealth,
  RuntimeManifest,
  McpInspectionResult,
  McpRuntimeConnection,
  RuntimeRunStatus,
  RuntimeResumeCheckpointContext,
  RuntimeToolDescriptor,
  RuntimeModelGatewayPort,
} from './runtime-types.ts'
import { canReadImages, isAdminRunPurpose, isPersonalMcpAuthType } from './runtime-types.ts'
import { RequestError, dependencyTimeout, dependencyUnavailable, invalidRequest, stateConflict } from '../../domain/request-errors.ts'
import { isDshBuiltinTool } from './builtin-tools.ts'
import type { PlatformSettingsReader } from '../../domain/platform-settings.ts'
import { WEB_FETCH_MAX_PER_ATTEMPT, checkWebFetch, webFetchLimitReason, type DataProtectionCategoryName } from './web-fetch-check.ts'
import { isBuiltinSkillReference } from '../../domain/builtin-skill-ref.ts'
import { skillPythonEntries, undeclaredPythonEntry } from '../../domain/skill-python-entries.ts'
import { describeActivatableSkills, resolveSkillActivationTarget } from './skill-activation-target.ts'
import { ARTIFACT_WRITING_TOOLS, renderMemoryProjection, renderSystemPrompt, renderUserPrompt, safeSegment } from './dsh-prompt-rendering.ts'

export {
  PLACEHOLDER_INSTRUCTION, renderMemoryProjection, renderSystemPrompt, renderTurnContext, renderUserPrompt,
  type TurnContextOptions,
} from './dsh-prompt-rendering.ts'

const execFileAsync = promisify(execFile)
export const DEFAULT_SETUP_TIMEOUT_MS = 120_000
/** 管理端 MCP 发现端到端 deadline 默认值；正式 Attempt 的 ACP 启动仍由 setupTimeoutMs 管。 */
export const DEFAULT_MCP_INSPECTION_TIMEOUT_MS = 30_000
export const MCP_INSPECTION_TIMEOUT_MIN_MS = 10_000
export const MCP_INSPECTION_TIMEOUT_MAX_MS = 120_000

/**
 * 管理端 MCP 发现端到端截止预算（毫秒）。默认 30 秒；非法值让服务在迁移和监听之前拒绝启动。
 * 只用于 `inspectMcpConnection`，不降低正式 Attempt 的 ACP 启动/session 预算。
 */
export function resolveMcpInspectionTimeoutMs(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_MCP_INSPECTION_TIMEOUT_MS
  if (!/^\d+$/.test(value)) {
    throw new Error(`DSH_WORK_MCP_INSPECTION_TIMEOUT_MS 必须是无外围空白的整数毫秒：${value}`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < MCP_INSPECTION_TIMEOUT_MIN_MS || parsed > MCP_INSPECTION_TIMEOUT_MAX_MS) {
    throw new Error(`DSH_WORK_MCP_INSPECTION_TIMEOUT_MS 必须在 10000–120000 之间：${value}`)
  }
  return parsed
}
/** 管理发现每个阶段超时后的固定分类前缀；同样用于预检阶段清理失败（固定 503）。 */
const MCP_INSPECTION_PREPARE_TIMEOUT_MESSAGE = 'MCP 发现准备超时'
const MCP_INSPECTION_TIMEOUT_MESSAGE = 'MCP 发现超时'
const MCP_INSPECTION_CLEANUP_TIMEOUT_MESSAGE = 'MCP 发现失败：发现预算已耗尽，Worker 与临时目录的清理已转入受控后台清理'
/** 等 MCP 服务连上的上限，计入启动时限，不占用执行时限。 */
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 30_000
/** DSH 内的策略插件按上限给出结果；它没有给出时（插件未生效），平台多等这么久后自行按超时处理。 */
const DEFAULT_MCP_STARTUP_REPORT_GRACE_MS = 5_000
/**
 * 终态 Attempt 的内存记录在收尾完成后再保留这么久（供稍晚的 status()/subscribe() 读取），之后删除。
 * 记录含 Manifest、全部事件、回答正文与 Skill 正文；不删除会随运行次数一直增长到服务重启。
 */
export const DEFAULT_TERMINAL_RECORD_RETENTION_MS = 60_000
/** Within the policy's 6 s authorization probe; cleanup normally takes 0.1–0.4 s (plan 3.7). */
const EXECUTION_CONTAINER_IDLE_WAIT_MS = 3_000
/** End-of-Attempt or checkpoint reads have no probe deadline; a killed command plus a sweep fit well within this. */
const EXECUTION_CONTAINER_SETTLE_WAIT_MS = 30_000
/** DSH 失败可能来自模型调用的通用错误码：只有这些才按网关记录改判（模型路由方案 4.7）。 */
const MODEL_RELATED_FAILURES = new Set(['MODEL_INVOCATION_FAILED', 'RUNTIME_EXECUTION_FAILED', 'NETWORK_UNAVAILABLE'])

/** Attempt 令牌在启动与执行时限之外多留的余量，覆盖收尾阶段；终态即吊销。 */
const MODEL_GATEWAY_TOKEN_GRACE_MS = 60_000

/** 升级前创建、缺少 model_route 的 Manifest 不能再按 Profile 默认模型执行（模型路由方案 4.2）。 */
class ModelRouteMissingError extends Error {
  constructor() {
    super('本次运行创建于模型路由生效之前，缺少模型路由快照，不能执行；请重新执行')
    this.name = 'ModelRouteMissingError'
  }
}

/** 共享凭据的 Connector 在 DSH 启动时没有连上：整个 Attempt 失败，不带着缺失的工具继续。 */
class McpStartupError extends Error {
  readonly code: 'CONNECTOR_UNAVAILABLE' | 'CONNECTOR_TIMEOUT'

  constructor(code: McpStartupError['code'], serverName: string) {
    super(code === 'CONNECTOR_TIMEOUT' ? `连接 MCP 服务 ${serverName} 超时` : `MCP 服务 ${serverName} 没有连上`)
    this.name = 'McpStartupError'
    this.code = code
  }
}

interface ExecutionRecord {
  manifest: RuntimeManifest
  snapshot: RuntimeExecutionSnapshot
  events: RuntimeEvent[]
  listeners: Set<RuntimeEventListener>
  done: Promise<RuntimeExecutionSnapshot>
  resolveDone: (snapshot: RuntimeExecutionSnapshot) => void
  client?: AcpJsonRpcClient
  acpSessionId?: string
  timeout?: NodeJS.Timeout
  timeoutPhase?: 'setup' | 'execution'
  authorizationTimer?: NodeJS.Timeout
  /** 本次 deadline 的配置值，用于 run.timeout 结构化日志（不是剩余时间）。 */
  timeoutLimitMs?: number
  /** 一次性取消信号：cancel/timeout/close 首次写入 cancelCause 后 resolve，授权复核的 race 等它。 */
  authorizationCancelled: Promise<void>
  resolveAuthorizationCancelled: () => void
  /** 读取网页方案 6.2：本 Attempt 已放行的 web_fetch 次数。 */
  webFetchAllowed?: number
  /** 运行参数 `web_fetch.max_per_attempt`，Attempt 受理时固定，系统提示与复核共用。 */
  webFetchLimit: number
  cancelCause?: RuntimeCancelCause | 'timeout' | 'shutdown'
  /** EL8：诊断输出命中的白名单规则（最近 5 条，只在内存中，Attempt 结束即释放；原文不保存）。 */
  diagnosticMatches: DiagnosticRuleMatch[]
  /** EL8：DSH 失败时的结构化字段（JSON-RPC 错误码、错误分类、退出码与信号）。 */
  failureDetail?: Omit<RuntimeAttemptFailure, 'manifest' | 'errorCode' | 'rules'>
  assistantText: string
  outputTruncated: boolean
  terminal: boolean
  acceptedMono: number
  promptStartMono?: number
  firstOutputMs?: number
  activatedSkills: Set<string>
  auditedMcpCallIds: Set<string>
  materializedSkills: Map<string, { instructions: string; files: Array<{ path: string; content: string; sha256: string; size: number }> }>
  bridge?: Awaited<ReturnType<typeof createPlatformToolBridge>>
  durableWait?: DurableWaitDecision
  toolCallsReported?: boolean
  /** EX-01 live steps: calls DSH reported during the Attempt, keyed by ACP toolCallId. */
  liveToolCalls: Map<string, { toolName: string; completed: boolean }>
  /** 已收到过工具权限请求；对应的事件要等复核后才发出。 */
  permissionRequested?: boolean
  /** `tool.completed` events emitted so far (live and end-of-run), bounded per Attempt. */
  toolEventsEmitted: number
  /** 已为本 Attempt 签发网关令牌；终态吊销，失败时据此按网关记录分类。 */
  modelGatewayTokenIssued?: boolean
}

export interface DurablePermissionContext {
  toolName: string
  toolCallId: string
  parameterDigest: string
  resourceRef: string
  dataVersion: string
  checkpointState: RuntimeResumeCheckpointContext
}

export interface DurableWaitDecision {
  decision: 'wait'
  approvalId: string
  checkpointId: string
  checkpointDigest: string
  expiresAt: string
}

/** Attempt 失败的结构化信息（EL8）：不含诊断原文与失败消息。 */
export interface RuntimeAttemptFailure {
  manifest: RuntimeManifest
  errorCode: string
  /** DSH 返回的 JSON-RPC 错误码。 */
  rpcCode: number | null
  /** DSH 错误分类（`AcpProtocolError.data.category`，只接受 `^[a-z_]{1,40}$`）。 */
  category: string | null
  exitCode: number | null
  exitSignal: string | null
  /** 诊断输出命中的规则，按出现先后。 */
  rules: DiagnosticRuleMatch[]
}

export interface DshAcpRuntimeAdapterConfiguration {
  runtimeId: string
  runtimeRoot: string
  dshRepository: string
  runtimeVersion?: string
  runtimeCommit?: string
  protocolVersion?: number
  launchMode?: 'source-checkout' | 'managed-distribution'
  process: Omit<AcpProcessConfiguration, 'env'> & { env?: Record<string, string> }
  acceptingRuns?: boolean
  shutdownGraceMs?: number
  /**
   * Bound for Worker spawn + ACP initialize + session/new, kept separate from
   * the manifest execution budget so Worker startup cannot consume the Agent
   * Loop deadline (and a hung spawn still fails fast).
   */
  setupTimeoutMs?: number
  /**
   * 管理端 MCP 发现端到端 deadline（从 `inspectMcpConnection` 入口起算，覆盖进程/patch 准备、
   * 目录等待、认证诊断与响应前清理）。默认 30 秒；正式 Attempt 仍由 setupTimeoutMs 管。
   */
  mcpInspectionTimeoutMs?: number
  /** 平台授权复核硬超时。生产默认 10 秒；测试可直接注入短值。 */
  authorizationCheckTimeoutMs?: number
  /** 慢日志阈值；达到后记录但继续等待。默认 5 秒。 */
  authorizationCheckSlowMs?: number
  /** DSH 工具侧探测预算；默认 authorizationCheckTimeoutMs + 5 秒。 */
  authorizationToolProbeTimeoutMs?: number
  /** 测试注入；默认写 stderr JSON。 */
  authorizationLog?: (entry: AuthorizationCheckLogEntry) => void
  mcpStartupTimeoutMs?: number
  mcpStartupReportGraceMs?: number
  /** 终态记录在收尾完成后保留的毫秒数，默认 DEFAULT_TERMINAL_RECORD_RETENTION_MS。 */
  terminalRecordRetentionMs?: number
  /** Supplied by the production composition root; isolated adapter tests may omit it. */
  authorizeExecution?: (manifest: RuntimeManifest) => Promise<void>
  /**
   * 错误记录定位优化 EL8：Attempt 失败收尾后（进程已退出、诊断输出已读完）交出结构化失败信息，由组合根写入错误记录。
   * 只是平台侧记录：不改运行状态与事件，调用方的失败只写 stderr。授权撤销与取消不交出。
   */
  onAttemptFailed?: (failure: RuntimeAttemptFailure) => void | Promise<void>
  /** 运行参数（运行参数配置方案 RP-S1）：读取网页上限、失败工作区保留天数。未配置时按默认值。 */
  platformSettings?: PlatformSettingsReader
  /**
   * Runtime 配置当前紧急停用的内置工具。随执行授权探测逐次调用读取：被停用的工具
   * 只拒绝本次调用并告知模型原因，不终止 Attempt。未配置时视为没有停用。
   */
  disabledBuiltinTools?: () => Promise<readonly string[]>
  /**
   * Runtime 配置当前紧急停用的平台内置 Skill（ID）。激活时读取：被停用的内置 Skill
   * 只拒绝本次激活并告知模型原因，不终止 Attempt。未配置时视为没有停用。
   */
  disabledBuiltinSkills?: () => Promise<readonly string[]>
  permissionDecision?: (
    request: AcpPermissionRequest,
    manifest: RuntimeManifest,
    context: DurablePermissionContext,
  ) => Promise<'allow_once' | 'reject_once' | DurableWaitDecision>
  prepareSkillInstallation?: (manifest: RuntimeManifest, signal: AbortSignal) => Promise<unknown>
  inspectAdminState?: (input: Record<string, unknown>, manifest: RuntimeManifest, signal: AbortSignal) => Promise<unknown>
  proposeAdminTask?: (input: Record<string, unknown>, manifest: RuntimeManifest, signal: AbortSignal) => Promise<unknown>
  prepareAdminAction?: (input: Record<string, unknown>, manifest: RuntimeManifest, signal: AbortSignal) => Promise<unknown>
  loadSkillArtifact?: (
    skill: RuntimeManifest['agent_configuration']['skill_instructions'][number],
  ) => Promise<{ instructions: string; files: Array<{ path: string; content: string; sha256: string; size: number }> }>
  recordSkillActivation?: (manifest: RuntimeManifest, skill: RuntimeManifest['agent_configuration']['skill_instructions'][number], contentSha256: string, source?: 'platform_preactivation' | 'model_activation') => Promise<void>
  executePython?: (input: Record<string, unknown>, manifest: RuntimeManifest, workspaceDirectory: string, signal: AbortSignal) => Promise<unknown>
  proposeMemory?: (input: Record<string, unknown>, manifest: RuntimeManifest, signal: AbortSignal) => Promise<unknown>
  /** 项目空间 S6：Agent 查看与维护项目任务。 */
  projectTaskTool?: (
    name: 'project_tasks_list' | 'project_task_get' | 'project_task_create' | 'project_task_update' | 'project_task_mark_done',
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    signal: AbortSignal,
  ) => Promise<unknown>
  /** 功能规则 2.4：dsh-work 助手列出并推荐 AI 同事，只在员工个人对话中装配。 */
  agentRecommendationTool?: (
    name: 'list_colleague_agents' | 'recommend_agents',
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    signal: AbortSignal,
  ) => Promise<unknown>
  /** 功能规则 2.6：Agent 先出计划，只在员工个人对话中装配；只登记计划，确认或修改意见作为下一条消息。 */
  proposePlanTool?: (
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    signal: AbortSignal,
  ) => Promise<unknown>
  /** 功能规则 2.5：Agent 向员工提问，只在个人对话与群聊讨论中由员工发起的运行装配；只登记问题，回答由新的运行接着处理。 */
  askUserTool?: (
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    signal: AbortSignal,
  ) => Promise<unknown>
  /**
   * 功能规则 5.6：查看可用 Skill 与保存 Skill 草稿，只在员工个人对话中装配。保存时读取本 Attempt
   * 的工作区；与其他平台工具一样，调用前已确认执行容器静止，宿主读取时容器内没有命令在运行。
   */
  skillCreationTool?: (
    name: 'list_available_skills' | 'skill_draft_save',
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    workspaceDirectory: string,
  ) => Promise<unknown>
  /** 功能规则 5.7：个人应用目录工具，仅预置应用开发专家在员工个人对话中装配，仅操作发起员工本人的目录入口。 */
  appShortcutTool?: (
    name: 'app_shortcut_save' | 'app_shortcut_remove',
    input: Record<string, unknown>,
    manifest: RuntimeManifest,
    signal: AbortSignal,
  ) => Promise<unknown>
  /**
   * 功能规则第 11 节（KO9）：在会话所选、员工当前可见的知识库中检索，只在个人对话且执行前检索为 ok 时装配。
   * callNumber 是本 Attempt 内的第几次调用（从 1 开始），由处理函数按次数上限（KS3）拒绝多余的调用。
   */
  knowledgeSearchTool?: KnowledgeSearchToolHandler
  recordPythonExecution?: (manifest: RuntimeManifest, skillId: string, entry: string, succeeded: boolean) => Promise<void>
  /**
   * 执行容器（执行隔离方案 1b）：DSH 的子进程经工具桥落到本 Attempt 的执行容器。生产启动总是配置
   * （方案 4.9，不可用时不构建本 Adapter）；可选只为不起命令的 Worker 替身测试，带 bash 的 Manifest 在未配置时被拒绝。
   */
  remoteExecution?: {
    exec(attemptId: string, workspace: string, command: ContainerCommand, signal: AbortSignal): Promise<ContainerCommandResult>
    /** 静止保证（方案 3.7）：命令及其后的静止确认都结束前为 busy；静止无法恢复时为 failed。 */
    waitUntilIdle(attemptId: string, timeoutMs: number): Promise<'idle' | 'busy' | 'failed'>
    release(attemptId: string): Promise<void>
    /** 不能再执行命令的原因：静止无法恢复，或工作区远超上限（方案 4.7）。 */
    failureReason?(attemptId: string): 'quiescence' | 'workspace_limit' | undefined
    /** 执行镜像是否仍在本机；启动后被删除时返回 false，新运行在创建前被拒绝。 */
    imageAvailable?(): Promise<boolean>
    /** 启动检查在执行镜像中找到的程序（2b-1），写入 Runtime 说明。 */
    readonly toolchain?: readonly ExecutionTool[]
  }
  /**
   * 出站白名单（执行容器出站白名单方案 EG3、EG6、EG7）：带 bash 的 Attempt 开始时固定白名单快照与上行上限，
   * 写入 Runtime 说明；网络与令牌由执行容器在第一条命令前接入。未配置或无授权时执行容器不能联网。
   */
  egress?: {
    grant(input: { attemptId: string; runId: string; purpose: string | undefined }): {
      targets: Array<{ host: string; ports: number[] }>
      uploadLimitBytes: number
    } | null
  }
  /**
   * 平台模型网关（模型路由方案 4.4～4.7、数据防护方案 DLP-S1）：正式执行签发 Attempt 令牌、patch 指向网关，
   * 失败按网关记录细分模型错误。生产启动总是配置；未配置只用于不发出模型请求的 Worker 替身测试。
   * 配置后缺少 model_route 的 Manifest（升级前创建）以 MODEL_ROUTE_UNAVAILABLE 失败，不回退到 Profile 默认模型。
   */
  modelGateway?: RuntimeModelGatewayPort
  /**
   * 读取网页方案 6.2：对网址做数据防护检测，返回命中的类别（不含原值）。未配置时 `web_fetch` 一律被拒绝。
   */
  detectDataProtectionCategories?: (tenantId: string, texts: string[]) => Promise<readonly DataProtectionCategoryName[]>
  /** 执行容器内每条命令的审计摘要；不含输出正文。 */
  recordContainerCommand?: (manifest: RuntimeManifest, audit: ContainerCommandAudit) => Promise<void>
  /**
   * Registers the files under output/ as artifacts. Non-compliant files are skipped with a
   * fixed reason code instead of failing the Attempt (execution isolation 2b-2); structural
   * problems (output/ replaced, workspace or authorization) still throw.
   */
  /**
   * 执行隔离 2b-4：读取本 Run 绑定的输入原始文件（Manifest 的 original_mounts）。在初始授权复核之后、
   * Worker 启动之前调用；返回的字节按 Manifest 校验摘要与大小。未配置时带原始文件的 Attempt 失败。
   */
  loadRuntimeOriginal?: (manifest: RuntimeManifest, fileId: string) => Promise<Buffer>
  collectArtifacts?: (
    manifest: RuntimeManifest,
    workspaceDirectory: string,
  ) => Promise<{
    published: Array<{ name: string; size: number }>
    skipped: Array<{ name: string; reason: string }>
    skippedTotal: number
  }>
  /** PF-01 durable receipts for write-effect platform tools. */
  operationLifecycle?: (manifest: RuntimeManifest) => PlatformToolOperationLifecycle
  /** Resolve current connector grants and credentials immediately before Worker spawn. */
  resolveMcpConnections?: (manifest: RuntimeManifest) => Promise<McpRuntimeConnection[]>
  /** 员工个人授权的 Connector 通过了启动前检查，但 DSH 没有连上：记为本次没有使用。 */
  recordMcpStartupSkips?: (manifest: RuntimeManifest, connectorIds: string[]) => Promise<void>
  /** Persist one settled MCP Tool call reconstructed from the DSH session log. */
  recordMcpInvocation?: (manifest: RuntimeManifest, invocation: McpInvocationEvidence) => Promise<void>
  /** Mark the MCP session audit complete only after the closed Worker log has been persisted. */
  finalizeMcpInvocationAudit?: (manifest: RuntimeManifest) => Promise<void>
  now?: () => Date
}

export interface McpInvocationEvidence {
  serverName: string
  callId: string
  capabilityName: string
  parameterDigest: string
  result: 'success' | 'failed' | 'unknown'
}

export class DshAcpRuntimeAdapter implements AgentRuntimePort {
  private readonly configuration: DshAcpRuntimeAdapterConfiguration
  private readonly executions = new Map<string, ExecutionRecord>()
  /**
   * 每个 Attempt 的完整执行（含结束后的收尾：关闭客户端、桥接与 MCP 调用审计核对）。
   * `done` 在终态时即兑现，收尾仍在进行；关闭时须等这些收尾结束，否则调用方随即清理目录会让审计核对读不到会话日志。
   */
  private readonly runTasks = new Set<Promise<void>>()
  /**
   * 管理端 MCP 发现超过端到端 deadline 后仍在收尾的清理（结束 Worker + 删临时目录）。
   * 响应先返回固定 503，清理转到这里跟踪并记录结果；`close()` 会等它们结束，避免 Worker/目录残留。
   */
  private readonly mcpInspectionCleanups = new Set<Promise<void>>()
  private acceptingRuns: boolean
  private closed = false

  constructor(configuration: DshAcpRuntimeAdapterConfiguration) {
    this.configuration = configuration
    this.acceptingRuns = configuration.acceptingRuns ?? true
  }

  async assertModelRequirements(requirements: NonNullable<RuntimeManifest['model_requirements']>): Promise<void> {
    // ACP currently uses a fixed Profile model and has no verified context-capacity
    // or constrained-output contract. Catalog labels cannot establish support.
    if (requirements.length) throw new ExecutionCapabilityUnavailableError('model')
  }

  async assertAvailable(manifest?: RuntimeManifest): Promise<void> {
    await this.assertModelRequirements(manifest?.model_requirements ?? [])
    // bash only runs inside the Attempt execution container. Without it (no overlay) DSH would
    // run the command on the host, so a Manifest carrying bash is refused, never downgraded.
    if (!this.configuration.remoteExecution && manifest?.tools?.some(tool => tool.id === 'bash')) {
      throw new ExecutionCapabilityUnavailableError('execution-container')
    }
    // 执行容器为必需（方案 4.9）：镜像在启动后被删除时，所有 Agent 运行在创建前明确失败，不等到命令才失败。
    if (this.configuration.remoteExecution?.imageAvailable && !(await this.configuration.remoteExecution.imageAvailable())) {
      throw new ExecutionCapabilityUnavailableError('execution-container')
    }
  }

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    await this.assertAvailable(manifest)
    if (this.closed) throw new Error('Runtime Adapter is closed')
    const acceptedMono = performance.now()
    // The Postgres scheduler is the admission gate. A manifest reaching this
    // port has already been claimed and must remain executable if an operator
    // switches the Runtime to draining before dispatch reaches this process.
    const previous = this.executions.get(manifest.run_id)
    if (previous !== undefined && !previous.terminal) throw new Error(`Run already exists: ${manifest.run_id}`)
    if (previous?.terminal) this.executions.delete(manifest.run_id)

    const compiled = compileRuntimeManifest(manifest)
    const attemptDirectory = resolve(
      this.configuration.runtimeRoot,
      safeSegment(manifest.user_context.tenant_id),
      safeSegment(manifest.run_id),
      safeSegment(manifest.attempt_id),
    )
    const workspaceDirectory = join(attemptDirectory, 'workspace')
    const outputDirectory = join(workspaceDirectory, 'output')
    await mkdir(workspaceDirectory, { recursive: true })
    await mkdir(outputDirectory, { recursive: true })
    if (compiled.manifest.memory_context?.length) {
      const projection = renderMemoryProjection(compiled.manifest.memory_context)
      const memoryPath = join(workspaceDirectory, 'memory.md')
      await writeFile(memoryPath, projection, { flag: 'wx', mode: 0o400 })
      await chmod(memoryPath, 0o400)
    }
    for (const file of compiled.manifest.resume?.checkpoint_context.workspace_files ?? []) {
      if (!isSafeResumeWorkspacePath(file.path)) throw new Error(`Unsafe checkpoint workspace path: ${file.path}`)
      const target = resolve(workspaceDirectory, file.path)
      if (!target.startsWith(`${outputDirectory}${sep}`)) throw new Error(`Unsafe checkpoint workspace path: ${file.path}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.content, { flag: 'wx', mode: 0o600 })
    }
    for (const mount of compiled.manifest.input.file_mounts) {
      const relativePath = mount.mount_path.slice('/workspace/'.length)
      const target = resolve(workspaceDirectory, relativePath)
      if (!target.startsWith(`${workspaceDirectory}${sep}`)) throw new Error(`Unsafe file mount path: ${mount.mount_path}`)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, mount.content, { flag: 'wx', mode: 0o400 })
      await chmod(target, 0o400)
    }
    const materializedSkills = new Map<string, { instructions: string; files: Array<{ path: string; content: string; sha256: string; size: number }> }>()
    for (const skill of compiled.manifest.agent_configuration.skill_instructions) {
      const materialized = skill.artifact_ref
        ? await this.configuration.loadSkillArtifact?.(skill)
        : {
            instructions: skill.instructions ?? '',
            files: (skill.files ?? []).filter((file): file is { path: string; content: string; sha256: string; size: number } => file.content !== undefined),
          }
      if (!materialized || materialized.instructions.length < 20) throw dependencyUnavailable(`Skill 文件夹不可用：${skill.id}@${skill.version}`)
      if (skill.instructions_sha256 && createHash('sha256').update(materialized.instructions).digest('hex') !== skill.instructions_sha256) throw new Error(`Skill 执行说明摘要不匹配：${skill.id}`)
      const indexed = new Map((skill.files ?? []).map(file => [file.path, file]))
      for (const file of materialized.files) {
        const expected = indexed.get(file.path)
        if (skill.artifact_ref && (!expected || expected.sha256 !== file.sha256 || expected.size !== file.size)) throw new Error(`Skill 文件索引不匹配：${file.path}`)
        const root = join(workspaceDirectory, 'skills', safeSegment(skill.id))
        const target = resolve(root, file.path)
        if (!target.startsWith(`${root}${sep}`)) throw new Error('Unsafe Skill resource path')
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, file.content, { flag: 'wx', mode: 0o400 })
      }
      materializedSkills.set(skill.id, materialized)
    }
    await writeFile(join(attemptDirectory, 'manifest.json'), `${compiled.canonicalJson}\n`, { flag: 'wx' })

    let resolveDone: (snapshot: RuntimeExecutionSnapshot) => void = () => undefined
    const done = new Promise<RuntimeExecutionSnapshot>(resolve => { resolveDone = resolve })
    let resolveAuthorizationCancelled: () => void = () => undefined
    const authorizationCancelled = new Promise<void>(resolve => { resolveAuthorizationCancelled = resolve })
    const acceptedAt = this.now()
    const snapshot: RuntimeExecutionSnapshot = {
      runId: manifest.run_id,
      attemptId: manifest.attempt_id,
      status: 'queued',
      acceptedAt,
      startedAt: null,
      endedAt: null,
      manifestSha256: compiled.sha256,
      attemptDirectory,
      errorCode: null,
      errorMessage: null,
    }
    const record: ExecutionRecord = {
      manifest: compiled.manifest,
      snapshot,
      events: [],
      listeners: new Set(),
      done,
      resolveDone,
      authorizationCancelled,
      resolveAuthorizationCancelled,
      assistantText: '',
      diagnosticMatches: [],
      outputTruncated: false,
      terminal: false,
      acceptedMono,
      activatedSkills: new Set(),
      auditedMcpCallIds: new Set(),
      liveToolCalls: new Map(),
      toolEventsEmitted: 0,
      materializedSkills,
      webFetchLimit: this.configuration.platformSettings?.get('web_fetch.max_per_attempt') ?? WEB_FETCH_MAX_PER_ATTEMPT,
    }
    this.executions.set(manifest.run_id, record)
    this.emit(record, 'run.queued', '任务已进入 Runtime 队列', { manifest_sha256: compiled.sha256 })
    const task = this.run(record, workspaceDirectory)
    this.runTasks.add(task)
    void task.finally(() => {
      this.runTasks.delete(task)
      this.releaseTerminalRecord(record)
    })

    return { runId: manifest.run_id, attemptId: manifest.attempt_id, acceptedAt, done }
  }

  /** 收尾完成后延时删除终态记录；同一 Run 已被新的 Attempt 记录替换时不动新记录。 */
  private releaseTerminalRecord(record: ExecutionRecord): void {
    const runId = record.manifest.run_id
    const release = () => {
      if (this.executions.get(runId) === record && record.terminal) this.executions.delete(runId)
    }
    const retentionMs = this.configuration.terminalRecordRetentionMs ?? DEFAULT_TERMINAL_RECORD_RETENTION_MS
    if (retentionMs <= 0) {
      release()
      return
    }
    setTimeout(release, retentionMs).unref()
  }

  subscribe(runId: string, listener: RuntimeEventListener): () => void {
    const record = this.executions.get(runId)
    if (record === undefined) throw new Error(`Run not found: ${runId}`)
    for (const event of record.events) listener(structuredClone(event))
    record.listeners.add(listener)
    return () => { record.listeners.delete(listener) }
  }

  async cancel(
    runId: string,
    requestedBy: string,
    cancelCause: RuntimeCancelCause = 'user',
  ): Promise<{ accepted: boolean }> {
    const record = this.executions.get(runId)
    if (record === undefined || record.terminal) return { accepted: false }
    if (record.cancelCause !== undefined) return { accepted: true }

    // 1A-T5: the workbench cancel route keeps the default ('user'); the
    // revocation sweep passes 'system_revoke'. The ACP cancel request itself
    // is unchanged — only the recorded cause flows differently.
    record.bridge?.abort()
    record.cancelCause = cancelCause
    record.resolveAuthorizationCancelled()
    this.setStatus(record, 'cancel_requested')
    this.emit(record, 'run.cancel_requested', '正在取消任务', { requested_by: requestedBy, cause: cancelCause })
    this.stopWorker(record)
    return { accepted: true }
  }

  async cancelBeforeToolUse(runId: string, requestedBy: string): Promise<'cancelled' | 'tool_used' | 'not_running'> {
    const record = this.executions.get(runId)
    // 停下的结果可能还没写进数据库就再问一次：仍答已停下。
    if (record?.cancelCause === 'superseded') return 'cancelled'
    if (record === undefined || record.terminal || record.cancelCause !== undefined) return 'not_running'
    // 从判断到 cancel 设置 cancelCause 之间没有 await：之后的权限请求与平台工具调用都会被拒绝。
    if (record.permissionRequested || record.liveToolCalls.size > 0 || record.toolEventsEmitted > 0) return 'tool_used'
    return (await this.cancel(runId, requestedBy, 'superseded')).accepted ? 'cancelled' : 'not_running'
  }

  status(runId: string): RuntimeExecutionSnapshot | undefined {
    const snapshot = this.executions.get(runId)?.snapshot
    return snapshot === undefined ? undefined : structuredClone(snapshot)
  }

  async health(): Promise<RuntimeHealth> {
    try {
      await access(this.configuration.dshRepository)
      return {
        status: this.closed ? 'offline' : 'healthy',
        runtimeId: this.configuration.runtimeId,
        activeExecutions: [...this.executions.values()].filter(record => !record.terminal).length,
        acceptingRuns: this.acceptingRuns && !this.closed,
        dshRepository: this.configuration.dshRepository,
        runtimeVersion: this.configuration.runtimeVersion,
        runtimeCommit: this.configuration.runtimeCommit,
        protocolVersion: this.configuration.protocolVersion,
        launchMode: this.configuration.launchMode,
        transport: 'acp-stdio',
        message: this.closed
          ? 'Runtime Adapter 已关闭'
          : this.acceptingRuns
            ? 'DSH Runtime 已通过安装校验，ACP Adapter 可用并接收任务'
            : 'DSH Runtime 已通过安装校验，ACP Adapter 当前不接收新任务',
      }
    } catch {
      return {
        status: 'offline',
        runtimeId: this.configuration.runtimeId,
        activeExecutions: 0,
        acceptingRuns: false,
        dshRepository: this.configuration.dshRepository,
        runtimeVersion: this.configuration.runtimeVersion,
        runtimeCommit: this.configuration.runtimeCommit,
        protocolVersion: this.configuration.protocolVersion,
        launchMode: this.configuration.launchMode,
        transport: 'acp-stdio',
        message: 'DSH Runtime 安装目录不可访问',
      }
    }
  }

  async listTools(): Promise<RuntimeToolDescriptor[]> {
    const setupTimeoutMs = this.configuration.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS
    await mkdir(this.configuration.runtimeRoot, { recursive: true })
    // mkdtemp 已经创建了目录，之后任何一步（mkdir/launch/initialize）抛错都必须删掉它。
    const directory = await mkdtemp(join(this.configuration.runtimeRoot, 'tool-catalog-inspection-'))
    const diagnostics: string[] = []
    let client: AcpJsonRpcClient | undefined
    try {
      const workspace = join(directory, 'workspace')
      const catalogPath = join(directory, 'runtime-tools.json')
      await mkdir(workspace, { recursive: true })
      client = AcpJsonRpcClient.launch({
        ...this.configuration.process,
        env: catalogProbeEnvironment(this.configuration.process.env, catalogPath, 'management', workspace),
      }, {
        onSessionUpdate: () => undefined,
        onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
        onDiagnostic: message => { diagnostics.push(message) },
      })
      const deadline = performance.now() + setupTimeoutMs
      return await withTimeout((async () => {
        await client!.initialize()
        const sessionId = await client!.newSession(workspace)
        return waitForRuntimeToolCatalog(catalogPath, '', sessionId, deadline, 'DSH Runtime 未生成工具目录')
      })(), setupTimeoutMs, 'DSH Runtime 工具目录发现超时')
    } catch (error) {
      const detail = diagnostics.join('\n').slice(-2000)
      throw dependencyUnavailable(`DSH Runtime 工具目录发现失败：${error instanceof Error ? error.message : String(error)}${detail ? `；${detail}` : ''}`)
    } finally {
      await client?.close().catch(() => undefined)
      await rm(directory, { recursive: true, force: true })
    }
  }

  /**
   * 管理端 MCP 发现。预算从方法入口起算并贯穿准备、目录等待、认证诊断与响应前清理：
   * 每一阶段只拿剩余时间，超时后不再额外执行 10 秒认证 ping。清理若超出预算，响应返回固定 503，
   * 清理转入受跟踪的后台任务并记录结果（`close()` 会等它结束）。
   */
  async inspectMcpConnection(connection: McpRuntimeConnection): Promise<McpInspectionResult> {
    const started = performance.now()
    const deadline = started + (this.configuration.mcpInspectionTimeoutMs ?? DEFAULT_MCP_INSPECTION_TIMEOUT_MS)
    const diagnostics: string[] = []
    let directory: string | undefined
    let client: AcpJsonRpcClient | undefined
    // 同一份清理 Promise 只启动一次：预算内等待它，超预算则转为受控后台清理，不重复 close/rm。
    let cleanup: Promise<void> | undefined
    const startCleanup = (): Promise<void> => {
      cleanup ??= (async () => {
        await client?.close().catch(() => undefined)
        if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
      })()
      return cleanup
    }
    let outcome: McpInspectionResult | RequestError
    try {
      await withinDeadline(mkdir(this.configuration.runtimeRoot, { recursive: true }), deadline, MCP_INSPECTION_PREPARE_TIMEOUT_MESSAGE)
      directory = await withinDeadline(
        mkdtemp(join(this.configuration.runtimeRoot, 'mcp-inspection-')),
        deadline,
        MCP_INSPECTION_PREPARE_TIMEOUT_MESSAGE,
      )
      const workspace = join(directory, 'workspace')
      const catalogPath = join(directory, 'runtime-tools.json')
      await withinDeadline(mkdir(workspace, { recursive: true }), deadline, MCP_INSPECTION_PREPARE_TIMEOUT_MESSAGE)
      const prepared = await withinDeadline(prepareMcpProcess({
        ...this.configuration.process,
        env: catalogProbeEnvironment(this.configuration.process.env, catalogPath, 'mcp', workspace),
      }, [connection], join(directory, 'mcp.cordis.patch.yml')), deadline, MCP_INSPECTION_PREPARE_TIMEOUT_MESSAGE)
      client = AcpJsonRpcClient.launch(prepared, {
        onSessionUpdate: () => undefined,
        onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
        onDiagnostic: message => { diagnostics.push(message) },
      })
      const prefix = `mcp__${connection.snapshot.server_name}__`
      const catalog = await withinDeadline((async () => {
        const active = client!
        await active.initialize()
        const sessionId = await active.newSession(workspace)
        return waitForRuntimeToolCatalog(catalogPath, prefix, sessionId, deadline, 'DSH Runtime 未生成 MCP 工具目录')
      })(), deadline, MCP_INSPECTION_TIMEOUT_MESSAGE)
      const capabilities = catalog
        .filter(tool => tool.id.startsWith(prefix))
        .map(tool => ({ name: tool.id.slice(prefix.length), description: tool.description, inputSchema: tool.inputSchema }))
      if (!capabilities.length) throw new Error('MCP Server 未发现任何 Tool；Resources 与 Prompts 当前不受支持')
      outcome = { latencyMs: Math.max(0, Math.round(performance.now() - started)), capabilities }
    } catch (error) {
      const detail = diagnostics.join('\n').slice(-2000)
      const authenticationFailure = await this.diagnoseMcpAuthenticationWithinBudget(
        connection,
        `${error instanceof Error ? error.message : String(error)}\n${detail}`,
        deadline,
      )
      outcome = authenticationFailure
        ?? dependencyUnavailable(`MCP 发现失败：${error instanceof Error ? error.message : String(error)}${detail ? `；${detail}` : ''}`)
    }
    // 响应前同步收尾同样只拿剩余预算；收不完就返回固定 503，并交给受跟踪后台清理记录结果。
    const cleaned = await this.settleMcpInspectionCleanup(startCleanup(), deadline)
    if (!cleaned) throw dependencyUnavailable(MCP_INSPECTION_CLEANUP_TIMEOUT_MESSAGE)
    if (outcome instanceof Error) throw outcome
    return outcome
  }

  /**
   * 认证诊断只能使用剩余预算：剩余为 0 时直接跳过（旧实现会在 30 秒 deadline 后继续 10 秒 ping）。
   * 诊断失败或超时都只丢弃分类结果，保留原始发现错误。
   */
  private async diagnoseMcpAuthenticationWithinBudget(
    connection: McpRuntimeConnection,
    failureText: string,
    deadline: number,
  ): Promise<McpAuthenticationFailure | undefined> {
    const remainingMs = remainingBudgetMs(deadline)
    if (remainingMs <= 0) return undefined
    try {
      return await withTimeout(
        diagnoseMcpAuthenticationFailure(connection, failureText, undefined, remainingMs),
        remainingMs,
        'MCP 认证诊断超时',
      )
    } catch {
      return undefined
    }
  }

  /** 预算内等待清理；超预算则记入受跟踪后台清理并返回 false，由响应返回固定 503。 */
  private async settleMcpInspectionCleanup(cleanup: Promise<void>, deadline: number): Promise<boolean> {
    const remainingMs = remainingBudgetMs(deadline)
    if (remainingMs <= 0) {
      this.trackMcpInspectionCleanup(cleanup)
      return false
    }
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<boolean>(resolve => {
      timer = setTimeout(() => { resolve(false) }, remainingMs)
      timer.unref()
    })
    try {
      const completed = await Promise.race([cleanup.then(() => true, () => false), timedOut])
      if (!completed) this.trackMcpInspectionCleanup(cleanup)
      return completed
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private trackMcpInspectionCleanup(cleanup: Promise<void>): void {
    const tracked = cleanup.then(
      () => this.recordMcpInspectionCleanup('completed'),
      error => this.recordMcpInspectionCleanup('failed', error),
    )
    this.mcpInspectionCleanups.add(tracked)
    void tracked.finally(() => this.mcpInspectionCleanups.delete(tracked))
  }

  /** 后台清理结果只写结构化服务端日志；不向 HTTP 暴露路径或远端原文。 */
  private recordMcpInspectionCleanup(outcome: 'completed' | 'failed', error?: unknown): void {
    const line = JSON.stringify({
      event: 'mcp.inspection.cleanup',
      outcome,
      at: new Date().toISOString(),
      ...(error instanceof Error ? { error_name: error.name } : {}),
    })
    if (outcome === 'failed') console.warn(line)
    else console.info(line)
  }

  async configureScheduling(status: 'accepting' | 'draining' | 'disabled'): Promise<void> {
    if (this.closed && status === 'accepting') throw stateConflict('已关闭的 Runtime Adapter 不能重新接收任务')
    this.acceptingRuns = status === 'accepting' && !this.closed
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.acceptingRuns = false
    const active = [...this.executions.values()].filter(record => !record.terminal)
    for (const record of active) {
      // 已在停止（员工停止、撤权、超时）的保留原来的原因，也已安排关闭；改记为停机会让重启后重跑它。
      if (record.cancelCause !== undefined) continue
      record.bridge?.abort()
      record.cancelCause = 'shutdown'
      record.resolveAuthorizationCancelled()
      this.setStatus(record, 'cancel_requested')
      this.emit(record, 'run.cancel_requested', 'Runtime 正在关闭任务', { requested_by: 'runtime-shutdown' })
      this.stopWorker(record)
    }
    await Promise.all(active.map(record => record.done))
    await Promise.allSettled([...this.runTasks, ...this.mcpInspectionCleanups])
  }

  /** 根 Skill 预激活与模型 activate_skill 共用物化内容、摘要和 Attempt 状态原语。 */
  private async activateMaterializedSkill(
    record: ExecutionRecord,
    skill: RuntimeManifest['agent_configuration']['skill_instructions'][number],
    source: 'platform_preactivation' | 'model_activation',
  ) {
    const exactName = skill.name ?? skill.id
    const materialized = record.materializedSkills.get(skill.id)
    if (!materialized) throw toolUnavailable(`Skill 文件夹未装载：${exactName}`)
    const contentSha256 = createHash('sha256').update(JSON.stringify({ instructions: materialized.instructions, files: skill.files ?? [] })).digest('hex')
    await this.configuration.recordSkillActivation?.(record.manifest, skill, contentSha256, source)
    record.activatedSkills.add(skill.id)
    return { materialized, contentSha256 }
  }

  /** 执行隔离 2b-4：原始文件在授权复核后读取，校验后只读写入 input/original/。 */
  private async mountOriginalFiles(record: ExecutionRecord, workspaceDirectory: string): Promise<void> {
    const mounts = record.manifest.input.original_mounts ?? []
    if (!mounts.length) return
    if (!this.configuration.loadRuntimeOriginal) throw dependencyUnavailable('输入原始文件读取服务不可用')
    const originals = join(workspaceDirectory, 'input', 'original')
    for (const mount of mounts) {
      const target = resolve(workspaceDirectory, mount.mount_path.slice('/workspace/'.length))
      if (!target.startsWith(`${originals}${sep}`)) throw new Error(`Unsafe original mount path: ${mount.mount_path}`)
      const bytes = await this.configuration.loadRuntimeOriginal(record.manifest, mount.file_id)
      if (bytes.length !== mount.size_bytes || createHash('sha256').update(bytes).digest('hex') !== mount.sha256) {
        throw new Error(`输入原始文件校验失败：${mount.source_name}`)
      }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes, { flag: 'wx', mode: 0o400 })
      await chmod(target, 0o400)
    }
  }

  private async run(record: ExecutionRecord, workspaceDirectory: string): Promise<void> {
    const runStartMono = performance.now()
    try {
      await this.verifyExecutionAuthorization(record, true, 'setup')
      if (record.terminal) return
      await this.mountOriginalFiles(record, workspaceDirectory)
      this.setStatus(record, 'starting')
      this.armDeadline(record, 'setup', this.configuration.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS)
      assertPlatformToolPurpose(record.manifest)
      const platformTools: Partial<Record<PlatformToolName, PlatformToolRegistration>> = {}
      const registerPlatformTool = (name: PlatformToolName, handler: PlatformToolRegistration['handler']) => {
        platformTools[name] = { handler, contract: platformToolContracts[name] }
      }
      if (record.manifest.tools.some(tool => tool.id === 'prepare_skill_installation')) {
        const prepare = this.configuration.prepareSkillInstallation
        if (!prepare) throw dependencyUnavailable('安装助手不可用：未配置平台安装工具')
        registerPlatformTool('prepare_skill_installation', (_input, signal) => prepare(record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'inspect_admin_state')) {
        const inspect = this.configuration.inspectAdminState
        if (!inspect) throw dependencyUnavailable('管理助手不可用：未配置平台查询工具')
        registerPlatformTool('inspect_admin_state', (input, signal) => inspect(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'propose_admin_task')) {
        const propose = this.configuration.proposeAdminTask
        if (!propose) throw dependencyUnavailable('管理助手不可用：未配置任务提案工具')
        registerPlatformTool('propose_admin_task', (input, signal) => propose(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'prepare_admin_action')) {
        const prepare = this.configuration.prepareAdminAction
        if (!prepare) throw dependencyUnavailable('管理助手不可用：未配置操作计划工具')
        registerPlatformTool('prepare_admin_action', (input, signal) => prepare(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'activate_skill')) {
        registerPlatformTool('activate_skill', async (input) => {
          const requested = typeof input['name'] === 'string' ? input['name'].trim() : ''
          const skills = record.manifest.agent_configuration.skill_instructions
          const skill = resolveSkillActivationTarget(skills, requested)
          if (!skill) {
            const available = describeActivatableSkills(skills.filter(item => !item.disable_model_invocation))
            throw toolPreconditionFailed(`当前 Run 中没有唯一匹配的 Skill：${requested || '未提供名称'}${available ? `。可激活：${available}` : ''}`)
          }
          const exactName = skill.name ?? skill.id
          if (skill.disable_model_invocation && !record.manifest.input.message.includes(exactName)) {
            throw new PlatformToolError({ status: 403, code: 'TOOL_PERMISSION_DENIED', message: `Skill ${exactName} 只允许用户显式激活` })
          }
          if (isBuiltinSkillReference(skill.id) && this.configuration.disabledBuiltinSkills) {
            let disabled: readonly string[]
            try { disabled = await this.configuration.disabledBuiltinSkills() } catch { throw toolUnavailable('内置 Skill 停用状态暂不可读，本次未激活') }
            if (disabled.includes(skill.id)) throw toolUnavailable(`平台内置 Skill ${exactName} 已被管理员临时停用，请不依赖它继续完成任务`)
          }
          const { materialized, contentSha256 } = await this.activateMaterializedSkill(record, skill, 'model_activation')
          return {
            id: skill.id,
            name: skill.name ?? skill.id,
            version: skill.version,
            instructions: materialized.instructions,
            resourceDirectory: skill.files?.length ? `skills/${safeSegment(skill.id)}/` : null,
            dependencies: skill.dependencies ?? [],
            pythonEntries: skillPythonEntries(materialized.files).entries,
            contentSha256,
          }
        })
      }
      if (record.manifest.tools.some(tool => tool.id === 'python_execute')) {
        const executePython = this.configuration.executePython
        if (!executePython) throw dependencyUnavailable('Python Skill 不可用：未配置平台脚本沙箱')
        registerPlatformTool('python_execute', async (input, signal) => {
          const requested = typeof input['skill'] === 'string' ? input['skill'].trim() : ''
          // 与 activate_skill 同一套名称规则（含目录中的 id@版本 写法）。
          const skill = resolveSkillActivationTarget(record.manifest.agent_configuration.skill_instructions, requested)
          if (!skill || !record.activatedSkills.has(skill.id)) throw toolPreconditionFailed('执行 Python 前必须先激活对应 Skill')
          // 功能规则第 6 节：SKILL.md 登记了 python-entries 时只能运行登记的入口。
          const undeclared = undeclaredPythonEntry(record.materializedSkills.get(skill.id)?.files ?? [], typeof input['entry'] === 'string' ? input['entry'].trim() : '')
          if (undeclared) throw toolPreconditionFailed(undeclared)
          const result = await executePython({ ...input, skill: skill.id }, record.manifest, workspaceDirectory, signal)
          const succeeded = typeof result === 'object' && result !== null && 'exitCode' in result && (result as { exitCode: unknown }).exitCode === 0
          await this.configuration.recordPythonExecution?.(record.manifest, skill.id, String(input['entry'] ?? ''), succeeded)
          return result
        })
      }
      if (record.manifest.tools.some(tool => tool.id === 'propose_memory')) {
        const propose = this.configuration.proposeMemory
        if (!propose) throw dependencyUnavailable('Agent 经验迭代申请不可用：未配置经验迭代服务')
        registerPlatformTool('propose_memory', (input, signal) => propose(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'verify_artifact')) {
        registerPlatformTool('verify_artifact', (input, signal) => verifyWorkspaceArtifacts(input, {
          workspaceDirectory,
          attemptId: record.manifest.attempt_id,
          remoteExecution: this.configuration.remoteExecution,
          imageReading: canReadImages(record.manifest),
          signal,
        }))
      }
      for (const name of ['list_colleague_agents', 'recommend_agents'] as const) {
        if (!record.manifest.tools.some(tool => tool.id === name)) continue
        const handle = this.configuration.agentRecommendationTool
        if (!handle) throw dependencyUnavailable('推荐 AI 同事不可用：未配置推荐服务')
        registerPlatformTool(name, async (input, signal) => handle(name, input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'propose_plan')) {
        const handle = this.configuration.proposePlanTool
        if (!handle) throw dependencyUnavailable('先出计划不可用：未配置计划服务')
        registerPlatformTool('propose_plan', async (input, signal) => handle(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'ask_user')) {
        const handle = this.configuration.askUserTool
        if (!handle) throw dependencyUnavailable('向员工提问不可用：未配置提问服务')
        registerPlatformTool('ask_user', async (input, signal) => handle(input, record.manifest, signal))
      }
      if (record.manifest.tools.some(tool => tool.id === 'knowledge_search')) {
        const handle = this.configuration.knowledgeSearchTool
        if (!handle) throw dependencyUnavailable('知识检索工具不可用：未配置企业知识服务')
        registerPlatformTool('knowledge_search', countedKnowledgeSearch(handle, record.manifest))
      }
      for (const name of ['list_available_skills', 'skill_draft_save'] as const) {
        if (!record.manifest.tools.some(tool => tool.id === name)) continue
        const handle = this.configuration.skillCreationTool
        if (!handle) throw dependencyUnavailable('Skill 创建工具不可用：未配置 Skill 提交服务')
        registerPlatformTool(name, async input => handle(name, input, record.manifest, workspaceDirectory))
      }
      for (const name of ['app_shortcut_save', 'app_shortcut_remove'] as const) {
        if (!record.manifest.tools.some(tool => tool.id === name)) continue
        const handle = this.configuration.appShortcutTool
        if (!handle) throw dependencyUnavailable('个人应用目录工具不可用：未配置个人应用目录服务')
        registerPlatformTool(name, async (input, signal) => handle(name, input, record.manifest, signal))
      }
      const projectTaskNames = ['project_tasks_list', 'project_task_get', 'project_task_create', 'project_task_update', 'project_task_mark_done'] as const
      for (const name of projectTaskNames) {
        if (!record.manifest.tools.some(tool => tool.id === name)) continue
        const handle = this.configuration.projectTaskTool
        if (!handle) throw dependencyUnavailable('项目任务工具不可用：未配置项目任务服务')
        registerPlatformTool(name, async (input, signal) => handle(name, input, record.manifest, signal))
      }
      const remoteExecution = this.configuration.remoteExecution
      // Container mode: every tool's authorization probe first waits until the Attempt
      // container is quiescent, so the host never touches the workspace while container code runs.
      const authorizeTool = remoteExecution
        ? async () => {
          await this.awaitExecutionContainerIdle(record, remoteExecution)
          await this.verifyExecutionAuthorization(record, true, 'tool')
        }
        : this.configuration.authorizeExecution ? () => this.verifyExecutionAuthorization(record, true, 'tool') : undefined
      if (Object.keys(platformTools).length || this.configuration.authorizeExecution || remoteExecution) {
        record.bridge = await createPlatformToolBridge(platformTools as Record<string, PlatformToolRegistration>, record.manifest.limits.max_tool_calls,
          authorizeTool,
          this.configuration.operationLifecycle?.(record.manifest),
          this.configuration.disabledBuiltinTools ? async (toolName) => {
            const disabled = await this.configuration.disabledBuiltinTools!()
            return isDshBuiltinTool(toolName) && disabled.includes(toolName)
          } : undefined,
          remoteExecution ? createRemoteSubprocessGateway({
            workspace: workspaceDirectory,
            run: (command, signal) => remoteExecution.exec(record.manifest.attempt_id, workspaceDirectory, command, signal),
            onCommand: audit => {
              void Promise.resolve(this.configuration.recordContainerCommand?.(record.manifest, audit))
                .catch(error => { console.warn('container command audit failed', safeErrorMessage(error)) })
            },
          }) : undefined,
          record.manifest.tools.some(tool => tool.id === 'web_fetch') ? url => this.checkWebFetch(record, url) : undefined)
      }
      if (record.cancelCause !== undefined) {
        this.finishFromCancellationCause(record)
        return
      }
      const mcpConnections = record.manifest.mcp_connections?.length
        ? await this.configuration.resolveMcpConnections?.(record.manifest)
        : []
      if (record.manifest.mcp_connections?.length && !mcpConnections) {
        throw new Error('MCP 连接解析服务未接入')
      }
      let selectedSkillInstructions: string | undefined
      if (record.manifest.selected_skill) {
        const selected = resolveSkillActivationTarget(record.manifest.agent_configuration.skill_instructions, record.manifest.selected_skill)
        if (!selected) throw dependencyUnavailable(`本会话指定 Skill 不在锁定快照中：${record.manifest.selected_skill}`)
        const activated = await this.activateMaterializedSkill(record, selected, 'platform_preactivation')
        selectedSkillInstructions = activated.materialized.instructions
      }
      // 出站白名单（EG3、EG6）：只有经执行容器运行 bash 的 Attempt 才可能出站，快照在此固定。
      const egressGrant = remoteExecution && record.manifest.tools.some(tool => tool.id === 'bash')
        ? this.configuration.egress?.grant({
          attemptId: record.manifest.attempt_id, runId: record.manifest.run_id, purpose: record.manifest.purpose,
        }) ?? null
        : null
      const processConfiguration = await prepareAttemptProcess(
        {
          ...this.configuration.process,
          env: withoutToolCatalogEnvironment(this.configuration.process.env),
        },
        { connections: mcpConnections ?? [], modelRoute: this.issueModelGatewayToken(record) },
        join(record.snapshot.attemptDirectory, 'attempt.cordis.patch.yml'),
      )
      const mcpStartupPath = join(record.snapshot.attemptDirectory, 'mcp-startup.json')
      // 恢复的 Attempt 沿用同一目录：上一次启动的结果不算数。
      await rm(mcpStartupPath, { force: true })
      // 准备期间已取消或停机：不再启动 Worker，否则没有人会去关闭它，只能等它启动完。
      if (record.cancelCause !== undefined) {
        this.finishFromCancellationCause(record)
        return
      }
      const client = AcpJsonRpcClient.launch(
        {
          ...processConfiguration,
          shutdownGraceMs: this.configuration.shutdownGraceMs ?? this.configuration.process.shutdownGraceMs,
          env: {
            ...processConfiguration.env,
            ...(record.bridge ? {
              DSH_PLATFORM_TOOL_SOCKET: record.bridge.socket,
              DSH_PLATFORM_TOOLS_JSON: JSON.stringify(platformToolDefinitions()),
            } : {}),
            ...(mcpConnections?.length ? {
              DSH_WORK_MCP_STARTUP_PATH: mcpStartupPath,
              DSH_WORK_MCP_STARTUP_TIMEOUT_MS: String(this.mcpStartupTimeoutMs),
            } : {}),
            DSH_REQUIRE_CURRENT_AUTHORIZATION: String(Boolean(this.configuration.authorizeExecution || this.configuration.remoteExecution)),
            // 工具侧单次探测预算：3 秒容器静止等待 + 授权硬超时 + 2 秒 IPC 余量，不得先于 Adapter 判死。
            DSH_AUTHORIZATION_PROBE_TIMEOUT_MS: String(
              this.configuration.authorizationToolProbeTimeoutMs
                ?? authorizationToolProbeTimeoutMs(
                  this.configuration.authorizationCheckTimeoutMs ?? AUTHORIZATION_CHECK_TIMEOUT_MS,
                ),
            ),
            DSH_PERMISSION_MODE: 'workspace-write',
            DSH_SNAPSHOT: 'record',
            DSH_SNAPSHOT_SESSIONS_ROOT: join(record.snapshot.attemptDirectory, 'sessions'),
            DSH_AGENT_SYSTEM_PROMPT: renderSystemPrompt(record.manifest, {
              webFetchLimit: record.webFetchLimit,
              executionToolchain: remoteExecution?.toolchain,
              ...(remoteExecution ? { executionWorkspace: workspaceDirectory } : {}),
              ...(selectedSkillInstructions ? { selectedSkillInstructions } : {}),
              ...(egressGrant ? { egress: egressGrant } : {}),
              mcpServers: (mcpConnections ?? []).map(connection => connection.snapshot.server_name),
            }),
            DSH_ALLOWED_TOOLS_JSON: JSON.stringify(record.manifest.tools.map(tool => tool.id)),
            DSH_MAX_TOOL_CALLS: String(record.manifest.limits.max_tool_calls),
            DSH_WORKSPACE_ROOT: workspaceDirectory,
            DSH_TOOL_APPROVAL_MODE: record.manifest.permission_policy.approval_mode,
            DSH_TOOL_APPROVAL_LOG: join(record.snapshot.attemptDirectory, 'tool-approval-requests.jsonl'),
            // F-01：发布试运行隔离外部效果，DSH 策略对 MCP 调用返回 trial_only 而不实际调用。
            ...(record.manifest.purpose === 'agent-release-trial' ? { DSH_WORK_TRIAL_EXTERNAL_EFFECTS: 'trial_only' } : {}),
          },
        },
        {
          onSessionUpdate: update => { this.onSessionUpdate(record, update) },
          onPermissionRequest: request => this.onPermissionRequest(record, request),
          // EL8：按完整行比对白名单规则（跨数据块的行已拼接）。
          onDiagnosticLine: line => {
            this.emitDiagnostic(record, line)
          },
        },
      )
      record.client = client
      const spawnMono = performance.now()
      // 共享凭据的 Connector 连接失败会让 DSH 在握手途中退出，只回笼统的错误：以策略插件写出的结果为准。
      const explainStartupError = async (error: unknown): Promise<never> => {
        throw mcpStartupFailure(mcpConnections ?? [], await readMcpStartupResults(mcpStartupPath)) ?? error
      }
      await client.initialize().catch(explainStartupError)
      if (record.terminal) return
      const initializedMono = performance.now()
      record.acpSessionId = await client.newSession(workspaceDirectory).catch(explainStartupError)
      if (record.terminal) return
      const sessionReadyMono = performance.now()
      if (mcpConnections?.length) await this.awaitMcpStartup(record, client, mcpConnections, mcpStartupPath)
      if (record.terminal) return
      const mcpReadyMono = performance.now()
      if (record.cancelCause !== undefined) {
        this.finishFromCancellationCause(record)
        return
      }
      await this.verifyExecutionAuthorization(record, true, 'pre_start')
      if (record.terminal) return
      this.armDeadline(record, 'execution', record.manifest.limits.timeout_seconds * 1000)
      this.setStatus(record, 'running')
      record.snapshot.startedAt = this.now()
      this.emit(record, 'run.started', 'DSH Worker 已启动', {
        transport: 'acp-stdio',
        acp_session_id: record.acpSessionId,
        prepare_ms: Math.round(runStartMono - record.acceptedMono),
        worker_spawn_ms: Math.round(spawnMono - runStartMono),
        worker_init_ms: Math.round(initializedMono - spawnMono),
        session_ready_ms: Math.round(sessionReadyMono - initializedMono),
        ...(mcpConnections?.length ? { mcp_ready_ms: Math.round(mcpReadyMono - sessionReadyMono) } : {}),
      })
      // 周期复核在 run.started 之后启动：Worker 初始化窗口由 pre_start 检查兜底。
      this.scheduleAuthorizationCheck(record)

      record.promptStartMono = performance.now()
      const response = await client.prompt(record.acpSessionId, renderUserPrompt(record.manifest, remoteExecution ? { executionWorkspace: workspaceDirectory } : {}))
      const promptDoneMono = performance.now()
      if (record.terminal) return
      await this.verifyExecutionAuthorization(record, true, 'post_prompt')
      if (record.terminal) return
      const stopReason = response['stopReason']
      if (record.cancelCause !== undefined) {
        this.finishFromCancellationCause(record)
        return
      }
      if (record.durableWait) {
        this.finishWaiting(record)
        return
      }
      if (stopReason === 'cancelled') {
        this.finishFailed(
          record,
          'RUNTIME_CANCELLED_UNEXPECTEDLY',
          'DSH Runtime ended the Attempt without an explicit cancellation request',
        )
        return
      }

      // EX-00：Worker 在 prompt 结束时仍存活，此时采样其驻留内存与累计 CPU 时间。
      const workerResources = await sampleWorkerResources(record.client?.pid)
      // 静止保证（方案 3.7）：读取 output/ 前先停止接收命令、等待清理结束并删除执行容器。
      if (!(await this.settleExecutionContainer(record))) return
      let artifacts: Array<{ name: string; size: number }> = []
      let skippedArtifacts: Array<{ name: string; reason: string }> = []
      let skippedArtifactTotal = 0
      const collectStartMono = performance.now()
      // bash 也能在 output/ 写出成果（执行隔离 2b）：write 被紧急停用时同样要收集。
      if (!isAdminRunPurpose(record.manifest.purpose)
        // python_execute 在执行容器内把结果写入 output/（方案 4.8），同样收集。
        && record.manifest.tools.some(tool => ARTIFACT_WRITING_TOOLS.has(tool.id))) {
        if (!this.configuration.collectArtifacts) throw dependencyUnavailable('成果收集服务不可用')
        const collection = await this.configuration.collectArtifacts(record.manifest, workspaceDirectory)
        artifacts = collection.published
        skippedArtifacts = collection.skipped
        skippedArtifactTotal = collection.skippedTotal
      }
      const artifactCollectMs = Math.round(performance.now() - collectStartMono)
      if (record.terminal) return
      const evidence = await waitForSessionEvidence(
        join(record.snapshot.attemptDirectory, 'sessions'),
        record.manifest.mcp_connections?.map(connection => connection.server_name) ?? [],
      )
      await this.recordMcpInvocations(record, evidence)
      await this.verifyExecutionAuthorization(record, true, 'post_collect')
      if (record.terminal) return
      const toolCalls = this.reportToolCalls(record, evidence)
      if (record.assistantText.length > 0) {
        this.emit(record, 'assistant.completed', record.assistantText, {
          committed: true,
          ...(record.outputTruncated ? { output_truncated: true } : {}),
        })
      }
      this.setStatus(record, 'completed')
      this.emit(record, 'run.completed', '任务执行完成', {
        stop_reason: stopReason ?? 'unknown',
        elapsed_ms: Math.round(performance.now() - record.acceptedMono),
        execution_ms: Math.round(promptDoneMono - (record.promptStartMono ?? promptDoneMono)),
        first_output_ms: record.firstOutputMs === undefined ? null : Math.round(record.firstOutputMs),
        input_tokens: evidence?.inputTokens ?? null,
        output_tokens: evidence?.outputTokens ?? null,
        tool_call_count: evidence?.toolCallCount ?? 0,
        tool_result_count: evidence?.toolResultCount ?? 0,
        tool_failed_count: toolCalls.failed,
        ...(toolCalls.omitted > 0 ? { tool_calls_omitted: toolCalls.omitted } : {}),
        artifact_count: artifacts.length,
        ...(skippedArtifactTotal > 0 ? { artifacts_skipped: skippedArtifacts, artifacts_skipped_total: skippedArtifactTotal } : {}),
        artifact_collect_ms: artifactCollectMs,
        worker_rss_kb: workerResources?.rssKb ?? null,
        worker_cpu_ms: workerResources?.cpuMs ?? null,
        usage_source: evidence ? 'dsh-session-log' : 'unavailable',
        token_usage_source: evidence?.inputTokens !== null && evidence?.inputTokens !== undefined
          && evidence.outputTokens !== null && evidence.outputTokens !== undefined
          ? 'dsh-session-log'
          : 'unavailable',
        ...(record.outputTruncated ? { output_truncated: true } : {}),
      })
      this.finish(record)
    } catch (error) {
      if (record.durableWait) this.finishWaiting(record)
      else if (record.cancelCause !== undefined) this.finishFromCancellationCause(record)
      else {
        record.failureDetail = runtimeFailureDetail(error)
        const failure = await this.classifyFailure(record, error)
        await this.reportToolCallsBestEffort(record)
        this.finishFailed(record, failure.code, failure.message)
      }
    } finally {
      if (record.authorizationTimer !== undefined) clearTimeout(record.authorizationTimer)
      if (record.timeout !== undefined) clearTimeout(record.timeout)
      await record.client?.close().catch(() => undefined)
      this.reportAttemptFailure(record)
      record.diagnosticMatches = []
      // 模型路由方案 4.5：Attempt 终态即吊销令牌；Worker 已关闭，不会再有模型请求。
      if (record.modelGatewayTokenIssued) this.configuration.modelGateway?.revokeToken(record.manifest.attempt_id)
      await record.bridge?.close()
      // The bridge is closed, so no further command can reach this Attempt's container.
      await this.configuration.remoteExecution?.release(record.manifest.attempt_id).catch(error => {
        console.warn('execution container release failed', safeErrorMessage(error))
      })
      // 方案 4.7：成果已入存储、检查点已读出，工作区随 Attempt 结束删除（失败的按运行参数保留，默认 3 天，供排查）。
      // 提示词增强另删 DSH sessions/，不保留草稿正文。
      await retireAttemptWorkspace(record.snapshot.attemptDirectory, record.snapshot.status, new Date(), {
        removeSessions: record.manifest.purpose === 'prompt-enhancement',
      }).catch(error => {
        console.warn('attempt workspace cleanup failed', safeErrorMessage(error))
      })
      if (record.manifest.mcp_connections?.length) {
        try {
          await this.finalizeMcpAudit(record)
        } catch (error) {
          console.warn('mcp invocation audit failed', safeErrorMessage(error))
        }
      }
    }
  }

  private get mcpStartupTimeoutMs(): number {
    return this.configuration.mcpStartupTimeoutMs ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS
  }

  /**
   * 等本次加载的 MCP 服务都连上或有明确结果后再发出问题：DSH 不等连接就接受对话，较慢的服务会赶不上首个模型请求。
   * 员工个人授权的没有连上时记为本次没有使用并继续；共享凭据的没有连上时 Attempt 失败。
   */
  private async awaitMcpStartup(
    record: ExecutionRecord,
    client: AcpJsonRpcClient,
    connections: readonly McpRuntimeConnection[],
    path: string,
  ): Promise<void> {
    const deadline = performance.now() + this.mcpStartupTimeoutMs
      + (this.configuration.mcpStartupReportGraceMs ?? DEFAULT_MCP_STARTUP_REPORT_GRACE_MS)
    let results: Record<string, McpStartupResult> = {}
    while (!record.terminal && record.cancelCause === undefined) {
      // 先看进程是否已退出再读文件：退出前写出的结果不会漏掉。
      const exitError = client.exitError
      results = await readMcpStartupResults(path)
      const failure = mcpStartupFailure(connections, results)
      if (failure) throw failure
      if (connections.every(({ snapshot }) => results[snapshot.server_name])) break
      if (exitError) throw exitError
      if (performance.now() >= deadline) {
        const pending = mcpStartupFailure(connections, results, 'timeout')
        if (pending) throw pending
        break
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (record.terminal || record.cancelCause !== undefined) return
    const missing = connections.filter(({ snapshot }) => results[snapshot.server_name] !== 'ready')
    if (missing.length) {
      await this.configuration.recordMcpStartupSkips?.(record.manifest, missing.map(({ snapshot }) => snapshot.connector_id))
    }
  }

  /**
   * 模型路由方案 4.2、4.5：正式执行签发 Attempt 令牌并生成带路由的 patch 输入。令牌有效期覆盖启动与执行时限，
   * Attempt 终态即吊销。未配置网关（Worker 替身测试）时不生成路由。
   */
  private issueModelGatewayToken(record: ExecutionRecord): AttemptModelRoutePatch | undefined {
    const gateway = this.configuration.modelGateway
    if (!gateway) return undefined
    const route = record.manifest.model_route
    if (!route) throw new ModelRouteMissingError()
    const lifetimeMs = (this.configuration.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS)
      + record.manifest.limits.timeout_seconds * 1000
      + MODEL_GATEWAY_TOKEN_GRACE_MS
    const token = gateway.issueToken({
      tenantId: record.manifest.user_context.tenant_id,
      runId: record.manifest.run_id,
      attemptId: record.manifest.attempt_id,
      route: {
        routeId: route.route_id,
        providerKey: route.provider_key,
        modelKey: route.model_key,
        baseUrl: route.base_url,
        credentialRefId: route.credential_ref_id,
        trustLevel: route.trust_level,
      },
      expiresAt: Date.now() + lifetimeMs,
    })
    record.modelGatewayTokenIssued = true
    return {
      route,
      reasoningEffort: record.manifest.prompt_enhancement_target?.reasoning_effort,
      gatewayBaseUrl: gateway.baseUrl,
      token,
      settingsPath: join(record.snapshot.attemptDirectory, 'dsh-settings.yaml'),
      imagesHome: join(record.snapshot.attemptDirectory, ATTEMPT_IMAGES_DIRECTORY),
    }
  }

  /**
   * 模型路由方案 4.7：Attempt 失败时以网关对本 Attempt 最后一个对话请求的记录为准细分模型错误，不解析 DSH 错误文本。
   * 只在 DSH 的失败本身可能来自模型调用时改判（工具超时、Worker 崩溃等保留原错误码）；DSH 报告模型错误而网关
   * 没有收到任何对话请求（如网关不可用）时按 Runtime 不可用处理。
   */
  private async classifyFailure(record: ExecutionRecord, error: unknown): Promise<{ code: string; message: string }> {
    if (error instanceof McpStartupError) return { code: error.code, message: error.message }
    if (error instanceof ModelRouteMissingError) return { code: 'MODEL_ROUTE_UNAVAILABLE', message: error.message }
    const generic = classifyRuntimeFailure(error)
    const gateway = this.configuration.modelGateway
    if (!gateway || !record.modelGatewayTokenIssued || !MODEL_RELATED_FAILURES.has(generic.code)) return generic
    try {
      const inspected = await gateway.inspectAttemptFailure(record.manifest.user_context.tenant_id, record.manifest.attempt_id)
      if (inspected.failure) return inspected.failure
      if (generic.code === 'MODEL_INVOCATION_FAILED' && inspected.chatRequests === 0) {
        return { code: 'RUNTIME_UNAVAILABLE', message: `模型网关没有收到本次运行的模型请求：${generic.message}` }
      }
    } catch (classificationError) {
      console.warn('model gateway failure classification failed', safeErrorMessage(classificationError))
    }
    return generic
  }

  /**
   * EX-01: one `tool.completed` event per tool call of this Attempt (bounded), with
   * the tool name, status and a fixed Chinese failure reason. Arguments and tool
   * output never leave the session log.
   */
  private reportToolCalls(record: ExecutionRecord, evidence: SessionEvidence | undefined) {
    if (record.toolCallsReported || record.terminal) return { failed: 0, omitted: 0 }
    record.toolCallsReported = true
    const summaries = summarizeToolCalls(evidence?.toolCalls, record.bridge?.outcomes() ?? [])
    // Reconcile with the session log: calls already finished live are not emitted again;
    // calls DSH never reported live (or whose result never arrived) are filled in here.
    let omitted = 0
    for (const summary of summaries) {
      if (record.liveToolCalls.get(summary.call_id)?.completed) continue
      if (record.toolEventsEmitted >= MAX_TOOL_CALL_EVENTS) { omitted += 1; continue }
      this.emitToolCompleted(record, summary, false)
    }
    return {
      failed: summaries.filter(summary => summary.status === 'failed').length,
      omitted,
    }
  }

  private emitToolCompleted(record: ExecutionRecord, summary: ToolCallSummary, live: boolean): void {
    record.toolEventsEmitted += 1
    this.emit(record, 'tool.completed', toolCallDisplayMessage(summary), {
      ...summary,
      ...(summary.status === 'failed' ? { reason: toolFailureReason(summary.error_code) } : {}),
      ...(live ? { live: true } : {}),
    })
  }

  /**
   * EX-01 live steps from the ACP tool lifecycle DSH sends while it works: `tool_call`
   * (started) and `tool_call_update` (completed/failed), correlated by `toolCallId`.
   * Only the tool name and status leave the Worker; arguments and results never do.
   */
  private onToolCallUpdate(record: ExecutionRecord, updateType: 'tool_call' | 'tool_call_update', update: Record<string, unknown>): void {
    if (record.toolCallsReported) return
    const callId = update['toolCallId']
    if (typeof callId !== 'string' || callId.length === 0 || callId.length > 200) return
    const title = typeof update['title'] === 'string' && update['title'].length > 0 ? update['title'].slice(0, 120) : undefined
    let call = record.liveToolCalls.get(callId)
    if (!call) {
      if (record.liveToolCalls.size >= MAX_TOOL_CALL_EVENTS) return
      call = { toolName: title ?? '工具', completed: false }
      record.liveToolCalls.set(callId, call)
      if (updateType === 'tool_call') {
        this.emit(record, 'tool.started', `${call.toolName}：正在调用`, {
          call_id: callId, tool_name: call.toolName, status: 'running', live: true,
        })
      }
    }
    const status = update['status']
    if (updateType !== 'tool_call_update' || call.completed || (status !== 'completed' && status !== 'failed')) return
    if (record.toolEventsEmitted >= MAX_TOOL_CALL_EVENTS) return
    call.completed = true
    const liveStatus = status === 'failed' && isUnconfirmedMcpFailure(call.toolName, update['content'], record.cancelCause !== undefined)
      ? 'unknown' : status
    this.emitToolCompleted(record, liveToolCallSummary(
      { callId, toolName: call.toolName, status: liveStatus }, record.bridge?.outcomes() ?? [],
    ), true)
  }

  /** On a failed Attempt the tool trail helps explain why; never let it mask the failure. */
  private async reportToolCallsBestEffort(record: ExecutionRecord): Promise<void> {
    if (record.toolCallsReported || record.terminal) return
    try {
      const evidence = await readSessionEvidence(
        join(record.snapshot.attemptDirectory, 'sessions'),
        record.manifest.mcp_connections?.map(connection => connection.server_name) ?? [],
      )
      this.reportToolCalls(record, evidence)
    } catch (error) {
      console.warn('tool call summary unavailable', safeErrorMessage(error))
    }
  }

  private async finalizeMcpAudit(record: ExecutionRecord): Promise<void> {
    // 还没向模型提问：不可能有调用，也没有会话日志可读。
    if (record.promptStartMono === undefined) {
      await this.configuration.finalizeMcpInvocationAudit?.(record.manifest)
      return
    }
    const evidence = await waitForSessionEvidence(
      join(record.snapshot.attemptDirectory, 'sessions'),
      record.manifest.mcp_connections?.map(connection => connection.server_name) ?? [],
    )
    if (!evidence) {
      if (!(await endedWithoutToolCalls(join(record.snapshot.attemptDirectory, 'sessions')))) {
        throw dependencyUnavailable('DSH MCP 会话日志不可用，不能确认调用审计完整')
      }
      await this.configuration.finalizeMcpInvocationAudit?.(record.manifest)
      return
    }
    if (!this.configuration.recordMcpInvocation) throw dependencyUnavailable('MCP 调用审计服务不可用')
    await this.recordMcpInvocations(record, evidence)
    await this.configuration.finalizeMcpInvocationAudit?.(record.manifest)
  }

  private async recordMcpInvocations(record: ExecutionRecord, evidence: SessionEvidence | undefined): Promise<void> {
    if (!evidence?.mcpInvocations.length || !this.configuration.recordMcpInvocation) return
    for (const invocation of evidence.mcpInvocations) {
      if (record.auditedMcpCallIds.has(invocation.callId)) continue
      await this.configuration.recordMcpInvocation(record.manifest, invocation)
      record.auditedMcpCallIds.add(invocation.callId)
    }
  }

  /**
   * 读取网页方案 6.2：`web_fetch` 调用前的服务端复核。先复核当前授权（撤销时 Attempt 按授权失败结束），
   * 再按来源、数据防护、次数与地址判断；数据防护检测不可用时拒绝（失败即关闭）。只计放行的次数。
   */
  private async checkWebFetch(record: ExecutionRecord, url: unknown): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    await this.verifyExecutionAuthorization(record, true, 'tool')
    const detect = this.configuration.detectDataProtectionCategories
    if (!detect) return { allowed: false, reason: '数据防护检查未接入，平台不打开网页' }
    const decision = await checkWebFetch({
      url,
      manifest: record.manifest,
      searchResultUrls: this.configuration.modelGateway?.searchResultUrls?.(record.manifest.attempt_id) ?? new Set(),
      allowedSoFar: record.webFetchAllowed ?? 0,
      limit: record.webFetchLimit ?? WEB_FETCH_MAX_PER_ATTEMPT,
      detectCategories: texts => detect(record.manifest.user_context.tenant_id, texts),
    })
    if (!decision.allowed) return { allowed: false, reason: decision.reason }
    // web_fetch 可并行调用：复核期间其他调用可能已放行，计数前同步再查一次。
    // 记录缺少上限时按默认上限处理，不放开次数。
    const limit = record.webFetchLimit ?? WEB_FETCH_MAX_PER_ATTEMPT
    if ((record.webFetchAllowed ?? 0) >= limit) {
      return { allowed: false, reason: webFetchLimitReason(limit) }
    }
    record.webFetchAllowed = (record.webFetchAllowed ?? 0) + 1
    return { allowed: true }
  }

  private writeAuthorizationLog(
    record: ExecutionRecord,
    phase: AuthorizationCheckPhase,
    outcome: AuthorizationCheckLogEntry['outcome'],
    durationMs: number,
    slowMs: number,
    timeoutMs: number,
    error?: unknown,
  ): void {
    const entry = authorizationCheckLogEntry({
      level: outcome === 'recovered' ? 'info' : 'warn',
      runId: record.manifest.run_id,
      attemptId: record.manifest.attempt_id,
      phase,
      outcome,
      durationMs,
      slowMs,
      timeoutMs,
      error,
    })
    const write = this.configuration.authorizationLog ?? writeAuthorizationCheckLog
    try {
      write(entry)
    } catch {
      // 观测不能覆盖真实的授权失败或影响 Run 终态。
    }
  }

  /**
   * 取消/超时/关闭优先于授权硬超时：等一次性 cancel 信号，避免为每次周期复核累积 AbortSignal listener。
   * 底层授权 Promise 可以晚到完成，但 Run 终态不再被它阻塞。
   */
  private async waitForAuthorizationCancellation(record: ExecutionRecord): Promise<never> {
    if (record.cancelCause !== undefined) throw Object.assign(new Error('Attempt 已取消'), { authorizationCancelled: true })
    await record.authorizationCancelled
    throw Object.assign(new Error('Attempt 已取消'), { authorizationCancelled: true })
  }

  private async verifyExecutionAuthorization(
    record: ExecutionRecord,
    closeClientOnFailure = true,
    phase: AuthorizationCheckPhase = 'unknown',
  ): Promise<void> {
    if (record.terminal) throw new Error('Attempt 已结束')
    const authorize = this.configuration.authorizeExecution
    if (!authorize) return
    const timeoutMs = this.configuration.authorizationCheckTimeoutMs ?? AUTHORIZATION_CHECK_TIMEOUT_MS
    const slowMs = Math.min(this.configuration.authorizationCheckSlowMs ?? AUTHORIZATION_CHECK_SLOW_MS, timeoutMs)
    const started = performance.now()
    let settled = false
    let timer: NodeJS.Timeout | undefined
    // Promise.resolve().then 同时规范化同步 throw 与异步 reject，二者进入同一分类路径。
    const authorizePromise = Promise.resolve().then(() => authorize(record.manifest))
    // 晚到结果只作观测，绝不能改变终态；取消/超时/关闭后的晚到拒绝不进入 error/timeout 计数。
    authorizePromise.then(
      () => {
        if (settled) this.writeAuthorizationLog(record, phase, 'late_success', performance.now() - started, slowMs, timeoutMs)
      },
      error => {
        if (!settled || record.cancelCause !== undefined) return
        this.writeAuthorizationLog(record, phase, 'late_error', performance.now() - started, slowMs, timeoutMs, error)
      },
    )
    const slowTimer = setTimeout(() => {
      if (!settled) this.writeAuthorizationLog(record, phase, 'slow', performance.now() - started, slowMs, timeoutMs)
    }, slowMs)
    slowTimer.unref()
    try {
      await Promise.race([
        authorizePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('授权检查超时'), {
            code: 'AUTHORIZATION_CHECK_UNAVAILABLE',
            authorizationTimedOut: true,
          })), timeoutMs)
        }),
        this.waitForAuthorizationCancellation(record),
      ])
      settled = true
      const duration = performance.now() - started
      if (duration >= slowMs) this.writeAuthorizationLog(record, phase, 'recovered', duration, slowMs, timeoutMs)
    } catch (error) {
      settled = true
      const duration = performance.now() - started
      // 用户取消、Run 超时和服务关闭优先，不记录成授权失败。
      if (record.cancelCause !== undefined) {
        if (!record.terminal) this.finishFromCancellationCause(record)
        throw error
      }
      const denied = typeof error === 'object' && error !== null && 'code' in error && error.code === 'permission_denied'
      const timedOut = typeof error === 'object' && error !== null && 'authorizationTimedOut' in error
      const outcome = denied ? 'denied' : timedOut ? 'timeout' : 'error'
      this.writeAuthorizationLog(record, phase, outcome, duration, slowMs, timeoutMs, error)
      if (!record.terminal) {
        record.bridge?.abort()
        const code = denied ? 'AUTHORIZATION_REVOKED' : 'AUTHORIZATION_CHECK_UNAVAILABLE'
        this.finishFailed(record, code, denied ? '当前执行授权已撤销' : '当前授权检查不可用', {
          authorization_phase: phase,
          authorization_check_ms: Math.round(duration),
          authorization_slow_ms: slowMs,
          authorization_timeout_ms: timeoutMs,
          authorization_outcome: outcome,
        })
        if (closeClientOnFailure) void record.client?.close().catch(() => undefined)
        // 先让 Worker 收到答复自己结束；它卡住时由宽限后的强制关闭兜底。
        else this.stopWorker(record)
      }
      throw error
    } finally {
      settled = true
      if (timer) clearTimeout(timer)
      if (slowTimer) clearTimeout(slowTimer)
    }
    if (record.cancelCause !== undefined && !record.terminal) this.finishFromCancellationCause(record)
    if (record.terminal) throw new Error('Attempt 已结束')
  }

  /**
   * 静止保证（方案 3.7）：Attempt 结束、宿主读取 output/ 之前调用。先让工具桥不再接收命令，
   * 再等待清理结束并删除执行容器；任何一步失败都令 Attempt 失败，返回 false，调用方不再读取工作区。
   */
  private async settleExecutionContainer(record: ExecutionRecord): Promise<boolean> {
    const remoteExecution = this.configuration.remoteExecution
    if (!remoteExecution) return true
    record.bridge?.abort()
    const state = await remoteExecution.waitUntilIdle(record.manifest.attempt_id, EXECUTION_CONTAINER_SETTLE_WAIT_MS)
    let released = state === 'idle'
    if (released) {
      released = await remoteExecution.release(record.manifest.attempt_id).then(() => true, () => false)
    }
    if (released) return true
    if (!record.terminal) this.finishFailed(record, ...this.containerFailure(record, '执行容器未能静止或回收，未收集成果'))
    return false
  }

  /**
   * 方案 4.7：按回收规则清扫 Attempt 工作区（含上线前累积的历史目录）；本进程仍在执行的 Attempt 跳过。
   * 服务启动后与定期调用，只删除 `workspace/`。
   */
  async sweepAttemptWorkspaces() {
    // 每个目录检查时再看一次，清扫期间新开始的 Attempt 同样跳过。
    const isActive = (directory: string) => [...this.executions.values()]
      .some(record => !record.terminal && record.snapshot.attemptDirectory === directory)
    const retentionDays = this.configuration.platformSettings?.get('workspace.failed_retention_days')
    return sweepAttemptWorkspaces(this.configuration.runtimeRoot, {
      isActive,
      ...(retentionDays === undefined ? {} : { retentionMs: retentionDays * 24 * 60 * 60 * 1000 }),
    })
  }

  /** 执行容器不能再用时的失败码与说明：工作区远超上限（方案 4.7）单独报告，其余为静止无法恢复。 */
  private containerFailure(record: ExecutionRecord, message: string): [string, string] {
    return this.configuration.remoteExecution?.failureReason?.(record.manifest.attempt_id) === 'workspace_limit'
      ? ['EXECUTION_WORKSPACE_LIMIT', `工作区超出 ${formatBytes(WORKSPACE_LIMITS.failBytes)}，任务已停止`]
      : ['EXECUTION_CONTAINER_UNRECOVERABLE', message]
  }

  /** 读取工作区前确认执行容器空闲；不空闲则拒绝（静止无法恢复时 Attempt 失败）。 */
  private async assertExecutionContainerIdle(record: ExecutionRecord): Promise<void> {
    const remoteExecution = this.configuration.remoteExecution
    if (!remoteExecution) return
    const state = await remoteExecution.waitUntilIdle(record.manifest.attempt_id, EXECUTION_CONTAINER_SETTLE_WAIT_MS)
    if (state === 'idle') return
    if (state === 'failed' && !record.terminal) {
      record.bridge?.abort()
      this.finishFailed(record, ...this.containerFailure(record, '执行容器无法恢复静止，任务已停止'))
      void record.client?.close().catch(() => undefined)
    }
    throw stateConflict('执行容器尚未静止，不能读取工作区')
  }

  /**
   * 静止保证（方案 3.7、4.1）：等待本 Attempt 执行容器内的命令及其后的静止确认结束。
   * 超时只拒绝本次工具调用；静止无法恢复时 Attempt 立即失败，不再执行任何工具。
   */
  private async awaitExecutionContainerIdle(
    record: ExecutionRecord,
    remoteExecution: NonNullable<DshAcpRuntimeAdapterConfiguration['remoteExecution']>,
  ): Promise<void> {
    const state = await remoteExecution.waitUntilIdle(record.manifest.attempt_id, EXECUTION_CONTAINER_IDLE_WAIT_MS)
    if (state === 'idle') return
    if (state === 'failed') {
      if (!record.terminal) {
        record.bridge?.abort()
        this.finishFailed(record, ...this.containerFailure(record, '执行容器无法恢复静止，任务已停止'))
        void record.client?.close().catch(() => undefined)
      }
      throw Object.assign(new Error('执行容器无法恢复静止'), { code: 'permission_denied' })
    }
    throw Object.assign(new Error('执行容器仍在清理，本次工具调用未执行'), { code: 'execution_container_busy' })
  }

  /** A non-overlapping lifecycle check; it never runs an Agent or retries a tool. */
  private scheduleAuthorizationCheck(record: ExecutionRecord): void {
    if (!this.configuration.authorizeExecution || record.terminal) return
    record.authorizationTimer = setTimeout(() => {
      void this.verifyExecutionAuthorization(record, true, 'scheduled').catch(() => undefined).finally(() => {
        if (!record.terminal) this.scheduleAuthorizationCheck(record)
      })
    }, 2000)
    record.authorizationTimer.unref()
  }

  private onSessionUpdate(record: ExecutionRecord, notification: AcpSessionUpdate): void {
    if (record.terminal || notification.sessionId !== record.acpSessionId) return
    const updateType = notification.update['sessionUpdate']
    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      this.onToolCallUpdate(record, updateType, notification.update)
      return
    }
    const content = notification.update['content']
    if (updateType !== 'agent_message_chunk' || !isRecord(content) || content['type'] !== 'text') return
    const text = content['text']
    if (typeof text !== 'string' || text.length === 0) return
    if (record.firstOutputMs === undefined && record.promptStartMono !== undefined) {
      record.firstOutputMs = performance.now() - record.promptStartMono
    }

    const remaining = record.manifest.limits.max_output_bytes - Buffer.byteLength(record.assistantText)
    if (remaining <= 0) {
      record.outputTruncated = true
      return
    }
    const bounded = truncateUtf8(text, remaining)
    if (bounded.length < text.length) record.outputTruncated = true
    record.assistantText += bounded
    if (bounded.length > 0) this.emit(record, 'assistant.delta', bounded, { committed_block: true })
  }

  private async onPermissionRequest(
    record: ExecutionRecord,
    request: AcpPermissionRequest,
  ): Promise<{ outcome: Record<string, unknown> }> {
    record.permissionRequested = true
    // A queued/long-running Attempt may lose either its human disclosure
    // ceiling or Agent Principal grant between periodic checks. Recheck at
    // the exact permission boundary before allowing any proposed action.
    try {
      // Let ACP receive a cancelled response before its client is closed.
      // The execution loop closes the client after the prompt settles.
      await this.verifyExecutionAuthorization(record, false, 'permission')
    } catch {
      return { outcome: { outcome: 'cancelled' } }
    }
    if (record.cancelCause !== undefined) return { outcome: { outcome: 'cancelled' } }
    const toolCallId = typeof request.toolCall?.['toolCallId'] === 'string'
      ? request.toolCall['toolCallId']
      : null
    const logged = await readPermissionApprovalContext(record, toolCallId)
    const toolName = logged?.toolName ?? await resolvePermissionToolName(record, request, toolCallId)
    const parameterDigest = logged?.parameterDigest ?? permissionParameterDigest(request)
    const requestArguments = permissionParameters(request)
    const actionArguments = logged?.arguments ?? requestArguments
    const requestDigestMatches = requestArguments === null
      || createHash('sha256').update(canonicalJson(requestArguments)).digest('hex') === parameterDigest
    if (record.manifest.permission_policy.approval_mode !== 'never'
      && (!actionArguments || !requestDigestMatches
        || createHash('sha256').update(canonicalJson(actionArguments)).digest('hex') !== parameterDigest)) {
      this.emit(record, 'approval.required', 'DSH 请求一次性工具权限', {
        tool_name: toolName, tool_call_id: toolCallId, parameter_evidence: 'unavailable_or_mismatched',
      })
      this.emit(record, 'approval.resolved', '缺少可验证的动作参数，权限请求已安全拒绝', {
        decision: 'cancelled', tool_name: toolName, tool_call_id: toolCallId,
      })
      return { outcome: { outcome: 'cancelled' } }
    }
    const stableToolCallId = toolCallId ?? `permission-${parameterDigest.slice(0, 16)}`
    const resourceRef = logged?.resourceRef ?? permissionResourceRef(request, toolName)
    const dataVersion = logged?.dataVersion ?? permissionDataVersion(request, record.manifest)
    const context: DurablePermissionContext | null = record.manifest.permission_policy.approval_mode === 'never'
      ? null
      : {
          toolName,
          toolCallId: stableToolCallId,
          parameterDigest,
          resourceRef,
          dataVersion,
          checkpointState: await (async () => {
            // 静止保证（方案 3.7）：检查点要读取 output/，执行容器必须已经静止。
            await this.assertExecutionContainerIdle(record)
            return captureResumeCheckpointContext(record, actionArguments ?? {}, toolCallId)
          })(),
        }
    // F-01：发布试运行没有审批人，也不能产生外部效果。生产中需要人工审批的动作在试运行中
    // 直接拒绝（trial_only），不创建持久化审批等待；无需审批的动作与生产一致自动放行。
    const trialOnly = context !== null && record.manifest.purpose === 'agent-release-trial'
    const decision = context === null
      ? 'allow_once'
      : trialOnly
        ? 'reject_once'
        : await this.configuration.permissionDecision?.(request, record.manifest, context) ?? 'reject_once'
    if (typeof decision === 'object' && decision.decision === 'wait') {
      if (!context) throw stateConflict('无需审批的工具调用不能进入持久化等待')
      record.durableWait = decision
      this.emit(record, 'approval.required', '操作等待人工审批，当前 Worker 已释放', {
        approval_id: decision.approvalId,
        checkpoint_id: decision.checkpointId,
        checkpoint_digest: decision.checkpointDigest,
        expires_at: decision.expiresAt,
        tool_name: toolName,
        tool_call_id: stableToolCallId,
        parameter_digest: parameterDigest,
        resource_ref: resourceRef,
        data_version: dataVersion,
      })
      queueMicrotask(() => { void record.client?.cancel(record.acpSessionId ?? '').catch(() => undefined) })
      return { outcome: { outcome: 'cancelled' } }
    }
    this.emit(record, 'approval.required', 'DSH 请求一次性工具权限', {
      option_kinds: request.options?.map(option => option.kind).filter(Boolean) ?? [],
      tool_name: toolName,
      tool_call_id: toolCallId,
      parameter_digest: parameterDigest,
      resource_ref: resourceRef,
      data_version: dataVersion,
    })
    const desiredKind = decision
    const option = request.options?.find(candidate => candidate.kind === desiredKind)
    if (option?.optionId === undefined) {
      this.emit(record, 'approval.resolved', '权限请求已安全拒绝', {
        decision: 'cancelled', tool_name: toolName, tool_call_id: toolCallId,
      })
      return { outcome: { outcome: 'cancelled' } }
    }
    this.emit(record, 'approval.resolved', decision === 'allow_once' ? '已允许本次操作'
      : trialOnly ? '发布试运行不执行需审批的操作（trial_only），未产生外部效果' : '已拒绝本次操作', {
      decision,
      tool_name: toolName,
      tool_call_id: toolCallId,
    })
    return { outcome: { outcome: 'selected', optionId: option.optionId } }
  }

  private armDeadline(record: ExecutionRecord, phase: 'setup' | 'execution', timeoutMs: number): void {
    if (record.timeout !== undefined) clearTimeout(record.timeout)
    record.timeoutPhase = phase
    record.timeoutLimitMs = timeoutMs
    record.timeout = setTimeout(() => {
      this.timeout(record)
    }, timeoutMs)
  }

  private timeout(record: ExecutionRecord): void {
    if (record.terminal || record.cancelCause !== undefined) return
    record.bridge?.abort()
    record.cancelCause = 'timeout'
    record.resolveAuthorizationCancelled()
    const timeoutPhase = record.timeoutPhase ?? 'execution'
    // 周报/排障直接可读：阶段、配置上限与实际耗时（不含错误正文或用户内容）。
    console.warn(JSON.stringify({
      event: 'run.timeout',
      at: new Date().toISOString(),
      run_id: record.manifest.run_id,
      attempt_id: record.manifest.attempt_id,
      timeout_phase: timeoutPhase,
      timeout_ms: record.timeoutLimitMs ?? null,
      elapsed_ms: Math.round(performance.now() - record.acceptedMono),
    }))
    this.setStatus(record, 'cancel_requested')
    this.emit(
      record,
      'run.cancel_requested',
      record.timeoutPhase === 'setup' ? 'Worker 启动超时，正在终止' : '任务执行超时，正在终止',
      { reason: 'timeout', timeout_phase: record.timeoutPhase ?? 'execution' },
    )
    this.stopWorker(record)
  }

  /**
   * 通知 Worker 取消（还在启动时没有会话可取消），宽限后强制关闭。
   * - 不等通知写完：Worker 不再读取时写不进去，会拖住调用方和其他任务。
   * - 任务已是终态也要关闭：授权复核会先写入终态，Worker 却可能仍在启动或已经卡住。
   */
  private stopWorker(record: ExecutionRecord): void {
    const { client, acpSessionId } = record
    if (client === undefined) return
    if (acpSessionId !== undefined) void client.cancel(acpSessionId).catch(() => undefined)
    setTimeout(() => { void client.close().catch(() => undefined) }, this.configuration.shutdownGraceMs ?? 3000).unref()
  }

  private finishCancelled(record: ExecutionRecord): void {
    if (record.terminal) return
    this.setStatus(record, 'cancelled')
    this.emit(record, 'run.cancelled', '任务已取消', { cause: record.cancelCause ?? 'user' })
    this.finish(record)
  }

  private finishWaiting(record: ExecutionRecord): void {
    if (record.terminal || !record.durableWait) return
    this.setStatus(record, 'waiting')
    this.emit(record, 'run.waiting', '任务已进入持久化等待，审批后将创建新的 Attempt', {
      approval_id: record.durableWait.approvalId,
      checkpoint_id: record.durableWait.checkpointId,
      checkpoint_digest: record.durableWait.checkpointDigest,
      expires_at: record.durableWait.expiresAt,
      worker_released: true,
    })
    this.finish(record)
  }

  private finishFromCancellationCause(record: ExecutionRecord): void {
    // 终态写入后 Worker 才被关闭时会再次走到这里：部分回答不能重复写入。
    if (record.terminal) return
    if (record.cancelCause === 'timeout') {
      this.commitInterruptedOutput(record, 'timeout')
      this.finishFailed(record, 'RUN_TIMEOUT', 'Runtime execution timed out')
    } else if (record.cancelCause === 'shutdown') {
      this.commitInterruptedOutput(record, 'shutdown')
      this.finishFailed(record, 'SERVICE_SHUTDOWN', 'Runtime stopped while the Attempt was active')
    } else {
      this.finishCancelled(record)
    }
  }

  /**
   * Persists whatever the Worker already produced before an interruption, so a
   * timed-out Attempt keeps its partial answer instead of reporting only a
   * bare failure. The stored message carries an explicit interruption marker;
   * a later retry receives it as ordinary conversation history (context
   * continuation — this is not a checkpoint resume of the old Attempt).
   */
  private commitInterruptedOutput(record: ExecutionRecord, cause: 'timeout' | 'shutdown'): void {
    const text = record.assistantText.trimEnd()
    if (text.length === 0) return
    const note = cause === 'timeout' ? '本轮回答因执行超时中断，以上为已生成内容。' : '本轮回答因服务中断终止，以上为已生成内容。'
    this.emit(record, 'assistant.completed', `${text}\n\n---\n*${note}*`, {
      committed: true,
      interrupted: cause,
      ...(record.outputTruncated ? { output_truncated: true } : {}),
    })
  }

  private finishFailed(record: ExecutionRecord, code: string, message: string, extra: Record<string, unknown> = {}): void {
    if (record.terminal) return
    record.snapshot.errorCode = code
    record.snapshot.errorMessage = message
    this.setStatus(record, 'failed')
    this.emit(record, 'run.failed', '任务执行失败', {
      error_code: code,
      reason: message,
      elapsed_ms: Math.round(performance.now() - record.acceptedMono),
      timeout_seconds: record.manifest.limits.timeout_seconds,
      ...extra,
      ...(record.cancelCause === 'timeout' ? { timeout_phase: record.timeoutPhase ?? 'execution' } : {}),
      ...(record.firstOutputMs === undefined ? {} : { first_output_ms: Math.round(record.firstOutputMs) }),
      ...(record.outputTruncated ? { output_truncated: true } : {}),
    })
    this.finish(record)
  }

  private finish(record: ExecutionRecord): void {
    if (record.terminal) return
    record.terminal = true
    record.snapshot.endedAt = this.now()
    record.resolveDone(structuredClone(record.snapshot))
  }

  private emit(
    record: ExecutionRecord,
    eventType: RuntimeEvent['event_type'],
    displayMessage: string | null,
    safeMetadata: Record<string, unknown>,
  ): void {
    const event: RuntimeEvent = {
      event_id: randomUUID(),
      run_id: record.manifest.run_id,
      attempt_id: record.manifest.attempt_id,
      sequence: record.events.length + 1,
      event_type: eventType,
      occurred_at: this.now(),
      display_message: displayMessage,
      safe_metadata: sanitizeSafeMetadata(safeMetadata) as Record<string, unknown>,
      trace_id: record.manifest.trace_id ?? record.manifest.run_id,
      parent_event_id: record.events.at(-1)?.event_id ?? null,
    }
    record.events.push(event)
    for (const listener of record.listeners) listener(structuredClone(event))
  }

  private emitDiagnostic(record: ExecutionRecord, message: string): void {
    if (message.length === 0) return
    // Diagnostics are intentionally not exposed as a Run Event. They may contain
    // filesystem paths or provider details and belong in a redacted operator log.
    // EL8：只按白名单规则记下规则名与允许提取的值；收尾后（进程退出时）到达的输出同样比对。
    collectDiagnosticMatches(record.diagnosticMatches, message)
  }

  /** EL8：失败收尾后交出结构化失败信息（进程已关闭、诊断输出已读完）；记录失败不影响运行。 */
  private reportAttemptFailure(record: ExecutionRecord): void {
    const report = this.configuration.onAttemptFailed
    const errorCode = record.snapshot.errorCode
    // 授权撤销与服务停机不是 DSH 的失败；停机时数据库也可能正在关闭。
    if (!report || record.snapshot.status !== 'failed' || !errorCode || errorCode === 'AUTHORIZATION_REVOKED' || errorCode === 'SERVICE_SHUTDOWN') return
    const failure: RuntimeAttemptFailure = {
      manifest: record.manifest,
      errorCode,
      rpcCode: record.failureDetail?.rpcCode ?? null,
      category: record.failureDetail?.category ?? null,
      exitCode: record.failureDetail?.exitCode ?? null,
      exitSignal: record.failureDetail?.exitSignal ?? null,
      rules: record.diagnosticMatches.map(match => ({ ...match })),
    }
    try {
      void Promise.resolve(report(failure)).catch((error: unknown) => {
        console.warn('runtime failure record failed', safeErrorMessage(error))
      })
    } catch (error) {
      console.warn('runtime failure record failed', safeErrorMessage(error))
    }
  }

  private setStatus(record: ExecutionRecord, status: RuntimeRunStatus): void {
    record.snapshot.status = status
  }

  private now(): string {
    return (this.configuration.now?.() ?? new Date()).toISOString()
  }
}

function dshSchedulingOf(contract: object): Pick<RuntimeToolDescriptor, 'dshScheduling'> {
  const scheduling = (contract as Record<string, unknown>)['dshScheduling']
  return scheduling === 'parallel' || scheduling === 'exclusive' ? { dshScheduling: scheduling } : {}
}

function isRuntimeToolContract(value: unknown): value is {
  outputSchema: Record<string, unknown>
  outputValidation: RuntimeToolDescriptor['outputValidation']
  effect: RuntimeToolDescriptor['effect']
  retryPolicy: RuntimeToolDescriptor['retryPolicy']
  concurrencyPolicy: RuntimeToolDescriptor['concurrencyPolicy']
  completionSemantics: RuntimeToolDescriptor['completionSemantics']
  timeoutSeconds: number
} {
  return isRecord(value)
    && isRecord(value['outputSchema'])
    && ['runtime', 'platform', 'unavailable'].includes(String(value['outputValidation']))
    && ['read', 'write'].includes(String(value['effect']))
    && ['safe', 'never', 'verify-first'].includes(String(value['retryPolicy']))
    && ['concurrent', 'serialized'].includes(String(value['concurrencyPolicy']))
    && ['completed', 'accepted'].includes(String(value['completionSemantics']))
    && Number.isInteger(value['timeoutSeconds']) && Number(value['timeoutSeconds']) > 0 && Number(value['timeoutSeconds']) <= 600
}

/**
 * EX-00: resident memory and accumulated CPU time of a live Worker process, read
 * with `ps` (macOS and Linux). Null when the process is gone or `ps` is unavailable;
 * callers report the value as missing rather than zero.
 */
export async function sampleWorkerResources(pid: number | undefined): Promise<{ rssKb: number; cpuMs: number } | null> {
  if (!pid) return null
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { timeout: 1000 })
    const [rss, time] = stdout.trim().split(/\s+/)
    const rssKb = Number(rss)
    const cpuMs = parsePsTime(time ?? '')
    return Number.isFinite(rssKb) && cpuMs !== null ? { rssKb, cpuMs } : null
  } catch {
    return null
  }
}

/** `ps` time: [[dd-]hh:]mm:ss[.fraction]. */
export function parsePsTime(value: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim())
  if (!match) return null
  const [, days, hours, minutes, seconds] = match
  return Math.round(((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60_000 + Number(seconds) * 1000)
}

export function permissionParameterDigest(request: AcpPermissionRequest): string {
  return createHash('sha256').update(canonicalJson(permissionParameters(request) ?? {})).digest('hex')
}

function permissionParameters(request: AcpPermissionRequest): Record<string, unknown> | null {
  const toolCall = request.toolCall ?? {}
  for (const key of ['rawInput', 'input', 'arguments', 'args']) {
    if (!Object.hasOwn(toolCall, key)) continue
    const value = toolCall[key]
    return isRecord(value) ? jsonClone(value) as Record<string, unknown> : null
  }
  return null
}

async function captureResumeCheckpointContext(
  record: ExecutionRecord,
  actionArguments: Record<string, unknown>,
  pendingCallId: string | null,
): Promise<RuntimeResumeCheckpointContext> {
  const previous = record.manifest.resume?.checkpoint_context
  const currentResults = await readCompletedToolResults(
    join(record.snapshot.attemptDirectory, 'sessions'),
    pendingCallId,
  )
  const completedByCall = new Map(
    [...(previous?.completed_tool_results ?? []), ...currentResults]
      .map(result => [result.call_id, result] as const),
  )
  const completedToolResults = [...completedByCall.values()]
  if (completedToolResults.length > 50
    || Buffer.byteLength(canonicalJson(completedToolResults)) > 256 * 1024) {
    throw invalidRequest('累计工具结果超过安全恢复上限，无法创建持久化检查点')
  }
  const assistantOutput = [previous?.assistant_output, record.assistantText].filter(Boolean).join('\n')
  if (Buffer.byteLength(assistantOutput) > 64 * 1024) {
    throw invalidRequest('累计未提交回答超过安全恢复上限，无法创建持久化检查点')
  }
  return {
    pending_action: { arguments: jsonClone(actionArguments) as Record<string, unknown> },
    completed_tool_results: completedToolResults,
    workspace_files: await readCheckpointWorkspaceFiles(join(record.snapshot.attemptDirectory, 'workspace', 'output'), join(record.snapshot.attemptDirectory, 'workspace')),
    assistant_output: assistantOutput,
  }
}

async function readCompletedToolResults(
  sessionRoot: string,
  pendingCallId: string | null,
): Promise<RuntimeResumeCheckpointContext['completed_tool_results']> {
  const calls = new Map<string, { toolName: string; parameterDigest: string }>()
  const completed: RuntimeResumeCheckpointContext['completed_tool_results'] = []
  let totalBytes = 0
  for (const path of await findSessionLogs(sessionRoot)) {
    const content = await readFile(path, 'utf8')
    for (const line of content.split('\n')) {
      if (!line) continue
      const event = JSON.parse(line) as unknown
      if (!isRecord(event) || typeof event['type'] !== 'string') continue
      const data = isRecord(event['data']) ? event['data'] : undefined
      if (event['type'] === 'tool/call' && data) {
        const callId = typeof data['callId'] === 'string' ? data['callId'] : ''
        const toolName = typeof data['name'] === 'string' ? data['name'] : ''
        if (!callId || !toolName) continue
        const args = typeof data['arguments'] === 'string'
          ? parseJsonOrString(data['arguments'])
          : jsonClone(data['arguments'] ?? {})
        calls.set(callId, {
          toolName,
          parameterDigest: createHash('sha256').update(canonicalJson(args)).digest('hex'),
        })
      }
      if (event['type'] !== 'tool/result' || !data) continue
      const result = readToolResult(data)
      if (!result || result.callId === pendingCallId) continue
      const call = calls.get(result.callId)
      if (!call) continue
      const item = {
        call_id: result.callId,
        tool_name: call.toolName,
        parameter_digest: call.parameterDigest,
        result: jsonClone(data),
      }
      totalBytes += Buffer.byteLength(canonicalJson(item))
      if (completed.length >= 50 || totalBytes > 256 * 1024) {
        throw invalidRequest('等待审批前的工具结果超过安全恢复上限，无法创建持久化检查点')
      }
      completed.push(item)
    }
  }
  return completed
}

export async function readCheckpointWorkspaceFiles(
  outputRoot: string,
  workspaceRoot: string,
): Promise<RuntimeResumeCheckpointContext['workspace_files']> {
  const result: RuntimeResumeCheckpointContext['workspace_files'] = []
  // 执行隔离 1c：output/ 本身可能被容器内代码换成指向宿主目录的链接。子目录与文件仍由下面逐项按类型检查。
  if (!(await assertRealWorkspaceDirectory(workspaceRoot, outputRoot))) return result
  let totalBytes = 0
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(path)
        continue
      }
      if (!entry.isFile()) throw new Error('输出目录包含无法安全恢复的非普通文件')
      const bytes = await readFile(path)
      const content = bytes.toString('utf8')
      if (!Buffer.from(content, 'utf8').equals(bytes)) throw new Error('输出目录包含无法安全恢复的非文本文件')
      totalBytes += bytes.length
      if (result.length >= 64 || totalBytes > 1024 * 1024) {
        throw invalidRequest('等待审批前的输出文件超过安全恢复上限，无法创建持久化检查点')
      }
      result.push({
        path: `output/${relative(outputRoot, path).split('\\').join('/')}`,
        content,
        sha256: createHash('sha256').update(content).digest('hex'),
      })
      if (!isSafeResumeWorkspacePath(result.at(-1)!.path)) {
        throw new Error('输出目录包含无法安全恢复的文件路径')
      }
    }
  }
  await visit(outputRoot)
  return result.sort((left, right) => left.path.localeCompare(right.path))
}

function parseJsonOrString(value: string): unknown {
  try { return JSON.parse(value) as unknown } catch { return value }
}

function jsonClone(value: unknown): unknown {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value)) as unknown
}

function permissionResourceRef(request: AcpPermissionRequest, toolName: string): string {
  const toolCall = request.toolCall ?? {}
  for (const key of ['resource', 'resourceRef', 'resource_id', 'target']) {
    const value = toolCall[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 500)
  }
  return `tool:${toolName}`
}

function permissionDataVersion(request: AcpPermissionRequest, manifest: RuntimeManifest): string {
  const toolCall = request.toolCall ?? {}
  for (const key of ['dataVersion', 'data_version', 'etag', 'revision']) {
    const value = toolCall[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200)
  }
  return manifest.resume?.data_version ?? `attempt:${manifest.attempt_id}`
}

async function resolvePermissionToolName(
  record: ExecutionRecord,
  request: AcpPermissionRequest,
  toolCallId: string | null,
): Promise<string> {
  const manifestToolIds = new Set(record.manifest.tools.map(tool => tool.id))
  if (toolCallId !== null) {
    try {
      const approvalLog = await readFile(join(record.snapshot.attemptDirectory, 'tool-approval-requests.jsonl'), 'utf8')
      const entries = approvalLog.trim().split('\n').reverse()
      for (const entry of entries) {
        const parsed = JSON.parse(entry) as unknown
        if (!isRecord(parsed) || parsed['call_id'] !== toolCallId) continue
        const toolName = parsed['tool_name']
        if (typeof toolName === 'string' && manifestToolIds.has(toolName)) return toolName
      }
    } catch {
      // Sandbox-only permission requests have no policy log entry. Continue
      // with protocol metadata and the single-tool manifest fallback.
    }
  }

  for (const candidate of [request.toolCall?.['name'], request.toolCall?.['title']]) {
    if (typeof candidate !== 'string') continue
    const exactId = record.manifest.tools.find(tool =>
      tool.id === candidate || `${tool.id}@${tool.version}` === candidate,
    )?.id
    if (exactId) return exactId
  }
  return record.manifest.tools.length === 1 ? record.manifest.tools[0]!.id : 'dsh-runtime-tool'
}

async function readPermissionApprovalContext(
  record: ExecutionRecord,
  toolCallId: string | null,
): Promise<{ toolName: string; arguments: Record<string, unknown>; parameterDigest: string; resourceRef: string; dataVersion: string } | null> {
  if (toolCallId === null) return null
  try {
    const approvalLog = await readFile(join(record.snapshot.attemptDirectory, 'tool-approval-requests.jsonl'), 'utf8')
    for (const entry of approvalLog.trim().split('\n').reverse()) {
      const parsed = JSON.parse(entry) as unknown
      if (!isRecord(parsed) || parsed['call_id'] !== toolCallId) continue
      if (typeof parsed['tool_name'] !== 'string'
        || !isManifestToolName(record.manifest, parsed['tool_name'])
        || !isRecord(parsed['arguments'])
        || typeof parsed['parameter_digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(parsed['parameter_digest'])
        || typeof parsed['resource_ref'] !== 'string' || !parsed['resource_ref']
        || typeof parsed['data_version'] !== 'string' || !parsed['data_version']) return null
      const argumentsCopy = jsonClone(parsed['arguments']) as Record<string, unknown>
      if (createHash('sha256').update(canonicalJson(argumentsCopy)).digest('hex') !== parsed['parameter_digest']) return null
      return {
        toolName: parsed['tool_name'], arguments: argumentsCopy, parameterDigest: parsed['parameter_digest'],
        resourceRef: parsed['resource_ref'], dataVersion: parsed['data_version'],
      }
    }
  } catch {
    return null
  }
  return null
}

function isManifestToolName(manifest: RuntimeManifest, toolName: string): boolean {
  if (manifest.tools.some(tool => tool.id === toolName)) return true
  return (manifest.mcp_connections ?? []).some(connection => toolName.startsWith(`mcp__${connection.server_name}__`))
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character)
    if (bytes + characterBytes > maxBytes) break
    result += character
    bytes += characterBytes
  }
  return result
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactSensitiveText(message).slice(0, 1000)
}

/** EL8：从 DSH 的失败中取结构化字段；不取失败消息。 */
export function runtimeFailureDetail(error: unknown): NonNullable<ExecutionRecord['failureDetail']> {
  if (!(error instanceof AcpProtocolError)) return { rpcCode: null, category: null, exitCode: null, exitSignal: null }
  const category = isRecord(error.data) ? error.data['category'] : undefined
  return {
    rpcCode: Number.isInteger(error.rpcCode) ? error.rpcCode! : null,
    category: typeof category === 'string' && /^[a-z_]{1,40}$/.test(category) ? category : null,
    exitCode: Number.isInteger(error.exitCode) ? error.exitCode! : null,
    exitSignal: typeof error.exitSignal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(error.exitSignal) ? error.exitSignal : null,
  }
}

export function classifyRuntimeFailure(error: unknown): { code: string; message: string } {
  const message = safeErrorMessage(error)
  const category = error instanceof AcpProtocolError && isRecord(error.data)
    ? error.data['category']
    : undefined
  if (category === 'model' || /model (?:invocation|request|provider).*(?:failed|unavailable)/i.test(message)) {
    return { code: 'MODEL_INVOCATION_FAILED', message }
  }
  if (category === 'tool_timeout' || /tool .*(?:timed out|timeout)/i.test(message)) {
    return { code: 'TOOL_TIMEOUT', message }
  }
  if (category === 'network' || /network .*(?:unavailable|disconnected|failed)/i.test(message)) {
    return { code: 'NETWORK_UNAVAILABLE', message }
  }
  if (/ACP process exited unexpectedly/i.test(message)) {
    return { code: 'RUNTIME_WORKER_CRASH', message }
  }
  return { code: 'RUNTIME_EXECUTION_FAILED', message }
}

interface SessionEvidence {
  inputTokens: number | null
  outputTokens: number | null
  toolCallCount: number
  toolResultCount: number
  mcpInvocations: McpInvocationEvidence[]
  /** Tool calls in log order, bounded; status from the matching tool/result. */
  toolCalls: ToolCallObservation[]
}

const MAX_OBSERVED_TOOL_CALLS = 200

async function waitForSessionEvidence(root: string, mcpServerNames: string[]): Promise<SessionEvidence | undefined> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const evidence = await readSessionEvidence(root, mcpServerNames)
    if (evidence) return evidence
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return undefined
}

/** 日志写完整（每个会话的最后一轮都已结束）且没有任何工具调用，例如模型第一次回复没写完就被停机打断。 */
async function endedWithoutToolCalls(root: string): Promise<boolean> {
  const paths = await findSessionLogs(root)
  for (const path of paths) {
    const types = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => {
      const event = JSON.parse(line) as unknown
      return isRecord(event) ? event['type'] : undefined
    })
    if (types.includes('tool/call') || types.findLast(type => type === 'turn/start' || type === 'turn/end') !== 'turn/end') return false
  }
  return paths.length > 0
}

export async function readSessionEvidence(root: string, mcpServerNames: string[]): Promise<SessionEvidence | undefined> {
  const paths = await findSessionLogs(root)
  let inputTokens = 0
  let outputTokens = 0
  let usageFound = false
  let toolCallCount = 0
  let toolResultCount = 0
  const mcpCalls = new Map<string, { name: string; parameterDigest: string }>()
  const toolResults = new Map<string, 'success' | 'failed' | 'unknown'>()
  const observedCalls: Array<{ callId: string; toolName: string }> = []
  for (const path of paths) {
    const content = await readFile(path, 'utf8')
    // 中断时的错误只说明响应没回来，不能说明外部动作没发生；只针对中断所在步的 MCP 调用。
    let failedInTurn: Array<{ callId: string; step: number | undefined }> = []
    let currentStep: number | undefined
    for (const line of content.split('\n')) {
      if (!line) continue
      const event = JSON.parse(line) as unknown
      if (!isRecord(event) || typeof event['type'] !== 'string') continue
      if (event['type'] === 'turn/end') {
        if (isAbortedTurnEnd(event['data'])) markInterruptedCalls(toolResults, failedInTurn, currentStep)
        failedInTurn = []
      }
      if (isRecord(event['data']) && typeof event['data']['step'] === 'number') currentStep = event['data']['step']
      if (event['type'] === 'tool/call') {
        toolCallCount += 1
        const data = isRecord(event['data']) ? event['data'] : undefined
        const callId = typeof data?.['callId'] === 'string' ? data['callId'] : ''
        const name = typeof data?.['name'] === 'string' ? data['name'] : ''
        if (callId && name && observedCalls.length < MAX_OBSERVED_TOOL_CALLS) observedCalls.push({ callId, toolName: name })
        if (callId && name.startsWith('mcp__')) {
          const parameters = typeof data?.['arguments'] === 'string' ? data['arguments'] : JSON.stringify(data?.['arguments'] ?? {})
          mcpCalls.set(callId, { name, parameterDigest: createHash('sha256').update(parameters).digest('hex') })
        }
      }
      if (event['type'] === 'tool/result') {
        toolResultCount += 1
        const result = readToolResult(event['data'])
        if (result) {
          const outcome = toolResultOutcome(result)
          toolResults.set(result.callId, outcome)
          if (outcome === 'failed' && !result.notDispatched && mcpCalls.has(result.callId)) {
            failedInTurn.push({ callId: result.callId, step: currentStep })
          }
        }
      }
      if (event['type'] !== 'assistant/message' || !isRecord(event['data'])) continue
      const usage = event['data']['usage']
      if (!isRecord(usage) || typeof usage['inputTokens'] !== 'number' || typeof usage['outputTokens'] !== 'number') continue
      usageFound = true
      inputTokens += usage['inputTokens']
      outputTokens += usage['outputTokens']
    }
    // 文件结束仍未闭合的轮次视同中断（Worker 被强制关闭时 turn/end 可能来不及写入）。
    markInterruptedCalls(toolResults, failedInTurn, currentStep)
  }
  const mcpInvocations = [...mcpCalls].flatMap(([callId, call]) => {
    const parsed = parseMcpPublicToolName(call.name, mcpServerNames)
    if (!parsed) return []
    return [{
      serverName: parsed.serverName,
      callId,
      capabilityName: parsed.capabilityName,
      parameterDigest: call.parameterDigest,
      result: toolResults.get(callId) ?? 'unknown',
    } satisfies McpInvocationEvidence]
  })
  return usageFound || toolCallCount > 0 ? {
    inputTokens: usageFound ? inputTokens : null,
    outputTokens: usageFound ? outputTokens : null,
    toolCallCount,
    toolResultCount,
    mcpInvocations,
    toolCalls: observedCalls.map(call => {
      const result = toolResults.get(call.callId)
      return { ...call, status: result === undefined || result === 'unknown' ? 'unknown' : result === 'failed' ? 'failed' : 'succeeded' }
    }),
  } : undefined
}

function isAbortedTurnEnd(value: unknown): boolean {
  return isRecord(value) && isRecord(value['reason']) && value['reason']['kind'] === 'aborted'
}

/** MCP SDK 的 RequestTimeout：请求已发出但响应没有回来，超时和取消都走这个错误。 */
const MCP_NO_RESPONSE_ERROR = /MCP error -32001\b/

/** 实时步骤与审计同一口径：中断或没等到响应的 MCP 调用，不能显示为“调用失败”。未派发的调用确定没有执行。 */
export function isUnconfirmedMcpFailure(toolName: string, content: unknown, interrupted: boolean): boolean {
  if (!toolName.startsWith('mcp__')) return false
  const text = JSON.stringify(content ?? '')
  if (text.includes('aborted before dispatch')) return false
  return interrupted || MCP_NO_RESPONSE_ERROR.test(text)
}

function toolResultOutcome(result: { failed: boolean; notDispatched: boolean; text: string }): 'success' | 'failed' | 'unknown' {
  if (!result.failed) return 'success'
  if (result.notDispatched) return 'failed'
  return MCP_NO_RESPONSE_ERROR.test(result.text) ? 'unknown' : 'failed'
}

function markInterruptedCalls(
  toolResults: Map<string, 'success' | 'failed' | 'unknown'>,
  failed: ReadonlyArray<{ callId: string; step: number | undefined }>,
  currentStep: number | undefined,
): void {
  for (const call of failed) if (call.step === currentStep) toolResults.set(call.callId, 'unknown')
}

function toolResultText(block: Record<string, unknown>): string {
  if (!Array.isArray(block['content'])) return ''
  return block['content'].flatMap(item => isRecord(item) && typeof item['text'] === 'string' ? [item['text']] : []).join('\n')
}

function readToolResult(value: unknown): { callId: string; failed: boolean; notDispatched: boolean; text: string } | undefined {
  if (!isRecord(value)) return undefined
  const notDispatched = isRecord(value['error']) && value['error']['code'] === 'ABORTED_BEFORE_DISPATCH'
  if (typeof value['callId'] === 'string') return { callId: value['callId'], failed: value['isError'] === true, notDispatched, text: '' }
  const message = isRecord(value['message']) ? value['message'] : undefined
  const content = Array.isArray(message?.['content']) ? message['content'] : []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'tool-result' && typeof block['toolCallId'] === 'string') {
      return { callId: block['toolCallId'], failed: block['isError'] === true, notDispatched, text: toolResultText(block) }
    }
  }
  return undefined
}

function parseMcpPublicToolName(name: string, serverNames: string[]): { serverName: string; capabilityName: string } | undefined {
  const serverName = [...serverNames]
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .find(candidate => name.startsWith(`mcp__${candidate}__`))
  if (!serverName) return undefined
  const capabilityName = name.slice(`mcp__${serverName}__`.length)
  return capabilityName ? { serverName, capabilityName } : undefined
}

type McpStartupResult = 'ready' | 'failed' | 'timeout'

/** 共享凭据的 Connector 没有连上即为失败；`unreported` 是还没有结果的服务按什么处理（默认继续等）。 */
function mcpStartupFailure(
  connections: readonly McpRuntimeConnection[],
  results: Record<string, McpStartupResult>,
  unreported: McpStartupResult = 'ready',
): McpStartupError | undefined {
  for (const { snapshot } of connections) {
    const result = results[snapshot.server_name] ?? unreported
    if (result === 'ready' || isPersonalMcpAuthType(snapshot.auth_type)) continue
    return new McpStartupError(result === 'timeout' ? 'CONNECTOR_TIMEOUT' : 'CONNECTOR_UNAVAILABLE', snapshot.server_name)
  }
  return undefined
}

/** 策略插件写出的各 MCP 服务启动结果（`watchMcpStartup`）；还没有写出时为空。 */
async function readMcpStartupResults(path: string): Promise<Record<string, McpStartupResult>> {
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(content) as { servers: Record<string, McpStartupResult> }
  return parsed.servers
}

async function waitForRuntimeToolCatalog(
  path: string,
  requiredPrefix: string,
  expectedSessionId: string,
  deadline: number,
  timeoutMessage: string,
): Promise<RuntimeToolDescriptor[]> {
  let lastCatalog = ''
  let stableSince = 0
  while (performance.now() < deadline) {
    try {
      const content = await readFile(path, 'utf8')
      const parsed = JSON.parse(content) as unknown
      if (isRecord(parsed)
        && parsed['formatVersion'] === 3
        && parsed['sessionId'] === expectedSessionId
        && typeof parsed['catalogDigest'] === 'string'
        && Array.isArray(parsed['tools'])) {
        const digest = createHash('sha256').update(canonicalJson(parsed['tools'])).digest('hex')
        if (digest !== parsed['catalogDigest']) throw new Error('DSH Runtime 工具目录摘要不匹配')
        const tools = parseRuntimeToolCatalog(parsed['tools'])
        if (tools.some(tool => tool.id.startsWith(requiredPrefix))) {
          // DSH emits tools/change for each registration; an early snapshot can contain only part of one MCP generation.
          if (content !== lastCatalog) {
            lastCatalog = content
            stableSince = performance.now()
          } else if (performance.now() - stableSince >= 500) return tools
        }
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw dependencyTimeout(timeoutMessage)
}

function parseRuntimeToolCatalog(values: unknown[]): RuntimeToolDescriptor[] {
  const seen = new Set<string>()
  return values.map((value) => {
    if (!isRecord(value)
      || typeof value['name'] !== 'string'
      || !value['name'].trim()
      || typeof value['description'] !== 'string'
      || !isRecord(value['parameters'])
      || !isRuntimeToolContract(value['contract'])
      || seen.has(value['name'])) {
      throw invalidRequest('DSH Runtime 工具目录包含无效条目')
    }
    seen.add(value['name'])
    return {
      id: value['name'],
      description: value['description'],
      inputSchema: value['parameters'],
      outputSchema: value['contract']['outputSchema'],
      outputValidation: value['contract']['outputValidation'],
      effect: value['contract']['effect'],
      retryPolicy: value['contract']['retryPolicy'],
      concurrencyPolicy: value['contract']['concurrencyPolicy'],
      completionSemantics: value['contract']['completionSemantics'],
      timeoutSeconds: value['contract']['timeoutSeconds'],
      ...dshSchedulingOf(value['contract']),
    }
  })
}

function withoutToolCatalogEnvironment(environment: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(environment ?? {}).filter(([name]) => (
    name !== 'DSH_TOOL_CATALOG_PATH' && name !== 'DSH_WORK_TOOL_CATALOG_MODE'
  )))
}

function catalogProbeEnvironment(
  environment: Record<string, string> | undefined,
  catalogPath: string,
  mode: 'management' | 'mcp',
  workspace: string,
): Record<string, string> {
  const blocked = new Set([
    'DSH_TOOL_CATALOG_PATH',
    'DSH_WORK_TOOL_CATALOG_MODE',
    'DSH_PLATFORM_TOOL_SOCKET',
    'DSH_PLATFORM_TOOLS_JSON',
    'DSH_REQUIRE_CURRENT_AUTHORIZATION',
  ])
  if (mode === 'management') {
    blocked.add('DSH_ALLOWED_MCP_SERVERS_JSON')
    blocked.add('DSH_APPROVED_MCP_CAPABILITIES_JSON')
    blocked.add('DSH_UNRESTRICTED_MCP_SERVERS_JSON')
  }
  const baseline = Object.fromEntries(Object.entries(environment ?? {}).filter(([name]) => (
    !blocked.has(name) && (mode === 'mcp' || !name.startsWith('DSH_MCP_VALUE_'))
  )))
  return {
    ...baseline,
    DSH_TOOL_CATALOG_PATH: catalogPath,
    DSH_WORK_TOOL_CATALOG_MODE: mode,
    DSH_WORK_DSH_SESSIONS_ROOT: join(dirname(catalogPath), 'sessions'),
    DSH_SNAPSHOT_SESSIONS_ROOT: join(dirname(catalogPath), 'sessions'),
    DSH_ALLOWED_TOOLS_JSON: '[]',
    DSH_WORKSPACE_ROOT: workspace,
    DSH_TOOL_APPROVAL_MODE: 'never',
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(dependencyTimeout(message)), timeoutMs)
  })
  try {
    return await Promise.race([operation, deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 端到端 deadline 的剩余预算（毫秒，向下取整且不为负）。 */
function remainingBudgetMs(deadline: number): number {
  return Math.max(0, Math.floor(deadline - performance.now()))
}

/**
 * 每个管理发现阶段只拿端到端 deadline 的剩余时间。预算已耗尽时不再启动新阶段：
 * 仍然挂上 rejection handler，避免遗留操作变成未处理拒绝。
 */
async function withinDeadline<T>(operation: Promise<T>, deadline: number, message: string): Promise<T> {
  const remainingMs = remainingBudgetMs(deadline)
  if (remainingMs <= 0) {
    void operation.catch(() => undefined)
    throw dependencyTimeout(message)
  }
  return withTimeout(operation, remainingMs, message)
}

type McpAuthenticationFailure = RequestError & {
  status: 422
  code: 'MCP_AUTHENTICATION_REQUIRED' | 'MCP_AUTHENTICATION_FAILED'
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * DSH/ACP can collapse an MCP transport 401/403 into JSON-RPC "Internal error".
 * Recover only the authentication classification with a side-effect-free ping.
 * The platform only sends authentication probes and never opens an MCP session
 * (the personal-authorization start check in `mcp-authentication-probe.ts` is the other one);
 * capability discovery and every MCP session remain DSH-owned.
 * `timeoutMs` lets the management discovery pass only its remaining deadline budget.
 */
export async function diagnoseMcpAuthenticationFailure(
  connection: McpRuntimeConnection,
  failureText: string,
  fetchImpl?: FetchLike,
  timeoutMs = 10_000,
): Promise<McpAuthenticationFailure | undefined> {
  const explicitStatus = /(?:\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication (?:required|failed)|认证失败|未认证|令牌无效)/i
  if (explicitStatus.test(failureText)) return mcpAuthenticationFailure(connection.snapshot.auth_type)
  if (!/internal error/i.test(failureText)) return undefined
  try {
    const response = await (fetchImpl ?? fetch)(connection.snapshot.endpoint, {
      method: 'POST',
      headers: {
        ...connection.headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'dsh-work-auth-probe', method: 'ping' }),
      signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    })
    const authenticationFailed = response.status === 401 || response.status === 403
    await response.body?.cancel().catch(() => undefined)
    return authenticationFailed
      ? mcpAuthenticationFailure(connection.snapshot.auth_type)
      : undefined
  } catch {
    return undefined
  }
}

function mcpAuthenticationFailure(authType: McpRuntimeConnection['snapshot']['auth_type']): McpAuthenticationFailure {
  return authType === 'none'
    ? new RequestError(422, 'MCP_AUTHENTICATION_REQUIRED', 'MCP 认证失败：该服务要求 Bearer Token，请选择 Bearer Token 认证并填写有效 Token') as McpAuthenticationFailure
    : new RequestError(422, 'MCP_AUTHENTICATION_FAILED', 'MCP 认证失败：Bearer Token 无效、已过期或无权访问该服务，请检查 Token 后重试') as McpAuthenticationFailure
}

async function findSessionLogs(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const paths: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) paths.push(...await findSessionLogs(path))
    else if (entry.isFile() && entry.name === 'session.jsonl') paths.push(path)
  }
  return paths
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Agent 知识检索工具（KO9）的处理函数：callNumber 是本次调用若成功将是第几次，处理函数据此按次数上限（KS3）拒绝。
 * signal 在工具超时或 Attempt 取消时中止，处理函数据此不再写入引用与审计。
 */
export type KnowledgeSearchToolHandler = (
  input: Record<string, unknown>,
  manifest: RuntimeManifest,
  callNumber: number,
  signal: AbortSignal,
) => Promise<unknown>

/**
 * 每次回答的检索次数只计成功完成的检索（评审 PR 118）：参数错误、范围为空、WeKnora 暂不可用或被取消的调用
 * 不占用次数，模型可以修正后重试。读工具没有按 callId 重放的路径；计数随本 Attempt 的工具注册存在，
 * 注册重建（例如恢复执行）时从零开始。
 */
export function countedKnowledgeSearch(handle: KnowledgeSearchToolHandler, manifest: RuntimeManifest) {
  let completed = 0
  return async (input: Record<string, unknown>, signal: AbortSignal) => {
    const result = await handle(input, manifest, completed + 1, signal)
    completed += 1
    return result
  }
}
