import type { ChatMessage } from '@/types/domain'

export type PredictionMessage = Pick<ChatMessage, 'id' | 'role' | 'content' | 'notSentToModel'>

// 只用当前对话最后一轮。群聊的最后一条可能是同事发言，不把它当成 AI 回答。
export function predictionHistory(messages: readonly PredictionMessage[] = []) {
  const last = messages.at(-1)
  const question = last?.role === 'assistant' ? messages.at(-2) : last
  return {
    id: last?.id,
    question: question?.role === 'user' && !question.notSentToModel ? question.content.slice(0, 512) : '',
    reply: last?.role === 'assistant' ? last.content.slice(0, 512).trim() : '',
  }
}

type History = ReturnType<typeof predictionHistory>

function followUp({ reply, question }: History) {
  if (!reply) return ''
  if (!/[\u4e00-\u9fff]/.test(reply)) return 'Summarize the key points and suggest next steps.'
  // 先匹配回答，问题只补充回答省略的主题。历史文本本身不拼入追问。
  for (const text of [reply, question]) {
    if (/报错|故障|缺陷|异常|失败|bug\b/i.test(text)) return '请给出排查步骤和验证修复的方法。'
    if (/延期|逾期|风险|延误/.test(text)) return '请按影响程度列出风险和对应的应对措施。'
    if (/库存|出库|入库|发料/.test(text)) return '请举例说明每一步的库存变化。'
    if (/订单|交付|排期/.test(text)) return '请按交付日期整理订单，并标出需要跟进的事项。'
    if (/方案|对比|比较/.test(text)) return '请用表格对比各方案的成本、收益和风险。'
    if (/代码|实现|接口|测试/.test(text)) return '请补充测试用例，覆盖正常流程和边界情况。'
    if (/计划|任务|会议|待办/.test(text)) return '请把待办事项整理成表格，列出负责人和截止时间。'
    if (/数据|趋势|指标|同比|环比/.test(text)) return '请解释主要变化的原因，并注明数据依据。'
  }
  return '请总结上面的要点，并列出下一步建议。'
}

// 在用户已开始输入的短语上续写。只补到词组边界，不复制整条历史指令、链接或 @ 提及。
function completePhrase(draft: string, history: History) {
  const prefix = draft.slice(-24).match(/\p{L}{2,}$/u)?.[0]
  if (!prefix) return ''
  for (let size = prefix.length; size >= 2; size--) {
    const fragment = prefix.slice(-size)
    for (const text of [history.question, history.reply]) {
      const start = text.lastIndexOf(fragment)
      if (start < 0) continue
      const rest = text.slice(start + size)
      const suffix = rest.match(/^[\p{L}]{1,16}(?=$|[\s，。！？、：；,.!?:;])/u)?.[0]
      if (suffix) return suffix
    }
  }
  return ''
}

/** 只返回待追加部分。没有把握时不提示，也不为草稿启动 Run。 */
export function predictPrompt(prompt: string, history: History) {
  const draft = prompt.slice(-256)
  const next = followUp(history)
  if (!prompt) return next
  if (!draft.trim() || /[\r\n]$/.test(draft) || /@[^\s]*$/.test(draft)) return ''

  const topic = history.reply ? '上面的内容' : '以下内容'
  const requests = [
    next.startsWith('请') ? next.slice(1) : '',
    `总结${topic}，并列出关键结论。`,
    `分析${topic}，指出主要问题并给出改进建议。`,
    `整理${topic}，提取重点和待办事项。`,
    '将结果整理成表格，并注明数据来源。',
    '写一封邮件，说明背景、进展和下一步安排。',
    '写一份报告，包含背景、分析和结论。',
    '检查这段代码，指出潜在问题并给出修改建议。',
    '列出具体步骤和验收标准。',
    '继续展开说明，并给出具体示例。',
    '补充边界情况和对应的测试用例。',
  ]
  const candidates = [
    ...requests.flatMap(text => text ? [text, `请${text}`, `帮我${text}`] : []),
    '并给出具体的改进建议。',
    'Summarize the key points and suggest next steps.',
    'Please review this code and suggest improvements.',
  ]
  // 保留最长的重合部分，支持逐字输入、不同开头和多行草稿。
  let matched = 1
  let result = ''
  for (const candidate of candidates) {
    for (let size = Math.min(draft.length, candidate.length); size > matched; size--) {
      if (draft.endsWith(candidate.slice(0, size))) {
        matched = size
        result = candidate.slice(size)
        break
      }
    }
  }
  if (matched > 1) return result
  return completePhrase(draft, history)
}
