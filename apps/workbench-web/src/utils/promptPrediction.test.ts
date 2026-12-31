import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadPredictions, predictPrompt, predictionHistory } from './promptPrediction'

describe('模型提示词预测', () => {
  const empty = predictionHistory()
  const history = predictionHistory([
    { id: '1', role: 'user', content: '检查本周的库存变化。' },
    { id: '2', role: 'assistant', runId: 'run-2', content: '本周库存充足。' },
  ])
  const items = ['哪些批次最接近保质期？', '请总结本周的库存变化。']

  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('只有有效的 AI 回复可以触发预测', () => {
    expect(history.runId).toBe('run-2')
    for (const source of [
      empty,
      predictionHistory([{ id: '1', role: 'user', content: '库存', runId: 'run-1' }]),
      predictionHistory([{ id: '1', role: 'assistant', content: '拦截', notSentToModel: true, runId: 'run-1' }]),
      predictionHistory([{ id: '1', role: 'assistant', content: ' ', runId: 'run-1' }]),
    ]) {
      expect(source.runId).toBeFalsy()
      expect(predictPrompt('', source, items)).toBe('')
    }
  })

  it('已有会话只匹配本轮候选，不使用固定模板或原样复制历史消息', () => {
    expect(predictPrompt('', history, items)).toBe(items[0])
    expect(predictPrompt('请总结', history, items)).toBe('本周的库存变化。')
    expect(predictPrompt('帮我总结本周', history, items)).toBe('的库存变化。')
    expect(predictPrompt('哪些批次', history, items)).toBe('最接近保质期？')
    expect(predictPrompt('请总结', empty)).toBe('以下内容，并列出关键结论。')
    expect(predictPrompt('请总结', history, [])).toBe('')
    for (const input of ['  ', '\n', '请总结\n', '@请总结', '请分析', '不要总结', '请总结上面的', '本周库存', items[1]]) {
      expect(predictPrompt(input, history, items)).toBe('')
    }
  })

  it('只提交运行编号，轮询获取结果并排除提及和多行内容', async () => {
    vi.useFakeTimers()
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: { status: 'running' } }))
      .mockResolvedValueOnce(Response.json({ data: { status: 'succeeded', suggestions: [...items, '@同事', '换\n行'] } }))
    vi.stubGlobal('fetch', request)
    const result = loadPredictions('run-2', new AbortController().signal)
    await vi.advanceTimersByTimeAsync(900)
    expect(await result).toEqual(items)
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ runId: 'run-2' })
    expect(request.mock.calls[1][0]).toBe('/api/workbench/v1/prompt-predictions/run-2')
  })
})
