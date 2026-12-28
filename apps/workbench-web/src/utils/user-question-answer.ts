import type { AgentUserQuestionItem } from '@/types/domain'

export interface UserQuestionResponse {
  selected: string[]
  custom: string
}

/**
 * 把员工在提问卡片上的作答写成下一条消息（功能规则 2.5）：每个作答的问题一行，
 * 以问题标题（没有时用问题本身）开头，列出选中的选项与补充说明；没有作答的问题不写。
 * 全部未作答时返回空字符串，调用方据此禁用发送。
 *
 * 问题与选项是 Agent 写的，其中的网址断开写，不能因为员工作答就算员工给出的网址（读取网页的来源检查，
 * 与服务端群聊回答同一处理）；补充说明是员工自己写的，保持原样。
 */
export function composeUserQuestionAnswer(
  questions: AgentUserQuestionItem[],
  responses: Record<string, UserQuestionResponse | undefined>,
): string {
  const lines = questions.flatMap(question => {
    const response = responses[question.id]
    const selected = (response?.selected ?? []).filter(label => question.options?.some(option => option.label === label))
    const custom = response?.custom.trim() ?? ''
    if (!selected.length && !custom) return []
    const answer = [withoutLinks(selected.join('、')), custom].filter(Boolean).join('；')
    return [`${withoutLinks(question.header ?? question.question)}：${answer}`]
  })
  return lines.join('\n')
}

function withoutLinks(text: string): string {
  return text.replaceAll('://', ': //')
}
