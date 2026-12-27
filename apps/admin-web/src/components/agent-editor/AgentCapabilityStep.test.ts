import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import { provideAgentDraftEditor } from '@/composables/use-agent-draft'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type { AgentAccess, AgentDefinition } from '@/types/domain'
import AgentCapabilityStep from './AgentCapabilityStep.vue'

afterEach(() => vi.restoreAllMocks())

const agent: AgentDefinition = {
  id: 'agent-capability-ui', name: '质量异常分析助手', description: '分析质量异常并给出 8D 报告初稿与改进建议。', owner: '陈默',
  department: 'platform', visibility: '全体员工', allowWorkspaceJoin: true,
  status: 'published', version: '1.1.0', activeVersion: '1.0.0', pendingVersionStatus: 'draft',
  welcomeMessage: '', examplePrompts: ['帮我分析这批来料不良'], systemPrompt: '你是质量异常分析助手，只依据员工提供的数据分析原因。',
  workInstructions: '', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 600,
  skills: [], capabilities: { webSearchEnabled: true, webFetchEnabled: false }, mcpScope: { mode: 'none', connectorIds: [] },
  updatedAt: '2026-12-08 08:00', revision: '1',
}

const access: AgentAccess = {
  agentId: agent.id, revision: 3, principalId: 'principal-1', principalStatus: 'active',
  visibility: { all: true, departments: [], users: [] },
  capabilities: [
    { key: 'switch:webSearch', kind: 'switch', label: '联网搜索', approved: false, platformDefault: false },
    { key: 'knowledge', kind: 'knowledge', label: '检索企业知识库', approved: true, platformDefault: true },
  ],
  routines: [],
} as AgentAccess

async function mountStep(setup?: () => void) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions: ['admin:write'] })
  setup?.()
  vi.spyOn(adminApi, 'getAgentLimits').mockRejectedValue(new Error('offline'))
  vi.spyOn(adminApi, 'getAgentCapabilities').mockResolvedValue([
    { key: 'webSearch', apiField: 'webSearchEnabled', label: '联网搜索', switchLabel: '允许联网搜索', description: '' },
    { key: 'webFetch', apiField: 'webFetchEnabled', label: '读取网页', switchLabel: '允许读取网页', description: '' },
  ])
  vi.spyOn(adminApi, 'getAgentAccess').mockResolvedValue(access)
  vi.spyOn(adminApi, 'getAgentModel').mockResolvedValue({
    agentId: agent.id, modelId: null, options: [],
    defaultModel: { id: 'model-1', name: 'DeepSeek V4 Pro', modelKey: 'deepseek-v4-pro', providerName: 'DeepSeek 官方', available: true, webSearch: true, imageInput: false },
  })
  vi.spyOn(adminApi, 'getRuntimeLimits').mockResolvedValue([{ id: 'runtime-1', name: '默认 Runtime', timeoutSeconds: 300 }])
  const update = vi.spyOn(adminApi, 'updateAgentAccess').mockImplementation(async (_id, input) => ({
    ...access, revision: 4,
    capabilities: access.capabilities.map(item => ({ ...item, approved: input.approvedCapabilities?.includes(item.key) ?? item.approved })),
  }))
  const Host = defineComponent({
    setup() {
      provideAgentDraftEditor(ref(agent), { canEdit: ref(true) })
      return () => h(AgentCapabilityStep, { agentId: agent.id })
    },
  })
  const wrapper = mount(Host, { attachTo: document.body, global: { plugins: [pinia, ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: { props: ['label'], template: '<span>{{ label }}</span>' } } } })
  await flushPromises()
  return { wrapper, update }
}

it('Skill、MCP、高级配置与模型以紧凑分段切换，高级配置显示开关与实际生效的运行超时', async () => {
  const { wrapper } = await mountStep()
  const tabs = wrapper.get('[role="tablist"][aria-label="能力分类"]').findAll('[role="tab"]')
  expect(tabs.map(tab => tab.text().replace(/\s+/g, ''))).toEqual(['Skill0', 'MCP连接0', '高级配置', '模型'])
  await tabs[2]!.trigger('click')
  expect(wrapper.get('[data-testid="advanced-summary"]').text()).toBe('开启 2/3 · 600 秒 · 20 次调用 · 64 KB')
  // Runtime 的单次执行超时更短：提示实际生效的超时（RP-E2E-06）。
  expect(wrapper.get('[data-testid="agent-effective-timeout"]').text()).toContain('实际 300 秒')
  wrapper.unmount()
})

it('点“模型”只显示模型选择，默认跟随平台默认', async () => {
  const { wrapper } = await mountStep()
  expect(wrapper.get('#cap-pane-model').isVisible()).toBe(false)
  await wrapper.get('#cap-tab-model').trigger('click')
  expect(wrapper.findAll('[role="tabpanel"]').filter(panel => panel.isVisible()).map(panel => panel.attributes('id'))).toEqual(['cap-pane-model'])
  expect(wrapper.get('#cap-pane-model').text()).toContain('跟随平台默认（DeepSeek V4 Pro）')
  wrapper.unmount()
})

it('开启即批准：编辑人无权批准的开关显示“待批准”，平台管理员可就地批准', async () => {
  const { wrapper, update } = await mountStep()
  await wrapper.findAll('[role="tab"]')[2]!.trigger('click')
  const webSearch = wrapper.findAll('.cap-switch').find(item => item.text().includes('联网搜索'))!
  expect(webSearch.text()).toContain('待批准')
  await webSearch.findAll('button').find(button => button.text() === '批准')!.trigger('click')
  await flushPromises()
  expect(update).toHaveBeenCalledWith(agent.id, expect.objectContaining({
    expectedRevision: 3, approvedCapabilities: ['knowledge', 'switch:webSearch'],
  }))
  expect(wrapper.findAll('.cap-switch').find(item => item.text().includes('联网搜索'))!.text()).not.toContain('待批准')
  wrapper.unmount()
})

it('只为这个 Agent 装配的平台内置 Skill 计入 Skill 数并列在已选最前，不能移除；停用后不再显示', async () => {
  const builtin = (id: string, name: string, scenario: 'html-page' | 'app-development', agentId?: string) => ({
    id, name, description: '', version: '1.0.0', scenario, instructions: '', tools: [], files: [], ...(agentId ? { agentId } : {}),
  })
  const status = (disabled: string[]) => ({
    skills: [
      builtin('dsh-work-html-page', 'HTML 页面（平台内置）', 'html-page'),
      builtin('dsh-work-ferry-app', 'Ferry 应用开发（平台内置）', 'app-development', agent.id),
      builtin('dsh-work-other', '其他专用（平台内置）', 'app-development', 'agent-other'),
    ],
    scenarios: [{ id: 'html-page' as const, label: 'HTML 页面' }, { id: 'app-development' as const, label: '应用开发' }],
    disabledBuiltinSkills: disabled,
  })
  const { wrapper } = await mountStep(() => { useContentStore().builtinSkills = status([]) })
  expect(wrapper.get('#cap-tab-skills').text().replace(/\s+/g, '')).toBe('Skill1')
  const fixed = wrapper.findAll('[data-testid="picker-fixed-Skill"]')
  expect(fixed.map(item => item.text())).toEqual(['Ferry 应用开发（平台内置）'])
  expect(fixed[0]!.find('button').exists()).toBe(false)
  expect(wrapper.get('.picker__chosen-head').text()).toContain('已选 1')
  useContentStore().builtinSkills = status(['dsh-work-ferry-app'])
  await flushPromises()
  expect(wrapper.findAll('[data-testid="picker-fixed-Skill"]')).toHaveLength(0)
  expect(wrapper.get('#cap-tab-skills').text().replace(/\s+/g, '')).toBe('Skill0')
  wrapper.unmount()
})
