import { randomUUID } from 'node:crypto'

import { backgroundLaneMaxConcurrent } from '../../../domain/background-lanes.ts'
import { autoReplyLimits, autoReplyRunPrompt, decideAutoReply, suggestedPromptMaxChars, type AutoReplyDecision } from '../../../domain/group-auto-reply.ts'
import { headOf, type HistoryMessage } from '../../../domain/conversation-context.ts'
import { notifyWorkspaceActivity } from '../../../infrastructure/events/workspace-activity-notifier.ts'
import { GROUP_ASSISTANT_AGENT_ID } from '../../runtime/builtin-tools.ts'
import { sha256 } from '../../runtime/canonical-json.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import { withoutUnmentionedLinks } from '../../runtime/web-fetch-check.ts'
import type { RunRecord } from '../run-types.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import { groupKnowledgeQuery, type AttemptDispatcher } from './attempt-dispatcher.ts'
import type { RunCancellation } from './run-cancellation.ts'
import { runtimeId, tenantId, type AutoReplyRecordPort, type OrchestrationDependencies } from './orchestration-dependencies.ts'

/** 到点、过期与截止的兜底扫描；停顿 5 秒的另外唤醒。 */
const sweepIntervalMs = 30_000
/** 名额被别的后台任务占着时隔这么久再看一次。 */
const laneRetryMs = 5_000

/**
 * 群助手自动回复的执行（群聊协作方案 8.3～8.6，GC-S5）。到点的记录逐条领取，走同一条 dispatcher → scheduler →
 * Runtime Adapter → DSH 链路；这个执行没有会话、不带工具，模型只给出判断，由平台核对后写入群聊。记录、复核与写入在
 * workbench 的 PostgresGroupAutoReplyService，这里负责时间、名额和执行。
 */
export class GroupAutoReplyEntry {
  private readonly deps: OrchestrationDependencies
  private readonly records: AutoReplyRecordPort
  private readonly dispatcher: AttemptDispatcher
  private readonly budget: AttemptBudget
  private readonly cancellation: RunCancellation
  private readonly timers = new Set<NodeJS.Timeout>()
  private readonly dispatches = new Set<Promise<void>>()
  private sweep?: NodeJS.Timeout
  private processing: Promise<void> | null = null
  private again = false
  private closed = false

  constructor(deps: OrchestrationDependencies, records: AutoReplyRecordPort, dispatcher: AttemptDispatcher, budget: AttemptBudget, cancellation: RunCancellation) {
    this.deps = deps
    this.records = records
    this.dispatcher = dispatcher
    this.budget = budget
    this.cancellation = cancellation
  }

  /** 服务启动后开始处理；重启前留下的记录接着处理。 */
  start(): void {
    this.sweep = setInterval(() => this.wake(), sweepIntervalMs)
    this.sweep.unref()
    this.wake()
  }

  /** 停止领取，等正在准备的执行收尾；没处理的记录留在库里，下次启动接着处理。 */
  async close(): Promise<void> {
    this.closed = true
    clearInterval(this.sweep)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    await this.settled()
  }

  /** 等到当前的处理与派发都结束（停机与测试）。 */
  async settled(): Promise<void> {
    while (this.processing || this.dispatches.size) await Promise.allSettled([this.processing, ...this.dispatches])
  }

  wake(delayMs = 0): void {
    if (this.closed) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.process()
    }, delayMs)
    timer.unref()
    this.timers.add(timer)
  }

  /** 同一时间只处理一轮；处理期间又被唤醒的，结束后再来一轮。 */
  private process(): void {
    if (this.closed) return
    if (this.processing) {
      this.again = true
      return
    }
    this.processing = this.runOnce()
      .catch((error: unknown) => console.error('group auto reply processing failed', error))
      .finally(() => {
        this.processing = null
        if (!this.again) return
        this.again = false
        this.process()
      })
  }

  private async runOnce(): Promise<void> {
    const { workspaceIds, runIds } = await this.records.settle()
    for (const runId of runIds) await this.stop(runId)
    for (const workspaceId of new Set([...workspaceIds, ...await this.records.searchingWorkspaces()])) notifyWorkspaceActivity(workspaceId)
    while (!this.closed) {
      const next = await this.records.nextDue()
      if (!next) return
      const lane = await this.deps.runs.backgroundLaneUsage(tenantId, runtimeId, 'group-auto-reply', backgroundLaneMaxConcurrent['group-auto-reply'])
      if (!lane.exists || !lane.accepting || lane.running >= lane.allowed || lane.backgroundFull) {
        // 名额只被占着的过一会儿再看；没有名额或暂停接活时等扫描，超时后按过期处理。
        if (lane.accepting && lane.allowed > 0) this.wake(laneRetryMs)
        return
      }
      if (await this.blockedByPolicy(next)) {
        await this.records.end({ id: next.id }, 'cancelled')
        continue
      }
      const claimed = await this.records.claim(next.id, next.messageIds, (transaction, record) => this.deps.runs.createRun({
        tenantId,
        sessionId: null,
        workspaceId: record.workspaceId,
        requestedBy: record.askerUserId,
        idempotencyKey: next.id,
        taskSourceType: 'system',
        taskSourceRef: `group-auto-reply:${next.id}`,
        taskCorrelationKey: next.id,
        taskRequestDigest: sha256(JSON.stringify(['group-auto-reply/v1', next.id])),
      }, transaction))
      if (claimed) this.dispatchInBackground(claimed)
    }
  }

  /** 含密钥的发言不交给模型。讨论消息发出时不检查，在建立执行前检查。 */
  private async blockedByPolicy(next: { id: string; sessionId: string; askerUserId: string; messageIds: string[] }): Promise<boolean> {
    const text = joined(await this.deps.conversations.getMessagesByIds(next.messageIds))
    if (!text) return true
    const policy = await this.deps.inputPolicy?.check({
      userId: next.askerUserId, entry: 'conversation', sessionId: next.sessionId, text, dedupeKey: next.id,
    })
    return policy?.blocked === true
  }

  private dispatchInBackground(run: RunRecord): void {
    const task = this.dispatcher.failUndispatchedRun(run, () => this.dispatch(run))
      .catch(async (error: unknown) => {
        console.warn('group auto reply was not started', run.id, error instanceof Error ? error.message : error)
        await this.records.end({ runId: run.id }, 'failed')
        this.wake()
      })
      .catch((error: unknown) => console.error('group auto reply could not be settled', run.id, error))
      .finally(() => this.dispatches.delete(task))
    this.dispatches.add(task)
  }

  private async dispatch(run: RunRecord): Promise<void> {
    const record = await this.records.runningByRun(run.id)
    if (!record) throw new Error('自动回复已取消')
    if (!this.deps.authorization) throw new Error('授权服务未接线')
    const { workspaceId, sessionId, askerUserId, agentVersionId } = record
    const authorization = await this.deps.authorization.authorizeTeamRunExecution({
      userId: askerUserId, workspaceId, agentVersionId, requireAgentMember: true,
    })
    const [question, discussion, colleagues, project] = await Promise.all([
      this.deps.conversations.getMessagesByIds(record.messageIds),
      this.deps.conversations.getDiscussionBefore(record.messageIds),
      this.deps.agentRecommendations?.colleaguesInGroup({ workspaceId, askerUserId, agentId: GROUP_ASSISTANT_AGENT_ID }) ?? [],
      this.deps.projectTasks?.resolveProjectContext(workspaceId),
    ])
    const asked = joined(question)
    if (!asked) throw new Error('提问已删除')
    const knowledge = await this.deps.knowledge?.resolveContext({
      sessionId, workspaceId, userId: askerUserId, agentVersionId, query: asked,
      fallbackQuery: await groupKnowledgeQuery(this.deps.inputPolicy, asked, discussion, { sender: question[0]!.sender ?? '', agentNames: [] }),
    })
    // 知识库不可用时不能说“没有查到”或“答不上”，按失败处理（8.3）。连接停用、未配置是配置状态，不写失败审计（第 11 节）。
    if (knowledge?.status === 'unavailable') {
      if (knowledge.failureReason !== 'not_configured') {
        await this.deps.operations?.appendAudit(
          askerUserId, 'knowledge.retrieve.unavailable', run.id, 'failed', `trace-${run.id}`,
          `企业知识库不可用，本次自动回复未执行（${knowledge.failureReason ?? 'unknown'}）`,
        )
      }
      throw new Error('企业知识库不可用')
    }
    const prompt = autoReplyRunPrompt({
      question,
      discussion,
      knowledge: (knowledge?.citations ?? []).map(citation => ({
        knowledgeBaseId: citation.knowledgeBaseId,
        knowledgeBaseName: citation.knowledgeBaseName,
        documentId: citation.externalDocumentId,
        title: citation.title,
        fileName: citation.fileName,
        updatedAt: citation.documentUpdatedAt,
        excerpt: citation.excerpt,
      })),
      knowledgeSearched: knowledge?.status === 'ok',
      brief: project?.brief ? { content: project.brief.content, dueDate: project.brief.due_date } : null,
      colleagues,
    }, this.deps.timezone)
    await this.records.saveInputs(run.id, prompt.inputs)

    const route = await this.deps.models.resolveDefaultRoute()
    const runtimePolicy = await this.deps.operations?.getRuntimePolicy(runtimeId)
    const limits = {
      ...autoReplyLimits,
      timeout_seconds: Math.min(autoReplyLimits.timeout_seconds, runtimePolicy?.timeoutSeconds ?? autoReplyLimits.timeout_seconds),
    }
    const manifest: RuntimeManifest = {
      manifest_version: '1.0',
      purpose: 'group-auto-reply',
      run_id: run.id,
      attempt_id: `attempt-${randomUUID()}`,
      task_id: run.taskId,
      session_id: null,
      workspace_id: workspaceId,
      agent_version_id: agentVersionId,
      timezone: this.deps.timezone,
      agent_configuration: { system_prompt: prompt.systemPrompt, skill_instructions: [] },
      user_context: { user_id: askerUserId, tenant_id: tenantId, role_ids: authorization.roleIds },
      principal_context: await this.dispatcher.principalContextForRun(
        run, authorization.executorPrincipalId, authorization.executorAuthorizationVersion,
      ),
      permission_policy: { approval_mode: 'never', network_policy: 'deny', write_policy: 'deny' },
      skills: [],
      tools: [],
      data_scopes: authorization.dataScopes,
      knowledge_context: [],
      input: { message: prompt.message, file_mounts: [] },
      budget: await this.budget.manifest(run, limits),
      limits,
      created_at: new Date().toISOString(),
      trace_id: `trace-${run.id}`,
    }
    await this.dispatcher.submit(run, manifest, route, {}, { requireUndispatched: true })
  }

  /** 启动前复核（8.5）：不再适用时直接停止，不算失败。 */
  async recheck(runId: string): Promise<boolean> {
    if (await this.records.recheck(runId)) return true
    await this.stop(runId)
    return false
  }

  /** 执行结束：核对模型的原始输出并写入群聊；不是自动回复或已经结束的不处理。可重复调用。 */
  async onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', rawOutput: string): Promise<void> {
    const record = await this.records.runningByRun(run.id)
    if (!record) return
    if (status !== 'succeeded') {
      await this.records.end({ runId: run.id }, status)
    } else {
      const question = await this.deps.conversations.getMessagesByIds(record.messageIds)
      const decision = decideAutoReply(rawOutput, record.inputs, joined(question))
      if (decision) await this.write(run.id, record.sessionId, await this.withoutInventedLinks(decision, question, record.messageIds))
      else await this.records.end({ runId: run.id }, 'failed')
    }
    this.wake()
  }

  private write(runId: string, sessionId: string, decision: AutoReplyDecision): Promise<void> {
    return this.records.finish(runId, decision, async transaction => {
      if (decision.outcome !== 'recommend') return
      await this.deps.agentRecommendations?.recordForAutoReply(transaction, { runId, sessionId, reason: decision.text, agents: decision.agents })
    })
  }

  /** 预填的问题只能带群里说过的网址，与 `recommend_agents` 相同。 */
  private async withoutInventedLinks(decision: AutoReplyDecision, question: HistoryMessage[], messageIds: string[]): Promise<AutoReplyDecision> {
    if (decision.outcome !== 'recommend') return decision
    const said = { input: {
      message: joined(question),
      conversation_history: await this.deps.conversations.getDiscussionBefore(messageIds),
      file_mounts: [],
    } }
    return {
      ...decision,
      agents: decision.agents.map(agent => ({ ...agent, suggestedPrompt: headOf(withoutUnmentionedLinks(agent.suggestedPrompt, said), suggestedPromptMaxChars) })),
    }
  }

  /** 停止不再需要的执行；Runtime 里没有它时直接收为取消。 */
  private async stop(runId: string): Promise<void> {
    const result = await this.deps.runtime.cancel(runId, 'system', 'system_revoke')
    if (result.accepted) return
    await this.cancellation.convergeCancelledRun(runId, run => ({
      attemptId: run.currentAttemptId, displayMessage: '自动回复已取消', safeMetadata: { reason: '自动回复已取消' },
    }))
  }
}

function joined(messages: readonly HistoryMessage[]): string {
  return messages.map(message => message.content).join('\n').trim()
}
