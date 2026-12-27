import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ModelGovernanceView from './ModelGovernanceView.vue'
import { adminApi } from '../api/client'
import { useAuthStore } from '../stores/auth'
import type { ModelProvider, ModelRoute, SpeechAdminSettings } from '../types/domain'

const wrappers: VueWrapper[] = []

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.restoreAllMocks()
})

const provider: ModelProvider = {
  id: 'provider-1', key: 'deepseek-official', name: 'DeepSeek 官方', providerType: 'openai-completions',
  trustLevel: 'external', baseUrl: 'https://api.deepseek.com', status: 'active', credential: null,
  models: [{ id: 'model-1', providerId: 'provider-1', modelKey: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', capabilities: ['text'], status: 'active', agentNames: [] }],
  updatedAt: '2026-10-15T00:00:00.000Z',
}

const route: ModelRoute = {
  id: 'route-default', key: 'default', name: '平台默认模型路由', purpose: 'default',
  providerModelId: 'model-1', providerId: 'provider-1', providerName: 'DeepSeek',
  modelKey: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro', priority: 100, enabled: true,
  updatedAt: '2026-10-15T00:00:00.000Z',
}

const speechSettings: SpeechAdminSettings = {
  enabled: true, provider: 'dashscope', model: 'paraformer-realtime-v2', models: ['paraformer-realtime-v2', 'fun-asr-realtime'],
  wsUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', credentialHint: '9f2a', credentialSource: 'admin', available: true,
  maxDuration: { value: 60, revision: 0, min: 10, max: 120 },
}

function mockSpeech(settings: SpeechAdminSettings = speechSettings) {
  vi.spyOn(adminApi, 'getSpeechSettings').mockResolvedValue(settings)
  vi.spyOn(adminApi, 'getSpeechUsage').mockResolvedValue({ calls: 12, audioSeconds: 148.6, failures: 1, failureRate: 1 / 12 })
}

const standbyRoute: ModelRoute = { ...route, id: 'route-standby', key: 'standby', name: '备用模型路由', enabled: false }

async function render(routes: ModelRoute[] = [route], providers: ModelProvider[] = [provider], permissions: string[] = ['admin:write']) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions })
  vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue(providers)
  vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue(routes)
  mockSpeech()
  const wrapper = mount(ModelGovernanceView, {
    attachTo: document.body,
    global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

function buttonByText(wrapper: VueWrapper, text: string) {
  const button = wrapper.findAll('button').find(item => item.text() === text)
  if (!button) throw new Error(`没有找到按钮：${text}`)
  return button
}

describe('ModelGovernanceView', () => {
  it('states that the default route chooses the model of new runs through the model gateway', async () => {
    const wrapper = await render()
    const notice = wrapper.find('.route-effect-notice')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('默认路由决定新运行使用的模型')
    expect(notice.text()).toContain('平台模型网关')
    expect(notice.text()).toContain('新运行会被拒绝')
    expect(wrapper.text()).not.toContain('仅记录')
    expect(wrapper.text()).not.toContain('DSH Profile')
  })

  it('shows the provider protocol and trust level and the current default route', async () => {
    const wrapper = await render()
    expect(wrapper.text()).toContain('OpenAI Chat Completions 兼容')
    expect(wrapper.text()).toContain('外部厂商')
    expect(wrapper.find('.overview-stat__value--text').text()).toBe('平台默认模型路由')
  })

  it('requires an explicit trust level before creating a provider', async () => {
    const wrapper = await render()
    const create = vi.spyOn(adminApi, 'createModelProvider').mockResolvedValue(provider)
    await buttonByText(wrapper, '新建 Provider').trigger('click')
    await flushPromises()
    await buttonByText(wrapper, '创建 Provider').trigger('click')
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('请选择信任级别')
  })

  it('makes a stopped route the default only after confirming the switch', async () => {
    const wrapper = await render([route, standbyRoute])
    await wrapper.findAll('.el-tabs__item')[1]!.trigger('click')
    await flushPromises()
    const { ElMessageBox } = await import('element-plus')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const update = vi.spyOn(adminApi, 'updateModelRoute').mockResolvedValue({ ...standbyRoute, enabled: true })
    await buttonByText(wrapper, '设为默认').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('平台默认模型路由'), '设为默认路由', expect.anything())
    expect(update).toHaveBeenCalledWith({ routeId: 'route-standby', name: '备用模型路由', providerModelId: 'model-1', enabled: true })
  })

  it('sends an entered API key only on create and never shows it back', async () => {
    const wrapper = await render()
    const create = vi.spyOn(adminApi, 'createModelProvider').mockResolvedValue(provider)
    await buttonByText(wrapper, '新建 Provider').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('.el-dialog').find(item => item.text().includes('新建 Provider'))!
    const inputs = dialog.findAll('input')
    await inputs.find(item => item.attributes('placeholder') === '例如：DeepSeek 官方')!.setValue('第二家厂商')
    await inputs.find(item => item.attributes('placeholder') === '例如：deepseek-official')!.setValue('vendor-two')
    await inputs.find(item => item.attributes('placeholder') === 'https://api.example.com')!.setValue('https://vendor.example.com')
    await dialog.findAll('input[type="radio"]').find(item => item.attributes('value') === 'external')!.setValue(true)
    await inputs.find(item => item.attributes('type') === 'password')!.setValue('fake-model-key-1234')
    await buttonByText(wrapper, '创建 Provider').trigger('click')
    await flushPromises()
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ key: 'vendor-two', trustLevel: 'external', apiKey: 'fake-model-key-1234' }))
    expect(document.body.innerHTML).not.toContain('fake-model-key-1234')
  })

  it('shows a saved platform key only by its last four characters', async () => {
    const keyed: ModelProvider = { ...provider, credential: { id: 'c1', backend: 'postgres-encrypted', externalRef: 'model-provider:deepseek-official:api-key', status: 'configured', hint: 'wxyz', lastVerifiedAt: null, updatedAt: '2026-11-06T00:00:00.000Z' } }
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().$patch({ permissions: ['admin:write'] })
    vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue([keyed])
    vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue([route])
    mockSpeech()
    const wrapper = mount(ModelGovernanceView, { attachTo: document.body, global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } } })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain('平台加密保存 · 末尾 wxyz')
    expect(wrapper.text()).not.toContain('model-provider:deepseek-official:api-key')
  })

  it('asks before an edit replaces the current default route', async () => {
    const wrapper = await render([route, standbyRoute])
    await wrapper.findAll('.el-tabs__item')[1]!.trigger('click')
    await flushPromises()
    const { ElMessageBox } = await import('element-plus')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const update = vi.spyOn(adminApi, 'updateModelRoute').mockResolvedValue(standbyRoute)
    const editButtons = wrapper.findAll('button').filter(item => item.text() === '编辑')
    await editButtons[1]!.trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('.el-dialog').find(item => item.text().includes('编辑 备用模型路由'))!
    await dialog.find('input[type="checkbox"]').setValue(true)
    await buttonByText(wrapper, '保存').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('平台默认模型路由'), '设为默认路由', expect.anything())
    expect(update).not.toHaveBeenCalled()
  })

  it('flags a legacy DSH reference as needing an API key and offers only platform-encrypted keys', async () => {
    const legacy: ModelProvider = { ...provider, credential: { id: 'c1', backend: 'dsh-managed', externalRef: 'DEEPSEEK_API_KEY', status: 'configured', hint: null, lastVerifiedAt: null, updatedAt: '2026-11-06T00:00:00.000Z' } }
    const pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().$patch({ permissions: ['admin:write'] })
    vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue([legacy])
    vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue([route])
    mockSpeech()
    const wrapper = mount(ModelGovernanceView, { attachTo: document.body, global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } } })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain('需录入 API Key')
    expect(wrapper.text()).toContain('已不生效')
    const stat = wrapper.findAll('.overview-stat').find(item => item.text().includes('凭据已配置'))!
    expect(stat.find('.overview-stat__value').text()).toBe('0')
    const setKey = vi.spyOn(adminApi, 'setModelProviderApiKey').mockResolvedValue(legacy)
    await buttonByText(wrapper, '密钥').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('.el-dialog').find(item => item.text().includes('的密钥'))!
    expect(dialog.text()).not.toContain('DSH 受管引用')
    expect(dialog.find('.credential-legacy').text()).toContain('DEEPSEEK_API_KEY')
    await dialog.find('input[type="password"]').setValue('sk-new-key')
    await buttonByText(wrapper, '保存').trigger('click')
    await flushPromises()
    expect(setKey).toHaveBeenCalledWith({ providerId: legacy.id, apiKey: 'sk-new-key' })
  })

  describe('添加模型时的厂商模型下拉', () => {
    const keyed: ModelProvider = { ...provider, credential: { id: 'c1', backend: 'postgres-encrypted', externalRef: 'model-provider:deepseek-official:api-key', status: 'configured', hint: 'wxyz', lastVerifiedAt: null, updatedAt: '2026-11-06T00:00:00.000Z' } }
    const AutocompleteStub = {
      name: 'ElAutocomplete',
      props: ['modelValue', 'fetchSuggestions'],
      emits: ['update:modelValue', 'select'],
      template: '<input class="model-key-input" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    }

    async function renderWith(providers: ModelProvider[]) {
      const pinia = createPinia()
      setActivePinia(pinia)
      useAuthStore().$patch({ permissions: ['admin:write'] })
      vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue(providers)
      vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue([route])
      mockSpeech()
      const wrapper = mount(ModelGovernanceView, { attachTo: document.body, global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true, ElAutocomplete: AutocompleteStub } } })
      wrappers.push(wrapper)
      await flushPromises()
      return wrapper
    }

    function suggestions(wrapper: VueWrapper, query: string) {
      const fetch = wrapper.findComponent(AutocompleteStub).props('fetchSuggestions') as (q: string, cb: (items: Array<{ value: string }>) => void) => void
      let result: string[] = []
      fetch(query, items => { result = items.map(item => item.value) })
      return result
    }

    it('已录入密钥时打开弹窗即拉取厂商模型，建议中排除已添加的模型并按输入过滤', async () => {
      const catalog = vi.spyOn(adminApi, 'listProviderModelCatalog').mockResolvedValue({ modelKeys: ['deepseek-v4-flash', 'deepseek-v4-pro', 'qwen-max'] })
      const wrapper = await renderWith([keyed])
      await buttonByText(wrapper, '添加模型').trigger('click')
      await flushPromises()
      expect(catalog).toHaveBeenCalledWith({ providerId: 'provider-1' })
      expect(wrapper.text()).toContain('已从厂商获取 3 个模型（2 个未添加）')
      expect(suggestions(wrapper, '')).toEqual(['deepseek-v4-flash', 'qwen-max'])
      expect(suggestions(wrapper, 'QWEN')).toEqual(['qwen-max'])
    })

    it('选中建议时自动填写模型名称；手动输入的标识原样提交', async () => {
      vi.spyOn(adminApi, 'listProviderModelCatalog').mockResolvedValue({ modelKeys: ['qwen-max'] })
      const create = vi.spyOn(adminApi, 'createProviderModel').mockResolvedValue(keyed)
      const wrapper = await renderWith([keyed])
      await buttonByText(wrapper, '添加模型').trigger('click')
      await flushPromises()
      const input = wrapper.findComponent(AutocompleteStub)
      input.vm.$emit('update:modelValue', 'qwen-max')
      input.vm.$emit('select', { value: 'qwen-max' })
      await flushPromises()
      // 用户随后改成手动输入的标识（不经过建议列表），失焦也不会丢。
      await wrapper.find('.model-key-input').setValue('  qwen3.8-flash ')
      const footerButtons = wrapper.findAll('button').filter(item => item.text() === '添加模型')
      await footerButtons.at(-1)!.trigger('click')
      await flushPromises()
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'provider-1', modelKey: 'qwen3.8-flash', displayName: 'qwen-max' }))
    })

    it('拉取失败时提示原因，仍可手动填写', async () => {
      vi.spyOn(adminApi, 'listProviderModelCatalog').mockRejectedValue(new Error('厂商未提供模型列表（HTTP 404）'))
      const wrapper = await renderWith([keyed])
      await buttonByText(wrapper, '添加模型').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('未能获取模型列表：厂商未提供模型列表（HTTP 404）')
      expect(suggestions(wrapper, '')).toEqual([])
    })

    it('未录入密钥时不请求厂商，提示手动填写', async () => {
      const catalog = vi.spyOn(adminApi, 'listProviderModelCatalog')
      const wrapper = await renderWith([provider])
      await buttonByText(wrapper, '添加模型').trigger('click')
      await flushPromises()
      expect(catalog).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('尚未录入 API Key，无法获取模型列表')
    })
  })

  describe('默认路由不可用的提示', () => {
    const credential = { id: 'c1', backend: 'postgres-encrypted' as const, externalRef: 'model-provider:deepseek-official:api-key', status: 'configured' as const, hint: 'wxyz', lastVerifiedAt: null, updatedAt: '2026-11-06T00:00:00.000Z' }

    async function renderWith(providers: ModelProvider[], routes: ModelRoute[]) {
      const pinia = createPinia()
      setActivePinia(pinia)
      useAuthStore().$patch({ permissions: ['admin:write'] })
      vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue(providers)
      vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue(routes)
      mockSpeech()
      const wrapper = mount(ModelGovernanceView, { attachTo: document.body, global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } } })
      wrappers.push(wrapper)
      await flushPromises()
      return wrapper
    }

    it('默认路由指向已停用的模型时，页面顶部告警并在路由列表标出原因', async () => {
      const disabledModel: ModelProvider = { ...provider, credential, models: [{ ...provider.models[0]!, modelKey: 'qwen38flash', displayName: 'Qwen 旧标识', status: 'disabled' }] }
      const wrapper = await renderWith([disabledModel], [{ ...route, modelKey: 'qwen38flash', modelName: 'Qwen 旧标识' }])
      const alert = wrapper.find('.route-issue-alert')
      expect(alert.exists()).toBe(true)
      expect(alert.text()).toContain('默认路由当前不可用')
      expect(alert.text()).toContain('默认路由“平台默认模型路由”：目标模型“Qwen 旧标识”（qwen38flash）已停用')
      await buttonByText(wrapper, '查看模型路由').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('当前默认 · 不可用')
      expect(wrapper.find('.route-issue-text').text()).toContain('已停用')
    })

    it('Provider 未录入密钥或没有启用的默认路由时同样告警', async () => {
      const noKey = await renderWith([provider], [route])
      expect(noKey.find('.route-issue-alert').text()).toContain('尚未录入 API Key')
      const noRoute = await renderWith([{ ...provider, credential }], [{ ...route, enabled: false }])
      expect(noRoute.find('.route-issue-alert').text()).toContain('没有启用的默认路由')
    })

    it('Provider 停用或只有旧的 DSH 受管引用时告警', async () => {
      const disabled = await renderWith([{ ...provider, credential, status: 'disabled' }], [route])
      expect(disabled.find('.route-issue-alert').text()).toContain('Provider“DeepSeek 官方”已停用')
      const legacy = await renderWith([{ ...provider, credential: { ...credential, backend: 'dsh-managed', hint: null } }], [route])
      expect(legacy.find('.route-issue-alert').text()).toContain('尚未录入 API Key')
    })

    it('非默认路由的问题以灰色提示“设为默认前需处理”，不按故障标红', async () => {
      const disabledModel: ModelProvider = { ...provider, credential, models: [...provider.models, { id: 'model-2', providerId: 'provider-1', modelKey: 'qwen38flash', displayName: '录错的模型', capabilities: ['text'], status: 'disabled', agentNames: [] }] }
      const wrapper = await renderWith([disabledModel], [route, { ...standbyRoute, providerModelId: 'model-2', modelKey: 'qwen38flash', modelName: '录错的模型' }])
      expect(wrapper.find('.route-issue-alert').exists()).toBe(false)
      await wrapper.findAll('.el-tabs__item')[1]!.trigger('click')
      await flushPromises()
      const issue = wrapper.find('.route-issue-text')
      expect(issue.text()).toContain('设为默认前需处理：目标模型“录错的模型”（qwen38flash）已停用')
      expect(issue.classes()).toContain('route-issue-text--muted')
      expect(wrapper.text()).not.toContain('当前默认 · 不可用')
    })

    it('刷新失败时清除旧的不可用告警，只显示加载错误', async () => {
      const wrapper = await renderWith([provider], [route])
      expect(wrapper.find('.route-issue-alert').exists()).toBe(true)
      vi.spyOn(adminApi, 'getModelProviders').mockRejectedValue(new Error('网络中断'))
      await buttonByText(wrapper, '刷新').trigger('click')
      await flushPromises()
      expect(wrapper.find('.route-issue-alert').exists()).toBe(false)
      expect(wrapper.text()).toContain('网络中断')
    })

    it('默认路由可用时不显示告警', async () => {
      const wrapper = await renderWith([{ ...provider, credential }], [route])
      expect(wrapper.find('.route-issue-alert').exists()).toBe(false)
    })
  })

  describe('删除模型与默认能力', () => {
    const extraModel = { id: 'model-2', providerId: 'provider-1', modelKey: 'qwen38flash', displayName: '录错的模型', capabilities: ['text'], status: 'disabled' as const, agentNames: [] }

    async function expandProvider(wrapper: VueWrapper) {
      await wrapper.find('.el-table__expand-icon').trigger('click')
      await flushPromises()
    }

    it('删除未被路由引用的模型：确认后调用接口并刷新', async () => {
      const wrapper = await render([route], [{ ...provider, models: [...provider.models, extraModel] }])
      const { ElMessageBox } = await import('element-plus')
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const remove = vi.spyOn(adminApi, 'deleteProviderModel').mockResolvedValue(provider)
      await expandProvider(wrapper)
      await wrapper.find('[aria-label="删除模型 录错的模型"]').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('不能恢复'), '删除 录错的模型（qwen38flash）', expect.anything())
      expect(remove).toHaveBeenCalledWith('model-2')
    })

    it('被路由引用的模型不能删除，直接说明是哪条路由', async () => {
      const wrapper = await render()
      const { ElMessage, ElMessageBox } = await import('element-plus')
      const error = vi.spyOn(ElMessage, 'error')
      const confirm = vi.spyOn(ElMessageBox, 'confirm')
      const remove = vi.spyOn(adminApi, 'deleteProviderModel')
      await expandProvider(wrapper)
      await wrapper.find('[aria-label="删除模型 DeepSeek V4 Pro"]').trigger('click')
      await flushPromises()
      expect(error).toHaveBeenCalledWith(expect.stringContaining('正被模型路由“平台默认模型路由”使用'))
      expect(confirm).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    })

    it('Agent 指定使用的模型不能删除；停用前说明受影响的 Agent', async () => {
      const wrapper = await render([route], [{ ...provider, models: [...provider.models, { ...extraModel, status: 'active', agentNames: ['质量助手'] }] }])
      const { ElMessage, ElMessageBox } = await import('element-plus')
      const error = vi.spyOn(ElMessage, 'error')
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
      const status = vi.spyOn(adminApi, 'setProviderModelStatus')
      await expandProvider(wrapper)
      await wrapper.find('[aria-label="删除模型 录错的模型"]').trigger('click')
      await flushPromises()
      expect(error).toHaveBeenCalledWith(expect.stringContaining('正被 Agent“质量助手”使用'))
      expect(confirm).not.toHaveBeenCalled()
      await wrapper.findAll('button').filter(item => item.text() === '停用模型').at(-1)!.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('“质量助手”指定使用该模型，停用后它们的新运行会失败'), '停用 录错的模型', expect.anything())
      expect(status).not.toHaveBeenCalled()
    })

    it('编辑能力：弹窗带出当前能力，保存后提交并刷新', async () => {
      const wrapper = await render()
      const update = vi.spyOn(adminApi, 'updateProviderModelCapabilities').mockResolvedValue(provider)
      await expandProvider(wrapper)
      await wrapper.find('[aria-label="编辑模型能力 DeepSeek V4 Pro"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('编辑能力：DeepSeek V4 Pro（deepseek-v4-pro）')
      expect(wrapper.text()).toContain('只影响之后新建的运行')
      await buttonByText(wrapper, '保存能力').trigger('click')
      await flushPromises()
      expect(update).toHaveBeenCalledWith({ modelId: 'model-1', capabilities: ['text'] })
    })

    it('添加模型时默认选中常见能力，不含图片理解', async () => {
      vi.spyOn(adminApi, 'listProviderModelCatalog').mockResolvedValue({ modelKeys: [] })
      const create = vi.spyOn(adminApi, 'createProviderModel').mockResolvedValue(provider)
      const wrapper = await render()
      await buttonByText(wrapper, '添加模型').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('模型支持图片时加选“图片理解”')
      const inputs = wrapper.findAll('.catalog-field input')
      await inputs[0]!.setValue('qwen-max')
      const footer = wrapper.findAll('button').filter(item => item.text() === '添加模型')
      await footer.at(-1)!.trigger('click')
      await flushPromises()
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ modelKey: 'qwen-max', capabilities: ['text', 'thinking', 'tool-calling'] }))
    })
  })

  describe('speech recognition tab', () => {
    async function openSpeech(permissions: string[]) {
      const wrapper = await render([route], [provider], permissions)
      await wrapper.findAll('.el-tabs__item').find(item => item.text() === '语音识别')!.trigger('click')
      await flushPromises()
      return wrapper
    }

    it('shows status in the overview and hides the create button and pager on the speech tab', async () => {
      const wrapper = await openSpeech(['admin:write'])
      expect(wrapper.find('.overview-strip').text()).toContain('已开启')
      expect(wrapper.findAll('button').some(button => button.text().startsWith('新建'))).toBe(false)
      expect(wrapper.find('.table-footer--pager').exists()).toBe(false)
      expect(wrapper.find('.speech-settings__usage').text()).toContain('12')
      expect(wrapper.find('.speech-settings__usage').text()).toContain('8.3%')
    })

    it('model administrators cannot edit the upstream address or key', async () => {
      const wrapper = await openSpeech(['admin:model:write'])
      expect(wrapper.find('input[aria-label="上游地址"]').attributes('disabled')).toBeDefined()
      expect(wrapper.find('input[aria-label="单次最长时长"]').attributes('disabled')).toBeDefined()
      expect(wrapper.findAll('button').some(button => button.text() === '更换')).toBe(false)
      expect(wrapper.text()).toContain('•••• 9f2a')
    })

    it('saves only what changed', async () => {
      const update = vi.spyOn(adminApi, 'updateSpeechSettings').mockResolvedValue({ ...speechSettings, enabled: false })
      const wrapper = await openSpeech(['admin:write'])
      await wrapper.find('.speech-settings .el-switch').trigger('click')
      await buttonByText(wrapper, '保存').trigger('click')
      await flushPromises()
      expect(update).toHaveBeenCalledWith({ enabled: false })
      expect(wrapper.find('.overview-strip').text()).toContain('已关闭')
    })

    it('platform administrators must re-enter the key when the address changes', async () => {
      const update = vi.spyOn(adminApi, 'updateSpeechSettings').mockResolvedValue(speechSettings)
      const wrapper = await openSpeech(['admin:*'])
      const workspaceUrl = 'wss://ws-abc.cn-beijing.aliyuncs.com/api-ws/v1/inference'
      await wrapper.find('input[aria-label="上游地址"]').setValue(workspaceUrl)
      expect(wrapper.text()).toContain('更换地址须重新填写 API Key')
      await wrapper.find('input[aria-label="API Key"]').setValue('sk-new-key-0000')
      await buttonByText(wrapper, '保存').trigger('click')
      await flushPromises()
      expect(update).toHaveBeenCalledWith({ wsUrl: workspaceUrl, apiKey: 'sk-new-key-0000' })
    })

    it('shows the error when speech settings fail to load, keeping providers and routes', async () => {
      const pinia = createPinia()
      setActivePinia(pinia)
      useAuthStore().$patch({ permissions: ['admin:write'] })
      vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue([provider])
      vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue([route])
      vi.spyOn(adminApi, 'getSpeechSettings').mockRejectedValue(new Error('语音识别设置读取失败'))
      vi.spyOn(adminApi, 'getSpeechUsage').mockResolvedValue({ calls: 0, audioSeconds: 0, failures: 0, failureRate: 0 })
      const wrapper = mount(ModelGovernanceView, {
        attachTo: document.body,
        global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } },
      })
      wrappers.push(wrapper)
      await flushPromises()
      expect(wrapper.text()).toContain('DeepSeek 官方')
      await wrapper.findAll('.el-tabs__item').find(item => item.text() === '语音识别')!.trigger('click')
      await flushPromises()
      expect(wrapper.find('.speech-settings__error').text()).toContain('语音识别设置读取失败')
    })

    it('a saved address with the wrong path shows as unavailable with the path hint', async () => {
      mockSpeech({ ...speechSettings, wsUrl: 'wss://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', available: false })
      const pinia = createPinia()
      setActivePinia(pinia)
      useAuthStore().$patch({ permissions: ['admin:*'] })
      vi.spyOn(adminApi, 'getModelProviders').mockResolvedValue([provider])
      vi.spyOn(adminApi, 'getModelRoutes').mockResolvedValue([route])
      const wrapper = mount(ModelGovernanceView, {
        attachTo: document.body,
        global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } },
      })
      wrappers.push(wrapper)
      await flushPromises()
      expect(wrapper.find('.overview-strip').text()).toContain('不可用')
      await wrapper.findAll('.el-tabs__item').find(item => item.text() === '语音识别')!.trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('路径须为 /api-ws/v1/inference')
    })
  })
})
