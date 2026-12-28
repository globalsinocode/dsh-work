import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AgentUserQuestionItem, AgentUserQuestionView, GroupQuestionView, UserQuestionResponse } from '../../domain/types.ts'
import { describeQuestions } from '../../domain/user-question-answer.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { PlatformToolError, toolPreconditionFailed } from '../runtime/platform-tool-contract.ts'
import { runAcceptedSql } from './accepted-run.ts'

const MAX_QUESTIONS = 3
const MAX_ID_LENGTH = 40
const MAX_QUESTION_LENGTH = 200
const MAX_HEADER_LENGTH = 20
const MIN_OPTIONS = 2
const MAX_OPTIONS = 6
const MAX_LABEL_LENGTH = 40
const MAX_DESCRIPTION_LENGTH = 120

export type { AgentUserQuestionView }

/** 受理的回答：在卡片上作答，或原提问者直接“回复”这条提问（只留正文开头）。 */
export type AcceptedAnswer = { responses: UserQuestionResponse[] } | { text: string }

/** 群里的一次提问，供回答时使用。 */
export interface GroupQuestion {
  view: GroupQuestionView
  workspaceId: string
  sessionId: string
  /** 提问的 Agent 在群里的成员；已移出时为 null。 */
  agentMemberId: string | null
  /** 提问所在的回复；Agent 只提问、没有写回复时为 null。 */
  replyMessageId: string | null
}

interface GroupQuestionRow {
  id: string
  runId: string
  questions: AgentUserQuestionItem[]
  askedUserId: string
  askedUserName: string
  answer: { responses?: UserQuestionResponse[]; text?: string } | null
  answeredBy: string | null
  answererName: string | null
  workspaceId: string
  sessionId: string
  agentMemberId: string | null
  replyMessageId: string | null
}

/**
 * Agent 向员工提问（功能规则 2.5）。
 *
 * `ask_user` 只登记问题：卡片挂在该 Run 最后一条回复下，员工作答后作为同一会话的下一条消息发出，
 * 由新的 Run 接着处理。平台不挂起、不恢复原 Attempt，因此不需要检查点，也不阻塞 DSH Worker。
 *
 * 群聊（GC-S3）中卡片全体成员可见，只受理第一份回答。受理记录指向的执行没有 Attempt 就已失败或取消时
 * 按未受理处理（派发失败、受理后服务重启），卡片恢复可答。
 */
export class AgentUserQuestionService {
  private readonly database: DatabaseClient

  constructor(database: DatabaseClient) {
    this.database = database
  }

  /**
   * 校验后登记 1～3 个问题；同一 Attempt 再次调用替换上一组。
   * Attempt 已取消时不写入：提交前再查一次，取消发生在写入途中则整组回滚。
   */
  async ask(manifest: RuntimeManifest, input: Record<string, unknown>, signal?: AbortSignal) {
    assertAlive(signal)
    if (manifest.purpose || !manifest.session_id || !manifest.agent_version_id) {
      throw toolPreconditionFailed('向员工提问只用于员工发起的对话')
    }
    const questions = normalizeQuestions(input['questions'])
    assertAlive(signal)
    await this.database.begin(async transaction => {
      await transaction`delete from agent_user_questions where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id}`
      await transaction`
        insert into agent_user_questions (
          id, tenant_id, run_id, attempt_id, session_id, asked_user_id, source_agent_version_id, questions
        )
        -- 被提问的是原提问者：由别人代答或重试的执行，发起人不是最初问这件事的人（GC-S3）。
        select ${`agent-user-question-${randomUUID()}`}, r.tenant_id, r.id, ${manifest.attempt_id},
               ${manifest.session_id}, coalesce(r.original_asker_id, r.requested_by), ${manifest.agent_version_id},
               ${transaction.json(questions as unknown as Parameters<typeof transaction.json>[0])}
          from runs r
         where r.tenant_id = ${tenantId} and r.id = ${manifest.run_id}
      `
      assertAlive(signal)
    })
    return {
      asked: questions.map(question => question.id),
      note: '问题已作为卡片显示在你的回复下方。现在结束本轮：不要再调用工具，也不要替员工假设答案；回复只用一两句话说明需要员工确认什么、为什么需要。员工作答后，回答会作为下一条消息发给你。',
    }
  }

  /** 会话详情的提问卡片：只取各 Run 当前 Attempt 的记录，且只给被提问的员工本人看。 */
  async loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentUserQuestionView[]> {
    if (!runIds.length) return []
    const rows = await this.database<Array<{ id: string; runId: string; questions: AgentUserQuestionItem[] }>>`
      select q.id, q.run_id as "runId", q.questions
        from agent_user_questions q
        join runs r on r.tenant_id = q.tenant_id and r.id = q.run_id and r.current_attempt_id = q.attempt_id
       where q.tenant_id = ${tenantId} and q.run_id = any(${runIds})
         and q.asked_user_id = ${viewerUserId}
       order by r.created_at
    `
    return rows.map(row => ({ id: row.id, runId: row.runId, questions: row.questions }))
  }

  /** 群聊时间线的提问卡片：各 Run 当前 Attempt 的提问，执行正常结束后才出现（执行中还可能换成另一组问题）。 */
  async loadForGroup(runIds: string[]): Promise<GroupQuestion[]> {
    if (!runIds.length) return []
    return (await this.selectGroupQuestions(this.database`q.run_id = any(${runIds})`)).map(toGroupQuestion)
  }

  async findForGroup(questionId: string): Promise<GroupQuestion | null> {
    const [row] = await this.selectGroupQuestions(this.database`q.id = ${questionId}`)
    return row ? toGroupQuestion(row) : null
  }

  /** 原提问者直接“回复”一条还没有回答的提问，并交给提问的那个 Agent 时，返回这次提问。 */
  async findOpenByReply(input: { messageId: string; userId: string; agentId: string }): Promise<string | null> {
    const [row] = await this.database<Array<{ id: string }>>`
      select q.id
        from messages m
        join agent_user_questions q on q.tenant_id = m.tenant_id and q.run_id = m.run_id
        join runs r on r.tenant_id = q.tenant_id and r.id = q.run_id and r.current_attempt_id = q.attempt_id
          and r.status = 'succeeded'
        join agent_versions av on av.tenant_id = q.tenant_id and av.id = q.source_agent_version_id
       where m.tenant_id = ${tenantId} and m.id = ${input.messageId} and m.role = 'assistant'
         and q.asked_user_id = ${input.userId} and av.agent_id = ${input.agentId}
         and not ${answered(this.database)}
    `
    return row?.id ?? null
  }

  /** 引用 Agent 的提问时附上的问题与选项；这次执行没有提问时为 null。 */
  async describeForRun(runId: string): Promise<string | null> {
    const [row] = await this.database<Array<{ questions: AgentUserQuestionItem[] }>>`
      select q.questions from agent_user_questions q
        join runs r on r.tenant_id = q.tenant_id and r.id = q.run_id and r.current_attempt_id = q.attempt_id
          and r.status = 'succeeded'
       where q.tenant_id = ${tenantId} and q.run_id = ${runId}
    `
    return row ? describeQuestions(row.questions) : null
  }

  /**
   * 受理第一份回答：锁住这次提问，还没有回答时在同一事务里建立执行并记下回答；已有回答时返回 null。
   * `createRun` 收到上一份没执行成的回答对应的执行（没有时为 null），用来得到不同的幂等键。
   */
  async accept<T extends { id: string }>(
    input: { questionId: string; userId: string; answer: AcceptedAnswer },
    createRun: (transaction: DatabaseTransaction, previousRunId: string | null) => Promise<T>,
  ): Promise<T | null> {
    let accepted: T | null = null
    await this.database.begin(async (transaction) => {
      // 先取得行锁，再用新的语句读取状态：等锁期间别人受理的回答和它的执行都能读到。
      await transaction`select id from agent_user_questions where tenant_id = ${tenantId} and id = ${input.questionId} for update`
      const [question] = await transaction<Array<{ answered: boolean; previousRunId: string | null }>>`
        select ${answered(transaction)} as answered, q.answer_run_id as "previousRunId"
          from agent_user_questions q
          join runs r on r.tenant_id = q.tenant_id and r.id = q.run_id and r.current_attempt_id = q.attempt_id
            and r.status = 'succeeded'
         where q.tenant_id = ${tenantId} and q.id = ${input.questionId}
      `
      if (!question || question.answered) return
      const run = await createRun(transaction, question.previousRunId)
      await transaction`
        update agent_user_questions
           set answer = ${transaction.json(input.answer as unknown as Parameters<typeof transaction.json>[0])},
               answered_by_user_id = ${input.userId}, answered_at = now(), answer_run_id = ${run.id}
         where tenant_id = ${tenantId} and id = ${input.questionId}
      `
      accepted = run
    })
    return accepted
  }

  private selectGroupQuestions(condition: ReturnType<DatabaseClient>) {
    const accepted = answered(this.database)
    return this.database<GroupQuestionRow[]>`
      select q.id, q.run_id as "runId", q.questions, q.asked_user_id as "askedUserId", asked.display_name as "askedUserName",
             case when ${accepted} then q.answer end as answer,
             case when ${accepted} then q.answered_by_user_id end as "answeredBy",
             answerer.display_name as "answererName",
             s.workspace_id as "workspaceId", s.id as "sessionId",
             (select wam.id from workspace_agent_members wam
               where wam.tenant_id = q.tenant_id and wam.workspace_id = s.workspace_id and wam.agent_id = av.agent_id
                 and wam.status <> 'removed') as "agentMemberId",
             (select m.id from messages m
               where m.tenant_id = q.tenant_id and m.run_id = q.run_id and m.role = 'assistant'
               order by m.created_at desc, m.id desc limit 1) as "replyMessageId"
        from agent_user_questions q
        join runs r on r.tenant_id = q.tenant_id and r.id = q.run_id and r.current_attempt_id = q.attempt_id
          and r.status = 'succeeded'
        join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id and w.workspace_type = 'team'
        join agent_versions av on av.tenant_id = q.tenant_id and av.id = q.source_agent_version_id
        join users asked on asked.tenant_id = q.tenant_id and asked.id = q.asked_user_id
        left join users answerer on answerer.tenant_id = q.tenant_id and answerer.id = q.answered_by_user_id
       where q.tenant_id = ${tenantId} and ${condition}
    `
  }
}

/** 提问 `q` 已受理回答。 */
function answered(sql: DatabaseClient | DatabaseTransaction) {
  return runAcceptedSql(sql, 'q', 'answer_run_id')
}

function toGroupQuestion(row: GroupQuestionRow): GroupQuestion {
  return {
    view: {
      id: row.id,
      runId: row.runId,
      questions: row.questions,
      askedUserId: row.askedUserId,
      askedUserName: row.askedUserName,
      answer: row.answer && row.answeredBy ? {
        userId: row.answeredBy,
        userName: row.answererName ?? '成员',
        responses: row.answer.responses ?? [],
        text: row.answer.text ?? null,
      } : null,
    },
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    agentMemberId: row.agentMemberId,
    replyMessageId: row.replyMessageId,
  }
}

/** 规范并校验问题；任何一项不合规都整次拒绝，提示模型按要求修改后重试。 */
export function normalizeQuestions(value: unknown): AgentUserQuestionItem[] {
  const items = Array.isArray(value) ? value as unknown[] : []
  if (items.length < 1 || items.length > MAX_QUESTIONS) throw toolPreconditionFailed(`每次提问 1～${MAX_QUESTIONS} 个问题`)
  const ids = new Set<string>()
  return items.map((raw, index) => {
    const item = isRecord(raw) ? raw : {}
    const id = text(item['id'])
    const question = text(item['question'])
    const header = text(item['header'])
    if (!id || id.length > MAX_ID_LENGTH) throw toolPreconditionFailed(`第 ${index + 1} 个问题的 id 须为 1～${MAX_ID_LENGTH} 个字符`)
    if (ids.has(id)) throw toolPreconditionFailed(`问题 id 重复：${id}`)
    ids.add(id)
    if (!question || question.length > MAX_QUESTION_LENGTH) throw toolPreconditionFailed(`问题“${id}”的内容须为 1～${MAX_QUESTION_LENGTH} 个字`)
    if (header.length > MAX_HEADER_LENGTH) throw toolPreconditionFailed(`问题“${id}”的标题不超过 ${MAX_HEADER_LENGTH} 个字`)
    const rawOptions = item['options']
    const options = rawOptions === undefined ? [] : Array.isArray(rawOptions) ? rawOptions as unknown[] : null
    if (options === null || (options.length > 0 && (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS))) {
      throw toolPreconditionFailed(`问题“${id}”的选项须为 ${MIN_OPTIONS}～${MAX_OPTIONS} 个；只需员工填写时不要给选项`)
    }
    const labels = new Set<string>()
    const normalizedOptions = options.map(rawOption => {
      const option = isRecord(rawOption) ? rawOption : {}
      const label = text(option['label'])
      const description = text(option['description'])
      if (!label || label.length > MAX_LABEL_LENGTH) throw toolPreconditionFailed(`问题“${id}”的选项文字须为 1～${MAX_LABEL_LENGTH} 个字`)
      if (labels.has(label)) throw toolPreconditionFailed(`问题“${id}”的选项重复：${label}`)
      if (description.length > MAX_DESCRIPTION_LENGTH) throw toolPreconditionFailed(`问题“${id}”的选项说明不超过 ${MAX_DESCRIPTION_LENGTH} 个字`)
      labels.add(label)
      return { label, ...(description ? { description } : {}) }
    })
    const multiSelect = item['multiSelect'] === true && normalizedOptions.length > 0
    return {
      id,
      question,
      ...(header ? { header } : {}),
      ...(normalizedOptions.length ? { options: normalizedOptions } : {}),
      ...(multiSelect ? { multiSelect } : {}),
    }
  })
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertAlive(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new PlatformToolError({ status: 409, code: 'TOOL_CANCELLED', message: '工具调用已取消' })
}
