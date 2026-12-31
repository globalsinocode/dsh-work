import type { ChatMessage } from '@/types/domain'

export type PredictionMessage = Pick<ChatMessage, 'id' | 'role' | 'content' | 'notSentToModel' | 'runId'>

export function predictionHistory(messages: readonly PredictionMessage[] = []) {
  const last = messages.at(-1)
  const assistant = last?.role === 'assistant' && !last.notSentToModel && !!last.content.trim()
  return {
    runId: assistant ? last.runId : null,
    // 之前的轮次被移除时，即使当前回复没变，也要废弃依赖旧上下文的候选。
    revision: messages.slice(-6).map(message => message.id).join('\n'),
    reply: assistant ? last.content : '',
    hasMessages: !!last,
  }
}

const endpoint = '/api/workbench/v1/prompt-predictions'

/** 一轮只发起一次生成。轮询只读取该轮的结果，输入内容始终留在浏览器。 */
export async function loadPredictions(runId: string, signal: AbortSignal): Promise<string[]> {
  let response = await fetch(endpoint, {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId }), signal,
  })
  while (response.ok && !signal.aborted) {
    const { data } = await response.json()
    if (data?.status === 'succeeded' && Array.isArray(data.suggestions)) {
      return data.suggestions.filter((item: unknown) => typeof item === 'string' && item.length <= 80 && !/[@＠\r\n]/.test(item)).slice(0, 4)
    }
    if (data?.status !== 'pending' && data?.status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 900))
    if (signal.aborted) break
    response = await fetch(`${endpoint}/${encodeURIComponent(runId)}`, { credentials: 'include', cache: 'no-store', signal })
  }
  if (response.status === 403 || response.status === 404) return []
  throw new Error('提示词预测暂不可用')
}

// 新会话尚无预测依据，仅在用户主动输入时保留通用写作补全。已有会话不使用此列表。
const starters = [
  '总结以下内容，并列出关键结论。',
  '分析以下内容，指出主要问题并给出改进建议。',
  '整理以下内容，提取重点和待办事项。',
  '将结果整理成表格，并注明数据来源。',
  '写一封邮件，说明背景、进展和下一步安排。',
  '写一份报告，包含背景、分析和结论。',
  '检查这段代码，指出潜在问题并给出修改建议。',
  '列出具体步骤和验收标准。',
  '继续展开说明，并给出具体示例。',
  '补充边界情况和对应的测试用例。',
  '并给出具体的改进建议。',
  'Summarize the key points and suggest next steps.',
  'Please review this code and suggest improvements.',
]

/** 只追加与已输入部分重合的候选，不改写草稿，也不补入不匹配的追问。 */
export function predictPrompt(prompt: string, history: ReturnType<typeof predictionHistory>, suggestions: readonly string[] = []) {
  const draft = prompt.slice(-256)
  if (!prompt) return history.runId ? suggestions[0] ?? '' : ''
  if (!draft.trim() || /[\r\n]$/.test(draft) || /@[^\s]*$/.test(draft)) return ''
  // 在已有会话中，匹配当前输入的整行，避免把“不要总结”误判成“总结”。
  if (history.hasMessages) {
    if (!history.runId) return ''
    const line = draft.slice(draft.lastIndexOf('\n') + 1).trimStart().replace(/^(?:@\S+\s+)+/, '')
    if (line.length < 2) return ''
    const exact = suggestions.find(item => item.startsWith(line))
    if (exact) return exact.slice(line.length)
    const prefix = line.replace(/^(请|帮我)/, '')
    if (prefix.length < 2) return ''
    const match = suggestions.map(item => item.replace(/^(请|帮我)/, '')).find(item => item.startsWith(prefix))
    return match?.slice(prefix.length) ?? ''
  }
  let matched = 1
  let result = ''
  for (const body of starters) {
    const forms = /\p{Script=Han}/u.test(body) ? [body, `请${body}`, `帮我${body}`] : [body]
    for (const form of forms) {
      for (let size = Math.min(draft.length, form.length); size > matched; size--) {
        if (!draft.endsWith(form.slice(0, size))) continue
        matched = size
        result = form.slice(size)
        break
      }
    }
  }
  return result
}
