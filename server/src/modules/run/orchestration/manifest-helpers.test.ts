import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ModelRouteSnapshot } from '../../model/model-types.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import { adminSystemPrompt, alignImageReading, removeProxiedWebFetch, removeUnsupportedImageReading, removeUnsupportedWebSearch, toRuntimeModelRoute } from './manifest-helpers.ts'

const snapshot: ModelRouteSnapshot = {
  routeId: 'route-default', routeKey: 'default', providerId: 'provider-deepseek', providerKey: 'deepseek-official',
  providerType: 'openai-completions', trustLevel: 'external', baseUrl: 'https://api.deepseek.com',
  modelId: 'model-pro', modelKey: 'deepseek-v4-pro', credentialRefId: 'credential-deepseek', modelCapabilities: [],
  credentialBackend: 'postgres-encrypted', credentialExternalRef: 'model-provider:provider-deepseek', resolvedAt: '2026-11-07T00:00:00.000Z',
}

describe('路由快照写入 Manifest（模型路由方案 4.2）', () => {
  it('只保留使用方需要的字段，不含凭据后端与外部引用', () => {
    assert.deepEqual(toRuntimeModelRoute(snapshot), {
      route_id: 'route-default', route_key: 'default', provider_key: 'deepseek-official', provider_type: 'openai-completions',
      model_key: 'deepseek-v4-pro', base_url: 'https://api.deepseek.com', credential_ref_id: 'credential-deepseek', trust_level: 'external',
    })
  })

  it('首批只开放 openai-completions，其他协议按依赖不可用拒绝', () => {
    assert.throws(() => toRuntimeModelRoute({ ...snapshot, providerType: 'anthropic-messages' }), { code: 'dependency_unavailable' })
  })
})

describe('读取网页在 DSH 有代理配置时不装配（读取网页方案 6.3）', () => {
  it('有代理配置时移除 web_fetch 并说明原因，没有时保留', () => {
    const proxied = ['read', 'web_fetch', 'web_search']
    assert.deepEqual(removeProxiedWebFetch(proxied, true), [{ tool: 'web_fetch', reason: 'proxy_configured' }])
    assert.deepEqual(proxied, ['read', 'web_search'])
    const direct = ['read', 'web_fetch']
    assert.deepEqual(removeProxiedWebFetch(direct, false), [])
    assert.deepEqual(direct, ['read', 'web_fetch'])
    assert.deepEqual(removeProxiedWebFetch(['read'], true), [], '没有开启读取网页时不写说明')
  })
})

describe('联网搜索随默认路由装配（数据防护方案 D12 补充）', () => {
  it('默认路由是 DeepSeek 官方时保留 web_search', () => {
    const tools = ['read', 'web_search']
    assert.deepEqual(removeUnsupportedWebSearch(tools, snapshot), [])
    assert.deepEqual(tools, ['read', 'web_search'])
  })

  it('默认路由的模型是 DeepSeek 模型时（如内部中转站）保留 web_search', () => {
    for (const modelKey of ['deepseek-v4-pro', 'DeepSeek-V4-Flash']) {
      const tools = ['read', 'web_search']
      assert.deepEqual(removeUnsupportedWebSearch(tools, { baseUrl: 'http://relay.corp.example/v1', modelKey }), [], modelKey)
      assert.deepEqual(tools, ['read', 'web_search'])
    }
  })

  it('默认路由既不是 DeepSeek 官方、模型也不是 DeepSeek 模型时移除 web_search 并说明原因', () => {
    for (const baseUrl of ['https://llm.acme.example/v1', 'http://api.deepseek.com', 'https://api.deepseek.com.evil.example']) {
      const tools = ['read', 'web_search', 'bash']
      assert.deepEqual(removeUnsupportedWebSearch(tools, { baseUrl, modelKey: 'qwen3.8-flash' }), [{ tool: 'web_search', reason: 'model_route_unsupported' }], baseUrl)
      assert.deepEqual(tools, ['read', 'bash'])
    }
  })

  it('没有开启联网搜索时不写说明', () => {
    const tools = ['read']
    assert.deepEqual(removeUnsupportedWebSearch(tools, { baseUrl: 'https://llm.acme.example/v1', modelKey: 'qwen3.8-flash' }), [])
  })
})

describe('默认模型没有标注“图片理解”时不装配读取图片', () => {
  const vision = { ...snapshot, modelCapabilities: ['text', 'vision'] }

  it('路由快照只在标注时写 image_input', () => {
    assert.equal(toRuntimeModelRoute(vision).image_input, true)
    assert.equal(Object.hasOwn(toRuntimeModelRoute({ ...snapshot, modelCapabilities: ['text', 'thinking'] }), 'image_input'), false)
  })

  it('未标注时移除 read_image 并说明原因，标注时保留；Runtime 已停用时不写说明', () => {
    const textOnly = ['read', 'read_image', 'bash']
    assert.deepEqual(removeUnsupportedImageReading(textOnly, snapshot), [{ tool: 'read_image', reason: 'model_route_unsupported' }])
    assert.deepEqual(textOnly, ['read', 'bash'])
    const supported = ['read', 'read_image']
    assert.deepEqual(removeUnsupportedImageReading(supported, vision), [])
    assert.deepEqual(supported, ['read', 'read_image'])
    assert.deepEqual(removeUnsupportedImageReading(['read'], snapshot), [])
  })

  it('重试改用当前默认模型时，读取图片随新模型装配或移除，其他说明保留', () => {
    const search = { tool: 'web_search' as const, reason: 'model_route_unsupported' as const }
    const read = { id: 'read', version: '1.0.0' }
    const image = { id: 'read_image', version: '1.0.0' }
    const manifest = (tools: RuntimeManifest['tools'], unavailable?: RuntimeManifest['unavailable_tools']) =>
      ({ tools, ...(unavailable ? { unavailable_tools: unavailable } : {}) }) as RuntimeManifest
    const removed = manifest([read], [search, { tool: 'read_image', reason: 'model_route_unsupported' }])
    assert.deepEqual(alignImageReading(manifest([read, image], [search]), snapshot), removed)
    assert.deepEqual(alignImageReading(removed, snapshot), removed)
    assert.deepEqual(alignImageReading(removed, vision), manifest([read, image], [search]))
    assert.deepEqual(alignImageReading(manifest([read, image]), vision), manifest([read, image]))
    assert.deepEqual(alignImageReading(manifest([read]), vision), manifest([read]), '原本停用的保持停用')
  })
})

describe('管理助手提示词', () => {
  it('文案混入执行配置时整体走提案，并如实说明验证不产生外部效果', () => {
    const prompt = adminSystemPrompt('admin-assistant')
    assert.match(prompt, /对同一个 Agent 草稿既改展示文案又改执行配置[^；]*不拆分，也不调用 prepare_admin_action，全部放进一个任务提案/)
    assert.match(prompt, /一个提案只能办一类操作[^；]*其余各项请管理员逐条另发/)
    assert.match(prompt, /发布前验证不产生外部效果/)
    assert.match(prompt, /Runtime 的单次执行超时任何助手都不能修改：不创建提案，直接说明需在管理端“平台配置”页修改；某个 Agent 自己的运行超时属于它的草稿配置，照常创建任务提案/)
  })

  it('专用助手知道自己可以准备 systemPrompt，并把全部变更放进同一份计划', () => {
    const prompt = adminSystemPrompt('admin-agent-manage')
    assert.match(prompt, /包括 systemPrompt、技能与能力开关/)
    assert.match(prompt, /changes 只填变更后的目标值[\s\S]*同一草稿的全部字段变更放进同一次调用[\s\S]*其余各项请管理员另发一条/)
    assert.match(adminSystemPrompt('admin-platform-operations'), /changes 只填变更后的目标值/)
  })
})
