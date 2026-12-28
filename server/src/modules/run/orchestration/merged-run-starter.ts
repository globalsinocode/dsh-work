import { createHash } from 'node:crypto'

import type { DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import type { ConversationContext } from '../../../domain/conversation-context.ts'
import type { ClientTerminal } from '../../../domain/usage-analytics.ts'
import type { SessionAuthorizationContext } from '../../authorization/postgres-authorization-service.ts'
import { notifyRunEvent } from '../run-event-notifier.ts'
import type { RunRecord } from '../run-types.ts'
import type { AttemptDispatcher } from './attempt-dispatcher.ts'
import { tenantId, type OrchestrationDependencies } from './orchestration-dependencies.ts'

export interface MergedRunSession {
  id: string
  workspaceId: string
  selectedSkillReference?: string | null
}

/** 点按钮的员工：这次执行的发起人，权限按这位算。 */
export interface MergedRunActor {
  userId: string
  authorizationContext?: SessionAuthorizationContext
  clientTerminal?: ClientTerminal
}

export interface MergedRunRequest {
  /** 受理的事项，用于幂等键与数据防护去重，例如 `answer-<提问>`。 */
  key: string
  agentMemberId: string
  prompt: string
  /** 附件取这次执行的；已移除的不带，并告诉 Agent 缺了哪些。 */
  sourceRunId: string
  askerUserId: string
  /** 并入的消息算谁说的。 */
  senderUserId: string
  replyToMessageId: string | null
  /** 内容就是原问题（“交给它”）：不再进后续历史。 */
  handedOff?: boolean
  mentionedUserIds?: string[]
  audit: string
  /** 在建立执行的同一事务里记下受理；已被别人受理时返回 null，不执行。 */
  accept: (createRun: (transaction: DatabaseTransaction, previousRunId: string | null) => Promise<RunRecord>) => Promise<RunRecord | null>
}

/**
 * 群里点按钮发起的执行：提问卡片上的回答（GC-S3）与“交给它”（GC-S4）。内容存为并入的消息，不显示成发言；
 * 原提问者不变。
 *
 * 先检查再受理：使用权限、数据防护、Runtime 与附件都通过后，才在建立执行的同一事务里记下受理；多人同时点只受理
 * 第一个。之后没能建立 Attempt 时执行记为失败，按钮随之恢复。
 */
export class MergedRunStarter {
  private readonly deps: OrchestrationDependencies
  private readonly dispatcher: AttemptDispatcher

  constructor(deps: OrchestrationDependencies, dispatcher: AttemptDispatcher) {
    this.deps = deps
    this.dispatcher = dispatcher
  }

  /** 返回建立的执行；已被别人受理时为 null。 */
  async start(
    session: MergedRunSession,
    actor: MergedRunActor,
    request: MergedRunRequest,
    loadContext: (runId: string) => Promise<ConversationContext>,
  ): Promise<RunRecord | null> {
    const { workspaceId } = session
    const { userId } = actor
    const { prompt } = request
    const { agentVersionId } = await this.deps.agentMembers!.requireAvailableAgentMemberVersion(workspaceId, request.agentMemberId)
    const policy = await this.deps.inputPolicy?.check({
      userId, entry: 'conversation', sessionId: session.id, text: prompt,
      dedupeKey: `${request.key}-${createHash('sha256').update(prompt).digest('hex')}`,
    })
    if (policy?.blocked) throw this.deps.inputPolicy!.blockedError()
    const additionalSkillReferences = session.selectedSkillReference ? [session.selectedSkillReference] : []
    const authorization = await this.deps.authorization?.authorizeRuntime({
      userId,
      workspaceId,
      agentVersionId,
      additionalSkillReferences,
      selectedSkillReference: session.selectedSkillReference ?? undefined,
      ...actor.authorizationContext,
    })
    await this.deps.runtime.assertAvailable?.()
    const files = await this.deps.content?.listRunInputFiles(request.sourceRunId) ?? []
    const preparedFiles = await this.deps.content?.prepareRuntimeFiles({
      sessionId: session.id, userId, fileIds: files.map(file => file.id), skipUnavailable: true,
    }) ?? []
    const available = new Set(preparedFiles.map(file => file.fileId))

    const run = await request.accept((transaction, previousRunId) => this.deps.runs.createRun({
      tenantId,
      sessionId: session.id,
      requestedBy: userId,
      // 上一次没能执行时，再次受理要建立新的执行，不能按幂等键取回失败的那次。
      idempotencyKey: `${request.key}-${previousRunId ?? 'first'}`,
      originalAskerId: request.askerUserId,
      ...(actor.clientTerminal ? { clientTerminal: actor.clientTerminal } : {}),
    }, transaction))
    if (!run) return null
    notifyRunEvent(run.id)
    await this.dispatcher.failUndispatchedRun(run, async () => {
      await this.deps.conversations.appendMessage({
        sessionId: session.id,
        runId: run.id,
        role: 'user',
        content: prompt,
        senderUserId: request.senderUserId,
        messageId: `message-user-${run.id}`,
        replyToMessageId: request.replyToMessageId,
        ...(request.mentionedUserIds ? { mentionedUserIds: request.mentionedUserIds } : {}),
        merged: true,
        handedOff: request.handedOff,
      })
      const context = await loadContext(run.id)
      await this.dispatcher.dispatch(run, {
        prompt,
        workspaceId,
        agentVersionId,
        userId,
        fileIds: preparedFiles.map(file => file.fileId),
        preparedFiles,
        unavailableFiles: files.filter(file => !available.has(file.id)).map(file => file.name),
        authorization,
        additionalSkillReferences,
        selectedSkillReference: session.selectedSkillReference,
        history: context.history,
        conversationSummary: context.summary,
        projectTaskToolMode: 'read-write',
        personalConversation: false,
        groupConversation: { askerUserId: request.askerUserId },
        knowledgeInBackground: true,
      })
    })
    await this.deps.operations?.appendAudit(userId, 'run.create', run.id, 'success', `trace-${run.id}`, request.audit)
    return run
  }
}
