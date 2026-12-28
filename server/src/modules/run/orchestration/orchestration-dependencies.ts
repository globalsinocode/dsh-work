import type { PlatformRules } from '../../../domain/agent-global-rules.ts'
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
import type { BuiltinSkillCatalog } from '../../skill/builtin-skills.ts'
import type { AgentUserQuestionService } from '../../agent/agent-user-question-service.ts'
import type { AgentRecommendationService } from '../../agent/agent-recommendation-service.ts'
import type { PostgresGroupAutoReplyService } from '../../workbench/application/postgres-group-auto-reply-service.ts'

export { tenantId } from '../../../domain/tenant.ts'
export const runtimeId = 'runtime-local-01'

export type PersistentWaitPort = Pick<PostgresPersistentWaitService, 'cancelRun' | 'activateWaiting' | 'cancelPreparingForAttempt'>
export type { ExecutionToolCheckPort }
/** GC-S3：群里的提问与受理的回答。 */
export type AgentQuestionPort = Pick<AgentUserQuestionService, 'findForGroup' | 'findOpenByReply' | 'accept'>
/** GC-S4：群里的推荐与“交给它”；GC-S5：自动回复里的推荐。 */
export type AgentRecommendationPort = Pick<AgentRecommendationService, 'findForGroup' | 'acceptHandoff' | 'loadForGroup' | 'colleaguesInGroup' | 'recordForAutoReply'>
/** GC-S5：群助手自动回复的登记、领取、复核与写入。 */
export type AutoReplyRecordPort = Pick<PostgresGroupAutoReplyService,
  | 'noteDiscussionMessage' | 'noteAgentMention' | 'settle' | 'searchingWorkspaces' | 'nextDue' | 'claim'
  | 'runningByRun' | 'saveInputs' | 'recheck' | 'end' | 'finish'>

/**
 * Collaborators shared by the orchestration components. Optional members are absent in
 * narrow test wiring. The persistent-wait service is wired after
 * construction (they depend on orchestration themselves), so components read them at
 * call time rather than copying them.
 */
export interface RunInputPolicyPort {
  check(input: { userId: string; entry: 'conversation' | 'task-execution'; sessionId: string | null; text: string; dedupeKey?: string }): Promise<{ blocked: boolean }>
  /** 只判断、不拦截：群聊的讨论消息发出时不检查，另外带出它们之前先看有没有密钥。 */
  containsSecrets(text: string): Promise<boolean>
  /** 拦截时返回给接口的错误（D7 固定说明）。 */
  blockedError(): Error
}

/** 全局规则：派发时读取已启用规则的快照；没有启用的规则时为 null。 */
export interface GlobalRulesPort {
  snapshot(): Promise<PlatformRules | null>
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
  readonly toolChecks?: ExecutionToolCheckPort
  /** 未接线（测试替身等）时群里的提问不能回答，原提问者的“回复”按普通消息处理。 */
  readonly agentQuestions?: AgentQuestionPort
  readonly agentRecommendations?: AgentRecommendationPort
  /** 平台内置 Skill：员工侧 Agent 运行按覆盖与紧急停用装配（功能规则 5.5）。 */
  readonly builtinSkills?: BuiltinSkillCatalog
  /** 全局规则；未接线（测试替身等）时执行不带规则。 */
  readonly globalRules?: GlobalRulesPort
  readonly tasks?: TaskRepository
  readonly automationMaxConcurrent: number
  /** Platform default IANA timezone for a run's current time (DSH_WORK_TIMEZONE). */
  readonly timezone: string
  readonly automationStatusLookup?: (runId: string) => Promise<{ status: string; trial: boolean } | null>
  persistentWait?: PersistentWaitPort
  /** EX-02 conversation summaries; wired by the facade after construction. */
  sessionSummaries?: SessionSummaryPort
  /** 提示词增强业务记录；system Run 终结与授权复核。 */
  promptEnhancements?: PromptEnhancementPort
  /** GC-S5 群助手自动回复的执行；未接线（测试替身等）时不登记也不执行。 */
  autoReplies?: GroupAutoReplyRunPort
}

export interface SessionSummaryPort {
  scheduleAfterRun(run: RunRecord): Promise<void>
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean>
}

export interface PromptEnhancementPort {
  assertCurrent(runId: string): Promise<boolean>
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean>
}

export interface GroupAutoReplyRunPort {
  recheck(runId: string): Promise<boolean>
  /** `rawOutput`：模型的原始回复，不含平台追加的页脚。 */
  onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', rawOutput: string): Promise<void>
}
