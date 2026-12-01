import type { RunRecord } from '../run-types.ts'
import type { ModelGovernanceService } from '../../model/model-governance-service.ts'
import type { AgentRuntimePort } from '../../runtime/runtime-types.ts'
import type { PostgresConversationRepository } from '../../workbench/application/postgres-conversation-repository.ts'
import type { PostgresContentService } from '../../workbench/application/postgres-content-service.ts'
import type { RunOperationsPort } from '../run-operations-port.ts'
import type { ModelUsageMeterPort } from '../model-usage-meter-port.ts'
import type { PostgresAgentService } from '../../agent/postgres-agent-service.ts'
import type { ExecutionToolCheckPort } from '../current-execution-authorization.ts'
import type { KnowledgeProvider } from '../../knowledge/knowledge-provider.ts'
import type { PostgresControlledMemoryService } from '../../memory/postgres-controlled-memory-service.ts'
import type { PostgresAuthorizationService } from '../../authorization/postgres-authorization-service.ts'
import type { PostgresWorkspaceAgentMemberService } from '../../workbench/application/postgres-workspace-agent-member-service.ts'
import type { RunRepository } from '../run-repository.ts'
import type { TaskRepository } from '../../task/task-repository.ts'
import type { PostgresPersistentWaitService } from '../postgres-persistent-wait-service.ts'
import type { ProjectTaskThreadPort } from '../../workbench/application/postgres-project-service.ts'
import type { ProjectArchivePort } from '../../workbench/application/postgres-project-archive-service.ts'
import type { BuiltinSkillCatalog } from '../../skill/builtin-skills.ts'

export const tenantId = 'tenant-dsh-work'
export const runtimeId = 'runtime-local-01'

export type PersistentWaitPort = Pick<PostgresPersistentWaitService, 'cancelRun' | 'activateWaiting' | 'cancelPreparingForAttempt'>
export type { ExecutionToolCheckPort }

/**
 * Collaborators shared by the orchestration components. Optional members are absent in
 * narrow test wiring. The persistent-wait service is wired after
 * construction (they depend on orchestration themselves), so components read them at
 * call time rather than copying them.
 */
export interface RunInputPolicyPort {
  check(input: { userId: string; entry: 'conversation' | 'task-execution'; sessionId: string | null; text: string; dedupeKey?: string }): Promise<{ blocked: boolean }>
  /** 拦截时返回给接口的错误（D7 固定说明）。 */
  blockedError(): Error
}

export interface OrchestrationDependencies {
  readonly runs: RunRepository
  readonly conversations: PostgresConversationRepository
  readonly models: ModelGovernanceService
  readonly runtime: AgentRuntimePort
  readonly content?: PostgresContentService
  readonly operations?: RunOperationsPort
  /** 模型网关计量（MR-S3）：运行结束时按网关记录汇总用量；未接线时沿用会话日志或估算。 */
  readonly modelUsage?: ModelUsageMeterPort
  /** 输入预检（数据防护方案 5.6.1）。blocked 为 true 时不创建 Run；不可用时抛错。 */
  readonly inputPolicy?: RunInputPolicyPort
  readonly agents?: PostgresAgentService
  /** 企业知识库（WeKnora）；未配置时不检索企业知识。 */
  readonly knowledge?: KnowledgeProvider
  readonly memory?: PostgresControlledMemoryService
  readonly authorization?: PostgresAuthorizationService
  readonly agentMembers?: PostgresWorkspaceAgentMemberService
  /** 项目空间 S1：任务线程固定承接 Agent，并为执行带上当前项目简报。 */
  readonly projectTasks?: ProjectTaskThreadPort & { assertTaskThreadIdle(sessionId: string): Promise<void> }
  /** 项目空间 S2：项目档案与档案员整理批次。 */
  readonly projectArchive?: ProjectArchivePort
  readonly toolChecks?: ExecutionToolCheckPort
  /** 平台内置 Skill：员工侧 Agent 运行按覆盖与紧急停用装配（功能规则 5.5）。 */
  readonly builtinSkills?: BuiltinSkillCatalog
  readonly tasks?: TaskRepository
  readonly automationMaxConcurrent: number
  /** Platform default IANA timezone for a run's current time (DSH_WORK_TIMEZONE). */
  readonly timezone: string
  readonly automationStatusLookup?: (runId: string) => Promise<{ status: string; trial: boolean } | null>
  persistentWait?: PersistentWaitPort
  /** EX-02 conversation summaries; wired by the facade after construction. */
  sessionSummaries?: SessionSummaryPort
  /** 项目空间 S2 项目档案员；wired by the facade after construction. */
  projectArchivist?: ProjectArchivistPort
  /** 提示词增强业务记录；system Run 终结与授权复核。 */
  promptEnhancements?: PromptEnhancementPort
}

export interface SessionSummaryPort {
  scheduleAfterRun(run: RunRecord): Promise<void>
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean>
}

export interface ProjectArchivistPort {
  afterTaskRun(run: RunRecord, output: string): Promise<void>
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean>
}

export interface PromptEnhancementPort {
  assertCurrent(runId: string): Promise<boolean>
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean>
}
