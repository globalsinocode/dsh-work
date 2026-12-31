import { DEFAULT_PLATFORM_TIMEZONE } from '../../domain/execution-time.ts'
import { createHash } from 'node:crypto'

import type { DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { AuthorizationCheckUnavailableError } from './current-execution-authorization.ts'
import type { ModelGovernanceService } from '../model/model-governance-service.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../runtime/runtime-types.ts'
import { compileRuntimeManifest } from '../runtime/manifest-compiler.ts'
import { normalizePersistedRuntimeManifest } from '../runtime/runtime-manifest-compatibility.ts'
import type { PostgresConversationRepository } from '../workbench/application/postgres-conversation-repository.ts'
import type { PostgresContentService } from '../workbench/application/postgres-content-service.ts'
import type { RunOperationsPort } from './run-operations-port.ts'
import type { PostgresAgentService } from '../agent/postgres-agent-service.ts'
import type { KnowledgeProvider } from '../knowledge/knowledge-provider.ts'
import type { PostgresControlledMemoryService } from '../memory/postgres-controlled-memory-service.ts'
import type {
  PostgresAuthorizationService,
  SessionAuthorizationContext,
} from '../authorization/postgres-authorization-service.ts'
import { authorizationDenied, requestInvalid, workspaceAccessDenied } from '../../domain/authorization-errors.ts'
import type { PostgresWorkspaceAgentMemberService } from '../workbench/application/postgres-workspace-agent-member-service.ts'
import { notifyRunEvent } from './run-event-notifier.ts'
import type { RunRepository } from './run-repository.ts'
import type { JsonObject, RunRecord } from './run-types.ts'
import type { TaskRepository } from '../task/task-repository.ts'
import type { TaskSourceType } from '../task/task-types.ts'
import { normalizeTaskBudget, type TaskBudgetInput } from '../task/task-budget-types.ts'
import { accessDenied, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { AdminRunEntry } from './orchestration/admin-run-entry.ts'
import { AttemptBudget } from './orchestration/attempt-budget.ts'
import { AttemptDispatcher } from './orchestration/attempt-dispatcher.ts'
import { AttemptScheduler } from './orchestration/attempt-scheduler.ts'
import { BackgroundRunEntry } from './orchestration/background-run-entry.ts'
import { withContinuationOutputs } from './orchestration/continuation.ts'
import { buildConversationContext, headOf } from '../../domain/conversation-context.ts'
import { answerNoteMaxChars } from '../../domain/user-question-answer.ts'
import type { ClientTerminal } from '../../domain/usage-analytics.ts'
import { SessionSummaryEntry } from './orchestration/session-summary-entry.ts'
import { PromptEnhancementEntry } from './orchestration/prompt-enhancement-entry.ts'
import { predictionInput } from '../prompt-enhancement/prompt-prediction.ts'
import type { PromptEnhancementService } from '../prompt-enhancement/postgres-prompt-enhancement-service.ts'
import { GroupAutoReplyEntry } from './orchestration/group-auto-reply-entry.ts'
import { ExecutionAuthorizationGate } from './orchestration/execution-authorization-gate.ts'
import { assertPrompt, attemptLimitsForBudget, manifestLimitsForRetry } from './orchestration/manifest-helpers.ts'
import {
  runtimeId,
  tenantId,
  type AutoReplyRecordPort,
  type OrchestrationDependencies,
  type PersistentWaitPort,
  type ExecutionToolCheckPort,
} from './orchestration/orchestration-dependencies.ts'
import { MergedRunStarter } from './orchestration/merged-run-starter.ts'
import { GroupQuestionQueue } from './orchestration/group-question-queue.ts'
import { QuestionAnswerEntry } from './orchestration/question-answer-entry.ts'
import { RecommendationHandoffEntry } from './orchestration/recommendation-handoff-entry.ts'
import { ReleaseTrialEntry } from './orchestration/release-trial-entry.ts'
import { TASK_THREAD_BUSY } from '../workbench/application/postgres-project-service.ts'
import { RunCancellation } from './orchestration/run-cancellation.ts'
import { RunEventRecorder } from './orchestration/run-event-recorder.ts'

/**
 * Run orchestration facade and the employee entry point (conversation Runs and API/event
 * Tasks). Other scenarios have their own entry classes under ./orchestration/, which share
 * the dispatcher (Manifest → Attempt), the scheduler, the event recorder, the budget and
 * the execution authorization gate. The facade keeps the public API stable for callers.
 */
export class RunOrchestrationService {
  private readonly deps: OrchestrationDependencies
  private readonly gate: ExecutionAuthorizationGate
  private readonly scheduler: AttemptScheduler
  private readonly dispatcher: AttemptDispatcher
  private readonly cancellation: RunCancellation
  private readonly admin: AdminRunEntry
  private readonly trials: ReleaseTrialEntry
  private readonly background: BackgroundRunEntry
  readonly promptEnhancements?: PromptEnhancementEntry
  private readonly questionAnswers: QuestionAnswerEntry
  private readonly handoffs: RecommendationHandoffEntry
  private readonly groupQuestions: GroupQuestionQueue
  private readonly autoReplyRecords?: AutoReplyRecordPort
  private readonly autoReplies?: GroupAutoReplyEntry

  constructor(
    runs: RunRepository,
    conversations: PostgresConversationRepository,
    models: ModelGovernanceService,
    runtime: AgentRuntimePort,
    content?: PostgresContentService,
    operations?: RunOperationsPort,
    agents?: PostgresAgentService,
    knowledge?: KnowledgeProvider,
    authorization?: PostgresAuthorizationService,
    options?: {
      /** 自动任务车道上限；传函数时每次调度读取（运行参数 `automation.max_concurrent`）。默认 2。 */
      automationMaxConcurrent?: number | (() => number)
      /** TW-10：团队会话 @Agent 触发时按成员关联解析固定版本。 */
      agentMembers?: PostgresWorkspaceAgentMemberService
      /**
       * AG-03 执行前复核兜底：按 run_id 反查所属自动任务当前状态。
       * 暂停/停用后仍排在队列里的 Attempt 在领取后、调用 Runtime 前
       * 在此被拦下；未接线（测试替身等）时跳过该检查。
       */
      automationStatusLookup?: (runId: string) => Promise<{ status: string; trial: boolean } | null>
      /** B-03/I-04：Attempt 固定绑定修订的执行期复核端口；未接线且 Manifest 带 pin 时 fail-closed。 */
      toolChecks?: ExecutionToolCheckPort
      /** PF-01 stable Task ownership for non-conversation execution. */
      tasks?: TaskRepository
      memory?: PostgresControlledMemoryService
      /** 项目空间 S1：任务线程端口。 */
      projectTasks?: OrchestrationDependencies['projectTasks']
      /** 项目空间 S2：项目档案与档案员整理批次。 */
      /** Platform default IANA timezone for a run's current time; defaults to Asia/Shanghai. */
      timezone?: string
      /** 平台内置 Skill；未接线（测试替身等）时员工侧运行不装配内置 Skill。 */
      builtinSkills?: OrchestrationDependencies['builtinSkills']
      /** 全局规则；未接线（测试替身等）时执行不带规则。 */
      globalRules?: OrchestrationDependencies['globalRules']
      /** 模型网关计量（MR-S3）；未接线时用量沿用会话日志或估算。 */
      modelUsage?: OrchestrationDependencies['modelUsage']
      inputPolicy?: OrchestrationDependencies['inputPolicy']
      /** 提示词增强业务记录；未接线时该入口不可用。 */
      promptEnhancementService?: PromptEnhancementService
      /** GC-S3：群里的提问与回答。 */
      agentQuestions?: OrchestrationDependencies['agentQuestions']
      /** GC-S4：群里的推荐与“交给它”。 */
      agentRecommendations?: OrchestrationDependencies['agentRecommendations']
      /** GC-S5：群助手自动回复；未接线时不登记也不执行。 */
      autoReplies?: AutoReplyRecordPort
    },
  ) {
    const automationLimit = options?.automationMaxConcurrent ?? 2
    this.deps = {
      runs, conversations, models, runtime, content, operations, agents, knowledge, authorization,
      agentMembers: options?.agentMembers,
      get automationMaxConcurrent() { return typeof automationLimit === 'function' ? automationLimit() : automationLimit },
      timezone: options?.timezone ?? DEFAULT_PLATFORM_TIMEZONE,
      automationStatusLookup: options?.automationStatusLookup,
      toolChecks: options?.toolChecks,
      tasks: options?.tasks,
      memory: options?.memory,
      projectTasks: options?.projectTasks,
      builtinSkills: options?.builtinSkills,
      globalRules: options?.globalRules,
      modelUsage: options?.modelUsage,
      inputPolicy: options?.inputPolicy,
      agentQuestions: options?.agentQuestions,
      agentRecommendations: options?.agentRecommendations,
    }
    const budget = new AttemptBudget(this.deps)
    const events = new RunEventRecorder(this.deps, budget)
    this.gate = new ExecutionAuthorizationGate(this.deps)
    this.scheduler = new AttemptScheduler(this.deps, this.gate, events)
    this.dispatcher = new AttemptDispatcher(this.deps, budget, this.scheduler)
    this.cancellation = new RunCancellation(this.deps)
    this.admin = new AdminRunEntry(this.deps, this.dispatcher, this.scheduler, budget, this.cancellation)
    this.trials = new ReleaseTrialEntry(this.deps, this.dispatcher, this.cancellation)
    this.background = new BackgroundRunEntry(this.deps, this.dispatcher)
    const merged = new MergedRunStarter(this.deps, this.dispatcher)
    this.questionAnswers = new QuestionAnswerEntry(this.deps, merged)
    this.handoffs = new RecommendationHandoffEntry(this.deps, merged)
    this.groupQuestions = new GroupQuestionQueue(this.deps, this.dispatcher, run => this.dispatchGroupQuestion(run))
    this.deps.sessionSummaries = new SessionSummaryEntry(this.deps, this.dispatcher, budget)
    if (options?.promptEnhancementService) {
      this.promptEnhancements = new PromptEnhancementEntry(this.deps, this.dispatcher, budget, options.promptEnhancementService,
        async (sourceRunId, userId) => {
          const source = await this.deps.runs.getRun(tenantId, sourceRunId)
          if (!source?.sessionId || source.status !== 'succeeded') return null
          await this.requireSessionAccess(source.sessionId, userId, 'write')
          return predictionInput(await this.deps.conversations.predictionMessages(source.sessionId), sourceRunId)
        })
      this.deps.promptEnhancements = this.promptEnhancements
    }
    this.autoReplyRecords = options?.autoReplies
    this.autoReplies = this.autoReplyRecords && new GroupAutoReplyEntry(this.deps, this.autoReplyRecords, this.dispatcher, budget, this.cancellation)
    this.deps.autoReplies = this.autoReplies
  }

  /** EX-02: first message, summary and recent messages carried by a workbench turn. */
  private async conversationContext(sessionId: string, runId: string) {
    const [messages, summary] = await Promise.all([
      this.deps.conversations.getConversationMessages(sessionId, runId),
      this.deps.conversations.getCurrentConversationSummary(sessionId),
    ])
    return buildConversationContext(messages, summary)
  }

  setPersistentWaitService(service: PersistentWaitPort): void {
    this.deps.persistentWait = service
  }

  enqueueResumedAttempt(run: RunRecord, manifest: RuntimeManifest): void {
    this.scheduler.enqueue(run, manifest)
  }

  // Admin assistant, Skill installation and Skill test Runs.
  startAdminRun(input: Parameters<AdminRunEntry['startAdminRun']>[0]) { return this.admin.startAdminRun(input) }
  cancelAdminRun(runId: string, userId: string) { return this.admin.cancelAdminRun(runId, userId) }
  retryAdminRun(runId: string, userId: string) { return this.admin.retryAdminRun(runId, userId) }

  // Agent validation cases (S3).
  startReleaseTrialCase(input: Parameters<ReleaseTrialEntry['startReleaseTrialCase']>[0]) { return this.trials.startReleaseTrialCase(input) }
  getReleaseTrialResult(runId: string) { return this.trials.getReleaseTrialResult(runId) }

  // Automation and Agent routines.
  dispatchAutomation(run: RunRecord, input: Parameters<BackgroundRunEntry['dispatchAutomation']>[1]) { return this.background.dispatchAutomation(run, input) }
  dispatchAgentRoutine(run: RunRecord, input: Parameters<BackgroundRunEntry['dispatchAgentRoutine']>[1]) { return this.background.dispatchAgentRoutine(run, input) }
  convergeInterruptedAutomationRun(runId: string, reason: string) { return this.background.convergeInterruptedAutomationRun(runId, reason) }
  cancelQueuedAutomationRun(runId: string, reason: string, options?: { transaction?: DatabaseTransaction; deferSystemEvent?: boolean }) {
    return this.background.cancelQueuedAutomationRun(runId, reason, options)
  }
  appendQueuedAutomationCancellation(runId: string, reason: string) { return this.background.appendQueuedAutomationCancellation(runId, reason) }

  // System cancellation (revocation pipeline).
  systemCancelRun(runId: string, cause: 'system_revoke', reason?: string) { return this.cancellation.systemCancelRun(runId, cause, reason) }

  // Execution-time authorization shared with the Runtime, tool bridge and approvals.
  assertCurrentRunAuthorization(manifest: RuntimeManifest) { return this.gate.assertCurrentRunAuthorization(manifest) }
  assertWaitingRunAuthorization(manifest: RuntimeManifest) { return this.gate.assertWaitingRunAuthorization(manifest) }

  /**
   * 执行中的任务立即收尾，不等后台派发（可能正在检索知识库，最长约两次检索超时）：等它会耽误任务写入终态。
   * 之后才派发完的任务留在队列，下次启动接着执行。
   */
  async close() {
    this.groupQuestions.close()
    await Promise.all([this.scheduler.close(), this.dispatcher.settleBackgroundDispatches(), this.autoReplies?.close()])
  }

  // 群助手自动回复（GC-S5）。
  startAutoReplies() { this.autoReplies?.start() }
  /** 设置改动、归档或群助手离开后，立即停止不再需要的自动回复。 */
  wakeAutoReplies() { this.autoReplies?.wake() }

  /** Waits until Runs accepted so far have their first Attempt (or have failed); used by tests. */
  settleBackgroundDispatches() { return this.dispatcher.settleBackgroundDispatches() }

  async createSession(input: {
    userId: string
    title: unknown
    workspaceId?: string
    /** TW-10：团队讨论会话传 null（首次 @Agent 前不绑定 Agent）。 */
    agentVersionId?: string | null
    selectedSkillVersionId?: string
    selectedSkillReference?: string
    authorizationContext?: SessionAuthorizationContext
  }) {
    const title = assertPrompt(input.title)
    const workspaceId = await this.deps.conversations.resolveWorkspaceId(input.workspaceId, input.userId)
    if (this.deps.authorization && input.agentVersionId) {
      await this.deps.authorization.authorizeRuntime({
        userId: input.userId,
        workspaceId,
        agentVersionId: input.agentVersionId,
        additionalSkillReferences: input.selectedSkillReference ? [input.selectedSkillReference] : [],
        selectedSkillReference: input.selectedSkillReference,
        ...input.authorizationContext,
      })
    } else {
      await this.deps.authorization?.authorizeWorkbench({
        userId: input.userId,
        workspaceId,
        ...input.authorizationContext,
      })
    }
    return this.deps.conversations.createSession({
      userId: input.userId,
      title,
      workspaceId,
      agentVersionId: input.agentVersionId,
      selectedSkillVersionId: input.selectedSkillVersionId,
    })
  }

  /**
   * Session access shared by read/write paths (TW-10). Team sessions are shared
   * discussions: any current member may read; any current member may write
   * (send messages, trigger runs). Archived team workspaces keep read access
   * (3-T1 read track) while writes stay fail-closed. Personal/standalone
   * sessions keep the creator-only gate.
   */
  private async requireSessionAccess(sessionId: string, userId: string, mode: 'read' | 'write') {
    const session = await this.deps.conversations.findSessionRow(sessionId)
    if (!session) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
    if (mode === 'write' && session.workspaceStatus !== 'active') {
      throw workspaceAccessDenied()
    }
    if (session.workspaceType === 'team' && this.deps.authorization) {
      await this.deps.authorization.requireTeamRole(
        session.workspaceId,
        userId,
        ['owner', 'member'],
        mode === 'read' ? { purpose: 'read' } : {},
      )
    } else if (session.createdBy !== userId) {
      throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
    }
    return session
  }

  /**
   * Shared session detail (TW-10): any current team member reads the whole
   * discussion thread (message sender + triggering requester + Agent
   * attribution); personal sessions remain creator-only.
   */
  async getSessionThread(sessionId: string, userId: string, before?: string) {
    const session = await this.requireSessionAccess(sessionId, userId, 'read')
    const thread = await this.deps.conversations.getSessionThread(sessionId, before ? { before } : undefined)
    if (!thread) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
    // 附带调用者的当前成员角色（读轨）：前端据此对非成员禁用输入框；
    // 个人会话恒为 null，可写性由 createdBy === userId 判断。
    const currentUserRole = this.deps.authorization
      ? await this.deps.authorization.teamRoleOf(session.workspaceId, userId)
      : null
    return { ...thread, currentUserRole }
  }

  /**
   * Discussion message without a Run (TW-10): the message is persisted with
   * sender attribution and run_id=null; it never invokes a model. Only
   * members of an active team workspace may post.
   */
  async postDiscussionMessage(input: {
    userId: string
    sessionId: string
    content: unknown
    /** Client-supplied dedupe key; absent keys fall back to a fresh message id. */
    idempotencyKey?: string | null
    /** 项目空间 S3：平台写入的任务说明（任务对话首条消息）不算成员发言，不推进任务状态。 */
    skipProjectTaskSync?: boolean
    /** D38：@ 的同事（用户 id）；只为现任成员登记站内提醒。 */
    mentionedUserIds?: unknown
    /** GC-S2：回复的消息；只限群聊讨论，可以是本群另一段讨论里的消息。 */
    replyToMessageId?: unknown
  }) {
    const mentionedUserIds = assertMentionedUserIds(input.mentionedUserIds)
    const replyToMessageId = assertReplyToMessageId(input.replyToMessageId)
    if (typeof input.content !== 'string') throw requestInvalid('消息内容必须是字符串')
    const content = input.content.trim()
    if (!content) throw requestInvalid('消息内容不能为空')
    if (content.length > 20_000) throw requestInvalid('消息长度必须为 1～20000 个字符')
    const session = await this.requireSessionAccess(input.sessionId, input.userId, 'write')
    if (session.workspaceType !== 'team') throw requestInvalid('仅团队空间会话支持讨论消息')
    if (replyToMessageId) await this.requireQuotable(session, replyToMessageId)
    // 幂等键必须显式提供且非空白（与路由强制一致）：空白退化随机 ID 等于
    // 没有幂等保护。键做完整哈希而非截断拼接——前缀相同的过长键不会被
    // 人为合并；会话 ID 入键，同键跨会话不会误命中别人的消息（评审中1）。
    const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : ''
    if (!key) throw requestInvalid('idempotencyKey 必须是非空字符串')
    // 哈希前用结构化编码而非字符串拼接（M-R2）：拼接无法区分
    // (userId='a', key='bc') 与 (userId='ab', key='c')，不同二元组会得到
    // 同一原始输入。JSON 数组编码对各段长度无歧义。
    const keyHash = createHash('sha256')
      .update(JSON.stringify([tenantId, session.id, input.userId, key]))
      .digest('hex').slice(0, 32)
    const messageId = `message-discussion-${session.id}-${keyHash}`
    const projectTasks = this.deps.projectTasks
    let autoReplyWake: { wakeInMs: number } | null = null
    const committed = await this.deps.conversations.appendDiscussionMessage({
      sessionId: session.id,
      userId: input.userId,
      content,
      messageId,
      mentionedUserIds,
      replyToMessageId,
      // 与发言同一事务：任务对话中承接人的发言推进员工任务状态并写为当前进展（项目空间 S3 / TK-S1）；群聊讨论里
      // 没人 @ 的发言登记自动回复（GC-S5）。
      afterInsert: input.skipProjectTaskSync ? undefined : async transaction => {
        await projectTasks?.noteTaskConversationMessage(transaction, session.id, input.userId, content)
        autoReplyWake = await this.autoReplyRecords?.noteDiscussionMessage(transaction, {
          id: messageId, sessionId: session.id, userId: input.userId, mentionedUserIds, replyToMessageId,
        }) ?? null
      },
    })
    if (autoReplyWake) this.autoReplies?.wake((autoReplyWake as { wakeInMs: number }).wakeInMs)
    return { messageId: committed.messageId, sessionId: session.id, created: committed.created }
  }

  /** GC-S2：回复只用于群聊讨论；任务对话与个人对话都不支持。 */
  private async requireQuotable(session: { id: string; workspaceId: string; workspaceType: string | null }, replyToMessageId: string) {
    if (session.workspaceType !== 'team' || !await this.deps.conversations.isGroupDiscussion(session.id)) {
      throw requestInvalid('只有群聊讨论可以回复消息')
    }
    await this.deps.conversations.assertQuotableMessage(replyToMessageId, session.workspaceId)
  }

  async startRun(input: {
    userId: string
    sessionId: string
    prompt: unknown
    idempotencyKey: string
    fileIds?: string[]
    /**
     * TW-10：团队会话按消息绑定 Agent 成员（@ 触发），成员固定版本即本次
     * 执行的 Agent 版本；个人/独立会话忽略此字段，沿用会话绑定版本。
     */
    workspaceAgentMemberId?: string
    /**
     * 项目空间 S6：定时触发的执行（无人在场）只装配项目任务读工具；
     * 缺省表示由人发起，团队空间可读可写。
     */
    scheduled?: boolean
    cumulativeBudget?: TaskBudgetInput
    authorizationContext?: SessionAuthorizationContext
    /** D38：同一条消息同时 @ 的同事；只为现任成员登记站内提醒，不影响执行。 */
    mentionedUserIds?: unknown
    /** GC-S2：回复的消息；带引用时只用 fileIds，不再沿用以前的附件。 */
    replyToMessageId?: unknown
    /** 发起的终端（UO4）；定时触发等不来自终端的执行不传，记为 `none`。 */
    clientTerminal?: ClientTerminal
  }) {
    const prompt = assertPrompt(input.prompt)
    const mentionedUserIds = assertMentionedUserIds(input.mentionedUserIds)
    const replyToMessageId = assertReplyToMessageId(input.replyToMessageId)
    const normalizedBudget = normalizeTaskBudget(input.cumulativeBudget)
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim()) {
      throw requestInvalid('idempotencyKey 必须是非空字符串')
    }
    if (input.workspaceAgentMemberId !== undefined && typeof input.workspaceAgentMemberId !== 'string') {
      throw requestInvalid('workspaceAgentMemberId 必须是字符串')
    }
    if (input.fileIds !== undefined && (!Array.isArray(input.fileIds) || input.fileIds.some(id => typeof id !== 'string'))) {
      throw requestInvalid('fileIds 必须是文件标识数组')
    }
    const session = await this.requireSessionAccess(input.sessionId, input.userId, 'write')
    if (replyToMessageId) await this.requireQuotable(session, replyToMessageId)
    let agentVersionId = session.agentVersionId
    let answeredQuestionId: string | null = null
    let taskThread = false
    if (session.workspaceType === 'team') {
      // 项目空间 S1：任务线程固定承接 Agent，回复无需 @；同一时间只允许一个执行。
      // 此处先行拒绝避免无谓授权；并发回复由 createRun 在 Session 行锁内复核。
      const thread = await this.deps.projectTasks?.resolveTaskThread(session.id)
      taskThread = Boolean(thread)
      let workspaceAgentMemberId = input.workspaceAgentMemberId
      if (thread) {
        if (workspaceAgentMemberId && workspaceAgentMemberId !== thread.agentMemberId) {
          throw requestInvalid('任务对话只能交给负责该任务的 Agent')
        }
        if (thread.status === 'done') throw stateConflict('任务已完成，改回进行中后才能交给 Agent')
        workspaceAgentMemberId = thread.agentMemberId
        await this.deps.projectTasks!.assertTaskThreadIdle(session.id)
      } else {
        // S3：员工任务的任务对话不能 @Agent 发起执行。
        await this.deps.projectTasks?.assertNotEmployeeTaskThread(session.id)
      }
      // TW-10 @ 触发：团队会话每次执行都必须显式绑定当前可用的 Agent 成员；
      // 不再回退到会话级 agentVersionId，避免历史绑定绕过成员状态复核。
      if (!workspaceAgentMemberId || !this.deps.agentMembers) {
        throw requestInvalid('团队空间对话必须通过 @Agent 成员发起执行')
      }
      const member = await this.deps.agentMembers.requireAvailableAgentMemberVersion(session.workspaceId, workspaceAgentMemberId)
      agentVersionId = member.agentVersionId
      // 原提问者直接“回复”还没有回答的提问，也算回答（GC-S3）；其他人的回复是普通消息，卡片仍等原提问者。
      if (replyToMessageId) {
        answeredQuestionId = await this.deps.agentQuestions?.findOpenByReply({
          messageId: replyToMessageId, userId: input.userId, agentId: member.agentId,
        }) ?? null
      }
    }
    if (!agentVersionId) throw requestInvalid('Session 未绑定 Agent，无法发起执行')
    // 已受理的请求重放时交给 createRun 返回原 Run：原文当时已通过预检，词表或路由后来变了也不改判。
    if (!input.scheduled && !(await this.deps.runs.hasRunForIdempotencyKey(tenantId, session.id, input.userId, input.idempotencyKey))) {
      const policy = await this.deps.inputPolicy?.check({ userId: input.userId, entry: 'conversation', sessionId: session.id, text: prompt, dedupeKey: input.idempotencyKey })
      if (policy?.blocked) {
        // 还没有 Run 的会话打不开，消息无处展示，不落库；标题里的正文也要清掉。
        // 团队会话其他成员都能看到消息，含密钥的正文同样不落库。个人会话已有 Run 时保留消息供本人查看。
        const hasRuns = await this.deps.runs.sessionHasRuns(tenantId, session.id)
        if (!hasRuns) await this.deps.conversations.scrubTitleDerivedFromPrompt(session.id, prompt)
        if (session.workspaceType !== 'team' && hasRuns) {
          const keyHash = createHash('sha256').update(JSON.stringify([tenantId, session.id, input.userId, input.idempotencyKey])).digest('hex').slice(0, 32)
          await this.deps.conversations.appendMessage({
            sessionId: session.id, role: 'user', content: prompt, senderUserId: input.userId,
            messageId: `message-blocked-${session.id}-${keyHash}`, notSentToModel: true,
          })
        }
        throw this.deps.inputPolicy!.blockedError()
      }
    }
    const additionalSkillReferences = session.selectedSkillReference
      ? [session.selectedSkillReference]
      : []
    // 受理授权与执行前复核分工不变：此处只取能力交集（成员写轨与 Agent
    // 成员状态已由 requireSessionAccess / requireAvailableAgentMemberVersion
    // 在上方校验）；成员/授权在受理后被撤销的情形由调度前的
    // authorizeTeamRunExecution 复核兜底。
    const authorization = await this.deps.authorization?.authorizeRuntime({
      userId: input.userId,
      workspaceId: session.workspaceId,
      agentVersionId,
      additionalSkillReferences,
      selectedSkillReference: session.selectedSkillReference,
      ...input.authorizationContext,
    })
    await this.deps.runtime.assertAvailable?.()
    // 附件跨轮延续：本轮没有选择文件时沿用上一轮的会话附件，追问仍能就同一文件作答。本轮选择了
    // 文件时只用本轮文件，“这个文件”不会指代不清；定时触发无人在场，不隐式带入。带引用时附件由员工在
    // 输入框里确认过，移除的不再补回；群聊讨论里只沿用本人上传的（GC-S2）。
    const carriedFileIds = this.deps.content && !input.scheduled && !input.fileIds?.length && !replyToMessageId
      ? await this.deps.content.listCarriedSessionFileIds({
          sessionId: session.id,
          userId: input.userId,
          ownUploadsOnly: session.workspaceType === 'team' && !taskThread,
        })
      : []
    const preparedFiles = this.deps.content
      ? await this.deps.content.prepareRuntimeFiles({
          sessionId: session.id,
          fileIds: input.fileIds ?? [],
          userId: input.userId,
          carriedFileIds,
        })
      : []
    // 群聊讨论里直接 @ Agent 的提问：与同一人、同一 Agent 的前后提问合并或排队。回答 Agent 的提问不算。
    const groupQuestion = session.workspaceType === 'team' && !taskThread && !input.scheduled && input.workspaceAgentMemberId
      ? { agentMemberId: input.workspaceAgentMemberId, fileIds: [...new Set((input.fileIds ?? []).map(id => id.trim()).filter(Boolean))] }
      : null
    const newRun = {
      tenantId,
      sessionId: session.id,
      requestedBy: input.userId,
      idempotencyKey: input.idempotencyKey,
      taskBudget: input.cumulativeBudget,
      ...(taskThread ? { requireIdleSession: { conflictMessage: TASK_THREAD_BUSY } } : {}),
      ...(input.clientTerminal && !input.scheduled ? { clientTerminal: input.clientTerminal } : {}),
    }
    const accept = async () => {
      const answering = answeredQuestionId && await this.deps.agentQuestions!.accept(
        { questionId: answeredQuestionId, userId: input.userId, answer: { text: headOf(prompt, answerNoteMaxChars) } },
        transaction => this.deps.runs.createRun(newRun, transaction),
      )
      if (answering) notifyRunEvent(answering.id)
      // 检查期间已被别人回答：照常作为普通回复执行。
      const run = answering || await this.deps.runs.createRun({ ...newRun, ...(groupQuestion ? { groupQuestion } : {}) })
      // 重放同一请求时，原请求可能仍在后台检索知识、尚未创建 Attempt（审核报告 2.4.4），或在等前一次提问结束：直接返回，不再派发第二次。
      if (run.currentAttemptId || run.status !== 'queued' || this.dispatcher.isDispatchingInBackground(run.id)) return run
      // 写消息也算在内：失败时执行记为失败，不留在排队；这份回复受理了提问的，卡片随之恢复可答（GC-S3）。
      await this.dispatcher.failUndispatchedRun(run, async () => {
        // 项目空间 S4：任务对话的第一次执行让待办的 Agent 任务进入进行中。
        if (taskThread) await this.deps.projectTasks?.noteTaskRunStarted?.(session.id)
        await this.deps.conversations.appendMessage({
          sessionId: session.id,
          runId: run.id,
          role: 'user',
          content: prompt,
          senderUserId: input.userId,
          messageId: `message-user-${run.id}`,
          replyToMessageId,
          ...(session.workspaceType === 'team' ? { mentionedUserIds } : {}),
        })
        if (session.workspaceType === 'team' && !taskThread) await this.noteAgentMention(session.workspaceId, input.userId)
        if (groupQuestion && !answering && await this.groupQuestions.enqueueBehindEarlier(run)) return
        const context = await this.conversationContext(session.id, run.id)
        await this.dispatcher.dispatch(run, {
          prompt,
          workspaceId: session.workspaceId,
          agentVersionId,
          userId: input.userId,
          fileIds: preparedFiles.map(file => file.fileId),
          preparedFiles,
          authorization,
          additionalSkillReferences,
          selectedSkillReference: session.selectedSkillReference,
          history: context.history,
          conversationSummary: context.summary,
          limits: attemptLimitsForBudget(normalizedBudget),
          projectTaskToolMode: session.workspaceType === 'team'
            ? (input.scheduled ? 'read' : 'read-write')
            : 'none',
          personalConversation: session.workspaceType === 'personal' && !input.scheduled,
          ...(session.workspaceType === 'team' && !input.scheduled ? { groupConversation: { askerUserId: input.userId } } : {}),
          knowledgeInBackground: true,
        })
      })
      await this.deps.operations?.appendAudit(input.userId, 'run.create', run.id, 'success', `trace-${run.id}`, '员工创建真实 Run')
      const accepted = await this.deps.runs.getRun(tenantId, run.id)
      // 本次请求新受理的 Run（不是幂等重放）：调用方据此知道它还没有任何结果证据。
      return accepted ? { ...accepted, justAccepted: true as const } : accepted
    }
    return groupQuestion ? this.groupQuestions.serialize(session.id, input.userId, accept) : accept()
  }

  /** 轮到排队的群聊提问（含并入它的提问）：按这一刻的授权、附件与对话历史执行，前一次的回答也在历史里。 */
  private async dispatchGroupQuestion(run: RunRecord, options: { retry?: boolean; authorizationContext?: SessionAuthorizationContext } = {}) {
    const { conversations, content } = this.deps
    const session = await this.requireSessionAccess(run.sessionId!, run.requestedBy, 'write')
    const question = await conversations.getGroupQuestion(run.id)
    if (!question || !this.deps.agentMembers) throw requestInvalid('原提问已不可用，无法执行')
    const { agentVersionId } = await this.deps.agentMembers.requireAvailableAgentMemberVersion(session.workspaceId, question.agentMemberId)
    const additionalSkillReferences = session.selectedSkillReference ? [session.selectedSkillReference] : []
    const authorization = await this.deps.authorization?.authorizeRuntime({
      userId: run.requestedBy,
      workspaceId: session.workspaceId,
      agentVersionId,
      additionalSkillReferences,
      selectedSkillReference: session.selectedSkillReference,
      ...options.authorizationContext,
    })
    const budget = await this.deps.tasks?.getBudgetSnapshot(tenantId, run.taskId)
    const preparedFiles = await content?.prepareRuntimeFiles({
      sessionId: session.id,
      userId: run.requestedBy,
      fileIds: question.fileIds,
      carriedFileIds: question.carriesFiles
        ? await content.listCarriedSessionFileIds({ sessionId: session.id, userId: run.requestedBy, ownUploadsOnly: true, beforeRunId: run.id })
        : [],
    }) ?? []
    const context = await this.conversationContext(session.id, run.id)
    await this.dispatcher.dispatch(run, {
      prompt: (await conversations.getRunQuestion(run.id)).content,
      workspaceId: session.workspaceId,
      agentVersionId,
      userId: run.requestedBy,
      fileIds: preparedFiles.map(file => file.fileId),
      preparedFiles,
      authorization,
      additionalSkillReferences,
      selectedSkillReference: session.selectedSkillReference,
      history: context.history,
      conversationSummary: context.summary,
      projectTaskToolMode: 'read-write',
      personalConversation: false,
      groupConversation: { askerUserId: run.requestedBy },
      ...(budget ? { limits: attemptLimitsForBudget(budget.limits) } : {}),
      requireUndispatched: !options.retry,
    })
  }

  /** 有人 @ 了 Agent，取消等待中的自动回复（GC-S5）。只是提前取消：没取消成时，领取与写入前的复核仍会从这条消息认出来。 */
  private async noteAgentMention(workspaceId: string, userId: string) {
    try {
      if (await this.autoReplyRecords?.noteAgentMention(workspaceId, userId)) this.autoReplies?.wake()
    } catch (error) {
      console.warn('group auto reply was not cancelled', workspaceId, error instanceof Error ? error.message : error)
    }
  }

  /**
   * GC-S3：在群里的提问卡片上作答，原提问者或代答的成员都走这里。已有回答时返回那份回答，不再执行；
   * 使用权限、数据防护和 Runtime 都通过后才受理。
   */
  async answerAgentQuestion(input: {
    userId: string
    workspaceId: string
    questionId: string
    responses: unknown
    mentionedUserIds?: unknown
    authorizationContext?: SessionAuthorizationContext
    clientTerminal?: ClientTerminal
  }) {
    const mentionedUserIds = assertMentionedUserIds(input.mentionedUserIds)
    const question = await this.deps.agentQuestions?.findForGroup(input.questionId)
    if (!question || question.workspaceId !== input.workspaceId) throw notFound('提问不存在或已不可用')
    const session = await this.requireSessionAccess(question.sessionId, input.userId, 'write')
    return this.questionAnswers.answer(question, session, { ...input, mentionedUserIds }, runId => this.conversationContext(session.id, runId))
  }

  /** GC-S4：把群里推荐时的原问题交给被推荐的 Agent；已经交出时不再执行。 */
  async handOffRecommendation(input: {
    userId: string
    workspaceId: string
    recommendationId: string
    authorizationContext?: SessionAuthorizationContext
    clientTerminal?: ClientTerminal
  }) {
    const recommendations = this.deps.agentRecommendations
    const recommendation = await recommendations?.findForGroup(input.recommendationId)
    if (!recommendations || recommendation?.workspaceId !== input.workspaceId) throw notFound('推荐不存在或已不可用')
    const session = await this.requireSessionAccess(recommendation.sessionId, input.userId, 'write')
    const { accepted } = await this.handoffs.handOff(recommendation, session, input, runId => this.conversationContext(session.id, runId))
    const [current] = await recommendations.loadForGroup([recommendation.runId], input.userId)
    return { accepted, recommendations: current?.recommendations ?? [] }
  }

  /** PF-01 entry for API/event work that has no product-conversation semantics. */
  async startTaskExecution(input: {
    userId: string
    workspaceId: string
    agentVersionId: string
    prompt: unknown
    correlationKey: string
    sourceType: Extract<TaskSourceType, 'api' | 'event' | 'system'>
    sourceRef?: string | null
    cumulativeBudget?: TaskBudgetInput
    authorizationContext?: SessionAuthorizationContext
    clientTerminal?: ClientTerminal
  }) {
    if (!this.deps.tasks) throw new Error('Task 仓储未接线')
    if (!this.deps.authorization) throw new AuthorizationCheckUnavailableError()
    const prompt = assertPrompt(input.prompt)
    const normalizedBudget = normalizeTaskBudget(input.cumulativeBudget)
    const correlationKey = input.correlationKey?.trim()
    if (!correlationKey) throw requestInvalid('correlationKey 必须是非空字符串')
    const workspaceType = await this.deps.authorization.workspaceTypeOf(input.workspaceId)
    if (!workspaceType) throw workspaceAccessDenied()
    const authorization = workspaceType === 'team'
      ? await this.deps.authorization.authorizeTeamRunExecution({
          userId: input.userId,
          workspaceId: input.workspaceId,
          agentVersionId: input.agentVersionId,
          requireAgentMember: true,
          ...input.authorizationContext,
        })
      : await this.deps.authorization.authorizeRuntime({
          userId: input.userId,
          workspaceId: input.workspaceId,
          agentVersionId: input.agentVersionId,
          ...input.authorizationContext,
        })
    await this.deps.runtime.assertAvailable?.()
    const policy = await this.deps.inputPolicy?.check({ userId: input.userId, entry: 'task-execution', sessionId: null, text: prompt, dedupeKey: correlationKey })
    if (policy?.blocked) throw this.deps.inputPolicy!.blockedError()
    const run = await this.deps.runs.createRun({
      tenantId,
      sessionId: null,
      workspaceId: input.workspaceId,
      requestedBy: input.userId,
      idempotencyKey: correlationKey,
      taskSourceType: input.sourceType,
      taskSourceRef: input.sourceRef,
      taskCorrelationKey: correlationKey,
      taskRequestDigest: input.cumulativeBudget === undefined
        ? createHash('sha256').update(`${input.agentVersionId}\0${prompt}`).digest('hex')
        : createHash('sha256').update(JSON.stringify([
            'task-contract/v2', input.agentVersionId, prompt, normalizedBudget,
          ])).digest('hex'),
      taskBudget: input.cumulativeBudget,
      ...(input.clientTerminal ? { clientTerminal: input.clientTerminal } : {}),
    })
    if (run.currentAttemptId || run.status !== 'queued') return run
    await this.dispatcher.failUndispatchedRun(run, () => this.dispatcher.dispatch(run, {
      prompt,
      workspaceId: input.workspaceId,
      agentVersionId: input.agentVersionId,
      userId: input.userId,
      fileIds: [],
      preparedFiles: [],
      authorization,
      limits: attemptLimitsForBudget(normalizedBudget),
    }))
    await this.deps.operations?.appendAudit(input.userId, 'task.run.create', run.taskId, 'success', `trace-${run.id}`, `${input.sourceType} Task 创建真实 Run`)
    return this.deps.runs.getRun(tenantId, run.id)
  }

  async cancel(runId: string, userId: string, authorizationContext?: SessionAuthorizationContext) {
    await this.deps.authorization?.authorizeWorkbench({ userId, ...authorizationContext })
    const run = await this.requireWritableRun(runId, userId)
    if (['queued', 'running', 'cancel_requested', 'waiting'].includes(run.status)) {
      await this.deps.runs.recordCancelRequester(tenantId, run.id, userId)
    }
    if (run.status === 'waiting') {
      if (!this.deps.persistentWait) throw new Error('持久化等待服务未接线')
      await this.deps.persistentWait.cancelRun(run.id, userId)
      await this.deps.operations?.appendAudit(userId, 'run.wait.cancel', runId, 'success', `trace-${runId}`, '员工取消等待中的审批')
      return this.deps.runs.getRun(tenantId, runId)
    }
    if (!['queued', 'running', 'cancel_requested'].includes(run.status)) return run
    const result = await this.deps.runtime.cancel(runId, userId)
    await this.deps.operations?.appendAudit(userId, 'run.cancel.request', runId, 'success', `trace-${runId}`, '员工请求取消当前 Attempt')
    if (!result.accepted && run.status === 'queued') {
      // 原子取消：Run 与 Attempt 指针都与预读一致才取消（同事务）。
      if (await this.deps.runs.cancelQueuedRun(tenantId, runId)) return this.deps.runs.getRun(tenantId, runId)
      // 开头读到的快照已过时：员工对话的知识检索在后台进行（审核 36），停止恰逢后台派发
      // 刚建好 Attempt，或调度器刚领取。按最新指针收尾 Attempt 再取消 Run，不能沿用旧快照里
      // 的「没有 Attempt」，否则 Attempt 会被领取后停在 running，一直占着 Worker 容量。
      const latest = await this.deps.runs.getRun(tenantId, runId)
      if (!latest || !['queued', 'running'].includes(latest.status)) return latest
      // 已被领取并可能已交给 Runtime：先走 Runtime 取消，由它的终态事件收尾。
      if (latest.status === 'running' && (await this.deps.runtime.cancel(runId, userId)).accepted) {
        return this.deps.runs.getRun(tenantId, runId)
      }
      if (latest.currentAttemptId) {
        const attempt = await this.deps.runs.getAttempt(tenantId, latest.currentAttemptId)
        if (attempt && !['failed', 'cancelled', 'succeeded'].includes(attempt.status)) {
          await this.deps.runs.transitionAttempt(tenantId, latest.currentAttemptId, 'cancelled')
        }
      }
      return this.deps.runs.transitionRun(tenantId, runId, 'cancelled')
    }
    return this.deps.runs.getRun(tenantId, runId)
  }

  /**
   * `clientTerminal`：本次请求的终端。只在为当前操作者新建 Run（他人重新运行）时记录；
   * 本人重新运行是在原 Run 上增加 Attempt，终端沿用原 Run（UO 方案 6.2）。
   */
  async retry(runId: string, userId: string, authorizationContext?: SessionAuthorizationContext, clientTerminal?: ClientTerminal) {
    const run = await this.requireWritableRun(runId, userId)
    if (!['failed', 'cancelled'].includes(run.status)) throw stateConflict('只有失败或已取消的 Run 可以重试')
    if (await this.deps.runs.isSuperseded(tenantId, run.id)) throw stateConflict('这条提问已并入后一次执行，不能单独重试')
    if (run.sessionId === null) {
      if (!this.deps.tasks) throw requestInvalid('Task 重试服务未接线')
      const task = await this.deps.tasks.getTask(tenantId, run.taskId)
      if (!task) throw requestInvalid('原 Task 不存在，无法重试')
      // Agent 委派已删除（2026-10-16）；历史委派子任务脱离父任务后无法合法重跑。
      if (task.sourceType === 'delegation') {
        throw requestInvalid('委派子任务不支持重试')
      }
      // 主动任务重跑必须重新经过规则状态、触发去重和已批准授权上限。
      // Task 来源不可变，不能依赖可能缺失或在重试后丢失的 Manifest purpose。
      if (task.sourceType === 'agent_routine') {
        throw requestInvalid('Agent 主动任务不支持通用重试；请由主动任务规则重新触发')
      }
    }
    // AG-03：自动任务的重跑语义是「新的触发 + 新 Session/Run」，通用 retry
    // 会在原 Run 上叠加 Attempt，绕过触发去重与任务状态/重叠检查，必须拒绝。
    const lastAttempt = run.currentAttemptId ? await this.deps.runs.getAttempt(tenantId, run.currentAttemptId) : null
    const mcpConnections = (lastAttempt?.manifest as unknown as RuntimeManifest | undefined)?.mcp_connections ?? []
    if (lastAttempt && (
      await this.deps.conversations.hasUnresolvedExternalEffects(run.id, lastAttempt.id)
      // Run 终态可能先于 DSH Worker 关闭和最终 MCP 审计落库；缺失完成标记
      // （含升级前 Attempt、审计失败和进程崩溃）必须保守拒绝通用重试。
      || (mcpConnections.length > 0
        && !await this.deps.conversations.isMcpInvocationAuditFinalized(run.id, lastAttempt.id))
    )) {
      throw requestInvalid('原 Attempt 的外部操作结果可能未确定或已确认生效；请先核对权威回执，再明确发起新任务，不要直接重试')
    }
    if ((lastAttempt?.manifest as RuntimeManifest | undefined)?.purpose === 'automation') {
      throw invalidRequest('自动任务运行不支持在此重试；请在自动任务详情页使用「再次运行」')
    }
    if ((lastAttempt?.manifest as RuntimeManifest | undefined)?.purpose === 'group-auto-reply') {
      throw invalidRequest('自动回复不支持重试')
    }
    if (run.sessionId === null) {
      const manifest = lastAttempt?.manifest as RuntimeManifest | undefined
      if (!manifest?.workspace_id || !manifest.agent_version_id) throw requestInvalid('原 Task 缺少固定执行上下文，无法重试')
      const workspaceType = await this.deps.authorization?.workspaceTypeOf(manifest.workspace_id)
      const authorization = workspaceType === 'team'
        ? await this.deps.authorization?.authorizeTeamRunExecution({
            userId,
            workspaceId: manifest.workspace_id,
            agentVersionId: manifest.agent_version_id,
            requireAgentMember: true,
            ...authorizationContext,
          })
        : await this.deps.authorization?.authorizeRuntime({
            userId,
            workspaceId: manifest.workspace_id,
            agentVersionId: manifest.agent_version_id,
            ...authorizationContext,
          })
      await this.dispatcher.dispatch(run, {
        prompt: manifest.input.message,
        workspaceId: manifest.workspace_id,
        agentVersionId: manifest.agent_version_id,
        userId,
        fileIds: [],
        preparedFiles: [],
        authorization,
        limits: manifestLimitsForRetry(manifest),
      })
      await this.deps.operations?.appendAudit(userId, 'task.run.retry', run.id, 'success', `trace-${run.id}`, 'Task 创建新的不可变 Attempt')
      return this.deps.runs.getRun(tenantId, run.id)
    }
    const session = await this.deps.conversations.findSessionRow(run.sessionId)
    if (!session) throw authorizationDenied(`Session 不存在或不可访问：${run.sessionId}`)
    if (await this.deps.conversations.isRunRemoved(run.id)) throw stateConflict('这一轮对话已删除，不能重试')
    const workspaceType = this.deps.authorization
      ? await this.deps.authorization.workspaceTypeOf(session.workspaceId)
      : null
    // TW-10：共享会话按消息绑定 Agent——重试必须沿用原 Attempt Manifest 记录的
    // 固定版本（requireWritableRun 已完成写轨校验）。会话级绑定对未绑定讨论串
    // 恒为 null、对已绑定会话也可能与触发时成员版本漂移，不能回落；缺失即拒绝。
    // 群聊提问还没轮到就停止或派发失败的没有 Attempt：按提问要交给的 Agent 成员与自己选的附件重新准备。
    const undispatchedQuestion = lastAttempt ? null : await this.deps.conversations.getGroupQuestion(run.id)
    if (undispatchedQuestion && run.requestedBy === userId) {
      await this.dispatchGroupQuestion(run, { retry: true, authorizationContext })
      await this.deps.operations?.appendAudit(userId, 'run.retry', runId, 'success', `trace-${runId}`, '员工重新执行尚未开始的提问')
      return this.deps.runs.getRun(tenantId, run.id)
    }
    const manifestAgentVersionId = undispatchedQuestion && this.deps.agentMembers
      ? (await this.deps.agentMembers.requireAvailableAgentMemberVersion(session.workspaceId, undispatchedQuestion.agentMemberId)).agentVersionId
      : (lastAttempt?.manifest as RuntimeManifest | undefined)?.agent_version_id
    const agentVersionId = workspaceType === 'team'
      ? manifestAgentVersionId ?? null
      : session.agentVersionId
    if (workspaceType === 'team' && !manifestAgentVersionId) {
      throw requestInvalid('原运行缺少 Agent 版本记录，无法重试；请重新 @Agent 发起执行')
    }
    if (!agentVersionId) throw requestInvalid('Session 未绑定 Agent，无法重试')
    // 项目空间 S1：任务线程的重试同样受“同一时间只允许一个执行”约束。
    const taskThread = workspaceType === 'team' && Boolean(await this.deps.projectTasks?.resolveTaskThread(session.id))
    if (taskThread) await this.deps.projectTasks!.assertTaskThreadIdle(session.id)
    const additionalSkillReferences = session.selectedSkillReference
      ? [session.selectedSkillReference]
      : []
    const authorization = workspaceType === 'team'
      ? await this.deps.authorization?.authorizeTeamRunExecution({
          userId,
          workspaceId: session.workspaceId,
          agentVersionId,
          additionalSkillReferences,
          selectedSkillReference: session.selectedSkillReference,
          ...authorizationContext,
        })
      : await this.deps.authorization?.authorizeRuntime({
          userId,
          workspaceId: session.workspaceId,
          agentVersionId,
          additionalSkillReferences,
          selectedSkillReference: session.selectedSkillReference,
          ...authorizationContext,
        })
    const question = await this.deps.conversations.getRunQuestion(run.id)
    const prompt = question.content
    // 原提问者与引用从来源带过来：别人多次重试后，“我”仍指最初提问的人，通知也仍发给对方（GC-S2）。
    const origin = await this.deps.conversations.getRunOrigin(run.id)
    // “我”仍指原来提问的人，不是点重试的人；多次重试沿用上次执行固定的发问人（GC-S1），缺少的附件同样带过去（GC-S3）。
    const lastManifest = lastAttempt?.manifest as RuntimeManifest | undefined
    const groupConversation = workspaceType === 'team'
      ? {
          groupConversation: { askerUserId: origin.askerId, asker: lastManifest?.group_context?.asker },
          unavailableFiles: lastManifest?.input.unavailable_files,
        }
      : {}
    // 输入文件固定到已校验的来源 Attempt，而不是可变 current 指针（评审中2）。
    const fileIds = undispatchedQuestion?.fileIds
      ?? (this.deps.content ? await this.deps.content.getRunInputFileIds(run.id, run.currentAttemptId) : [])
    // TW-10：他人重试 = 发起人变更。执行身份契约要求
    // run.requested_by === manifest.user_context.user_id（assertCurrentRunAuthorization
    // 与成果发布共用），因此跨成员「重新运行」不在原 Run 上叠加 Attempt，
    // 而是在同一共享会话中创建属于当前操作者的新 Run：沿用原 Run 的提问与
    // 固定 Agent 版本，授权、审计、成果归因全部以当前操作者为准。
    // 幂等键绑定来源 Run + 当前 Attempt 代际（评审中2）：同一次逻辑重试的
    // 重放返回同一个新 Run；来源 Run 产生新 Attempt 后再重试必须创建新的
    // child，而不是静默返回上一代已结束的结果。
    if (run.requestedBy !== userId) {
      const retried = await this.deps.runs.createRun({
        tenantId,
        sessionId: session.id,
        requestedBy: userId,
        idempotencyKey: `retry-of-${run.id}-${run.currentAttemptId ?? 'none'}`,
        originalAskerId: origin.askerId,
        ...(taskThread ? { requireIdleSession: { conflictMessage: TASK_THREAD_BUSY } } : {}),
        ...(clientTerminal ? { clientTerminal } : {}),
      })
      if (retried.currentAttemptId || retried.status !== 'queued') return retried
      await this.dispatcher.failUndispatchedRun(retried, async () => {
        // 新 Run 的用户消息：成果归因、getRunQuestion 与共享线程展示都依赖它；
        // 发送者是本次操作者，不是原 Run 发起人。提问卡片上的回答仍并入卡片、仍是原来作答的人说的（GC-S3）。
        await this.deps.conversations.appendMessage({
          sessionId: session.id,
          runId: retried.id,
          role: 'user',
          content: prompt,
          senderUserId: origin.answererId ?? userId,
          messageId: `message-user-${retried.id}`,
          replyToMessageId: origin.replyToMessageId,
          merged: origin.answererId !== null,
          handedOff: origin.handedOff,
        })
        const context = await this.conversationContext(session.id, retried.id)
        await this.dispatcher.dispatch(retried, {
          prompt,
          workspaceId: session.workspaceId,
          agentVersionId,
          userId,
          fileIds,
          authorization,
          additionalSkillReferences,
          selectedSkillReference: session.selectedSkillReference,
          history: context.history,
          conversationSummary: context.summary,
          // 重试由人发起：团队空间与原运行一样装配项目任务工具（S6）。
          projectTaskToolMode: workspaceType === 'team' ? 'read-write' : 'none',
          personalConversation: workspaceType === 'personal',
          ...groupConversation,
        })
      })
      await this.deps.operations?.appendAudit(userId, 'run.retry', retried.id, 'success', `trace-${retried.id}`, `员工重新发起共享运行（来源 ${run.id}）`)
      return this.deps.runs.getRun(tenantId, retried.id)
    }
    const context = await this.conversationContext(session.id, run.id)
    const continued = await withContinuationOutputs(
      this.deps.conversations,
      context.history,
      run.id,
      question,
    )
    await this.dispatcher.dispatch(run, {
      prompt,
      message: continued.message,
      workspaceId: session.workspaceId,
      agentVersionId,
      userId,
      fileIds,
      authorization,
      additionalSkillReferences,
      selectedSkillReference: session.selectedSkillReference,
      history: continued.history,
      conversationSummary: context.summary,
      limits: lastAttempt?.manifest
        ? manifestLimitsForRetry(lastAttempt.manifest as unknown as RuntimeManifest)
        : undefined,
      projectTaskToolMode: workspaceType === 'team' ? 'read-write' : 'none',
      personalConversation: workspaceType === 'personal',
      ...groupConversation,
    })
    await this.deps.operations?.appendAudit(userId, 'run.retry', runId, 'success', `trace-${runId}`, '员工创建新的不可变 Attempt')
    return this.deps.runs.getRun(tenantId, run.id)
  }

  async recoverAfterServiceRestart() {
    const recovery = await this.deps.runs.recoverAfterRestart(tenantId, runtimeId)
    for (const item of recovery.failed) {
      await this.deps.operations?.appendAudit(
        'system',
        'run.recovered-after-restart',
        item.runId,
        'failed',
        `trace-recovery-${item.runId}`,
        `Attempt ${item.attemptId} 因服务重启终止`,
      )
    }
    for (const item of recovery.settled) {
      await this.deps.operations?.appendAudit(
        'system',
        'run.recovered-after-restart',
        item.runId,
        item.status === 'succeeded' ? 'success' : 'failed',
        `trace-recovery-${item.runId}`,
        `服务中断时 Attempt ${item.attemptId} 已结束（${item.status}），补写 Run 状态`,
      )
    }
    for (const runId of recovery.undispatched ?? []) {
      await this.deps.operations?.appendAudit(
        'system',
        'run.recovered-after-restart',
        runId,
        'failed',
        `trace-recovery-${runId}`,
        '服务重启时 Run 尚未创建 Attempt，已终止',
      )
    }
    for (const item of recovery.queued) {
      const persisted = item.attempt.manifest as unknown as RuntimeManifest
      const manifest = normalizePersistedRuntimeManifest(persisted)
      if (!persisted.budget) {
        const compiled = compileRuntimeManifest(manifest)
        await this.deps.runs.upgradeQueuedAttemptManifest(
          tenantId,
          item.attempt.id,
          JSON.parse(compiled.canonicalJson) as JsonObject,
          compiled.sha256,
        )
      }
      this.scheduler.enqueue(item.run, manifest)
    }
    for (const run of recovery.awaiting ?? []) this.groupQuestions.resume(run)
    return { failed: recovery.failed.length + (recovery.undispatched?.length ?? 0), settled: recovery.settled.length, resumedQueued: recovery.queued.length + (recovery.awaiting?.length ?? 0) }
  }

  /**
   * Write-track gate for run mutations (cancel/retry). TW-10 shared sessions
   * treat a Run as part of the shared discussion: any member with write-track
   * role (owner/admin/member) may cancel or retry it — not only the original
   * requester. requireSessionAccess('write') enforces the team role set and
   * rejects viewers, removed members and archived workspaces; for
   * personal/standalone sessions it still requires the session creator, so
   * the personal-space contract is unchanged.
   */
  private async requireWritableRun(runId: string, userId: string) {
    const run = await this.deps.runs.getRun(tenantId, runId)
    if (!run) throw accessDenied(`Run 不存在或不可访问：${runId}`)
    if (run.sessionId) await this.requireSessionAccess(run.sessionId, userId, 'write')
    else {
      if (!this.deps.tasks || !this.deps.authorization) throw new AuthorizationCheckUnavailableError()
      const task = await this.deps.tasks.getTask(tenantId, run.taskId)
      if (!task || task.requestedBy !== userId || !task.workspaceId) throw authorizationDenied('Task 不存在或不可访问')
      await this.deps.authorization.authorizeWorkbench({ userId, workspaceId: task.workspaceId })
    }
    return run
  }
}

/** GC-S2：回复的消息；归属与范围在写入前核对。 */
function assertReplyToMessageId(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !value.trim()) throw requestInvalid('replyToMessageId 必须是非空字符串')
  return value
}

/** D38：@ 同事的接收人列表；成员资格在写入事务内按现任成员复核。 */
function assertMentionedUserIds(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim())) {
    throw requestInvalid('mentionedUserIds 必须是用户标识数组')
  }
  if (value.length > 50) throw requestInvalid('一条消息最多 @ 50 位同事')
  return [...new Set(value as string[])]
}
