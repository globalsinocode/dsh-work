import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { AgentUserQuestionItem, AgentUserQuestionView } from '../../domain/types.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { PlatformToolError, toolPreconditionFailed } from '../runtime/platform-tool-contract.ts'

const MAX_QUESTIONS = 3
const MAX_ID_LENGTH = 40
const MAX_QUESTION_LENGTH = 200
const MAX_HEADER_LENGTH = 20
const MIN_OPTIONS = 2
const MAX_OPTIONS = 6
const MAX_LABEL_LENGTH = 40
const MAX_DESCRIPTION_LENGTH = 120

export type { AgentUserQuestionView }

/**
 * Agent 向员工提问（功能规则 2.5）。
 *
 * `ask_user` 只登记问题：卡片挂在该 Run 最后一条回复下，员工作答后作为同一会话的下一条消息发出，
 * 由新的 Run 接着处理。平台不挂起、不恢复原 Attempt，因此不需要检查点，也不阻塞 DSH Worker。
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
      throw toolPreconditionFailed('向员工提问只用于员工个人对话')
    }
    const questions = normalizeQuestions(input['questions'])
    assertAlive(signal)
    await this.database.begin(async transaction => {
      await transaction`delete from agent_user_questions where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id}`
      await transaction`
        insert into agent_user_questions (
          id, tenant_id, run_id, attempt_id, session_id, asked_user_id, source_agent_version_id, questions
        ) values (
          ${`agent-user-question-${randomUUID()}`}, ${tenantId}, ${manifest.run_id}, ${manifest.attempt_id},
          ${manifest.session_id}, ${manifest.user_context.user_id}, ${manifest.agent_version_id},
          ${transaction.json(questions as unknown as Parameters<typeof transaction.json>[0])}
        )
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
