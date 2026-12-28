import type { ConversationContext } from '../../../domain/conversation-context.ts'
import { stateConflict } from '../../../domain/request-errors.ts'
import type { GroupRecommendation } from '../../agent/agent-recommendation-service.ts'
import type { MergedRunActor, MergedRunSession, MergedRunStarter } from './merged-run-starter.ts'
import type { OrchestrationDependencies } from './orchestration-dependencies.ts'

/**
 * 群里推荐上的“交给它”（GC-S4，功能规则 2.4）。交给 Agent 的是提问者的原问题，不改写；点击的人是发起人，附件用
 * 提问者那次的。同一次推荐只能交给其中一位。
 */
export class RecommendationHandoffEntry {
  private readonly deps: OrchestrationDependencies
  private readonly starter: MergedRunStarter

  constructor(deps: OrchestrationDependencies, starter: MergedRunStarter) {
    this.deps = deps
    this.starter = starter
  }

  /** `accepted` 为 false 表示先前已经交出，这次没有执行。 */
  async handOff(
    recommendation: GroupRecommendation,
    session: MergedRunSession,
    actor: MergedRunActor,
    loadContext: (runId: string) => Promise<ConversationContext>,
  ): Promise<{ accepted: boolean }> {
    const { agentName, runId } = recommendation
    if (recommendation.privateOnly) throw stateConflict(`这个问题涉及个人信息，只能由提问者和${agentName}单聊`)
    if (recommendation.handedOff) return { accepted: false }
    if (!recommendation.agentMemberId || !this.deps.agentMembers) throw stateConflict(`${agentName}已不在群里或已停用`)

    const { conversations } = this.deps
    const [question, origin] = await Promise.all([conversations.getRunQuestion(runId), conversations.getRunOrigin(runId)])
    const run = await this.starter.start(session, actor, {
      key: `handoff-${recommendation.id}`,
      agentMemberId: recommendation.agentMemberId,
      prompt: question.content,
      sourceRunId: runId,
      askerUserId: origin.askerId,
      // 原问题由谁说的就算谁的；来源是代答时，仍是代答的人替提问者说的。
      senderUserId: origin.answererId ?? origin.askerId,
      // 回复上方引用原问题；来源本身是并入的消息（回答）时，引用它所回答的那条提问。
      replyToMessageId: origin.answererId === null ? origin.questionMessageId : origin.replyToMessageId,
      handedOff: true,
      audit: `员工把问题交给 ${agentName}`,
      accept: createRun => this.deps.agentRecommendations!.acceptHandoff({ recommendationId: recommendation.id, userId: actor.userId }, createRun),
    }, loadContext)
    return { accepted: run !== null }
  }
}
