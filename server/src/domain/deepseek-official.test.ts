import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deepSeekSearchEndpoint, supportsDeepSeekWebSearch } from './deepseek-official.ts'

describe('联网搜索判定与搜索接口地址（数据防护方案 D12 补充）', () => {
  it('DeepSeek 官方或 DeepSeek 模型路由支持联网搜索', () => {
    assert.equal(supportsDeepSeekWebSearch({ baseUrl: 'https://api.deepseek.com', modelKey: 'any-model' }), true)
    assert.equal(supportsDeepSeekWebSearch({ baseUrl: 'http://relay.corp.example/v1', modelKey: 'deepseek-v4-pro' }), true)
    assert.equal(supportsDeepSeekWebSearch({ baseUrl: 'https://llm.acme.example/v1', modelKey: 'qwen3.8-flash' }), false)
    assert.equal(supportsDeepSeekWebSearch({ baseUrl: 'not a url', modelKey: 'deepseek-v4-pro' }), false)
  })

  it('官方地址固定；中转站地址去掉末尾 /v1 后接 /anthropic/v1/messages', () => {
    assert.equal(deepSeekSearchEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic/v1/messages')
    assert.equal(deepSeekSearchEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic/v1/messages')
    assert.equal(deepSeekSearchEndpoint('https://api.deepseek.com/beta'), 'https://api.deepseek.com/anthropic/v1/messages', '官方地址不随路径变化')
    assert.equal(deepSeekSearchEndpoint('http://relay.corp.example:8000/v1/'), 'http://relay.corp.example:8000/anthropic/v1/messages')
    assert.equal(deepSeekSearchEndpoint('https://relay.corp.example/deepseek'), 'https://relay.corp.example/deepseek/anthropic/v1/messages')
  })
})
