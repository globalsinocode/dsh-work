import { describe, expect, it } from 'vitest'
import { predictPrompt, predictionHistory } from './promptPrediction'

describe('本地提示词预测', () => {
  const empty = predictionHistory()
  const history = predictionHistory([
    { id: '1', role: 'user', content: '检查本周的库存变化。' },
    { id: '2', role: 'assistant', content: '本周库存充足。' },
  ])

  it('只在上一条为 AI 回复时提供追问，忽略空白、换行和未完成的提及', () => {
    expect(predictPrompt('', empty)).toBe('')
    expect(predictPrompt('', predictionHistory([{ id: '1', role: 'user', content: '库存' }]))).toBe('')
    expect(predictPrompt('', history)).toContain('库存变化')
    for (const input of ['  ', '\n', '请分析\n', '@请分析', '无匹配的草稿']) {
      expect(predictPrompt(input, history)).toBe('')
    }
  })

  it('只追加未输入的部分，同时匹配草稿和本轮内容', () => {
    expect(predictPrompt('请总结', empty)).toBe('以下内容，并列出关键结论。')
    expect(predictPrompt('请总结上面的', history)).toBe('内容，并列出关键结论。')
    expect(predictPrompt('再看一下本周的库', history)).toBe('存变化')
    expect(predictPrompt('再看一下本周的库', empty)).toBe('')
    expect(predictPrompt('请举例', history)).toBe('说明每一步的库存变化。')
    expect(predictPrompt('请举例说明每一步的库存变化。', history)).toBe('')
  })

  it('只读取最近一轮的有限片段，不使用被拦截的提问', () => {
    const bounded = predictionHistory([
      { id: '1', role: 'assistant', content: '风险' },
      { id: '2', role: 'user', content: '库存变化', notSentToModel: true },
      { id: '3', role: 'assistant', content: '数据'.repeat(100_000) + '风险' },
    ])
    expect(bounded.question).toBe('')
    expect(bounded.reply).toHaveLength(512)
    expect(predictPrompt('', bounded)).toContain('数据依据')
    expect(predictPrompt('库存', bounded)).toBe('')
    expect(predictPrompt('长'.repeat(100_000) + '请总结', bounded)).toEqual(predictPrompt('请总结', bounded))
  })
})
