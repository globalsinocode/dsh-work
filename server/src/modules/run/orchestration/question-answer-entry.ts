import type { ConversationContext } from '../../../domain/conversation-context.ts'
import { stateConflict } from '../../../domain/request-errors.ts'
import type { GroupQuestionView } from '../../../domain/types.ts'
import { composeQuestionAnswer, parseQuestionResponses } from '../../../domain/user-question-answer.ts'
import type { GroupQuestion } from '../../agent/agent-user-question-service.ts'
import type { MergedRunActor, MergedRunSession, MergedRunStarter } from './merged-run-starter.ts'
import type { OrchestrationDependencies } from './orchestration-dependencies.ts'

/** 回答的结果：`accepted` 为 false 时 `question` 里是先前已受理的那份回答。 */
export interface QuestionAnswerResult {
  accepted: boolean
  question: GroupQuestionView
}

/**
 * 群里提问卡片上的回答（GC-S3，功能规则 2.5）。回答在提问所在的讨论里发起新的执行：作答的人是发起人，
 * 原提问者不变，附件用提问那次执行的；只受理第一份。
 */
export class QuestionAnswerEntry {
  private readonly deps: OrchestrationDependencies
  private readonly starter: MergedRunStarter

  constructor(deps: OrchestrationDependencies, starter: MergedRunStarter) {
    this.deps = deps
    this.starter = starter
  }

  async answer(
    question: GroupQuestion,
    session: MergedRunSession,
    input: MergedRunActor & {
      responses: unknown
      /** 补充说明里 @ 的同事，照常提醒。 */
      mentionedUserIds: string[]
    },
    loadContext: (runId: string) => Promise<ConversationContext>,
  ): Promise<QuestionAnswerResult> {
    const { view } = question
    if (view.answer) return { accepted: false, question: view }
    const responses = parseQuestionResponses(view.questions, input.responses)
    if (!question.agentMemberId || !this.deps.agentMembers) throw stateConflict('提问的 Agent 已不在群里，不能回答')

    const run = await this.starter.start(session, input, {
      key: `answer-${view.id}`,
      agentMemberId: question.agentMemberId,
      prompt: composeQuestionAnswer(view.questions, responses),
      sourceRunId: view.runId,
      askerUserId: view.askedUserId,
      senderUserId: input.userId,
      replyToMessageId: question.replyMessageId,
      mentionedUserIds: input.mentionedUserIds,
      audit: input.userId === view.askedUserId ? '员工回答 Agent 的提问' : `员工代 ${view.askedUserName} 回答 Agent 的提问`,
      accept: createRun => this.deps.agentQuestions!.accept({ questionId: view.id, userId: input.userId, answer: { responses } }, createRun),
    }, loadContext)
    return {
      accepted: run !== null,
      question: (await this.deps.agentQuestions!.findForGroup(view.id))?.view ?? view,
    }
  }
}
