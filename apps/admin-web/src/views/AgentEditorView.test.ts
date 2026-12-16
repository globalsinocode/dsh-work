import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type { AgentAccess, AgentDefinition, AgentVersionRecord } from '@/types/domain'
import AgentEditorView from './AgentEditorView.vue'

afterEach(() => vi.restoreAllMocks())

const freshAgent: AgentDefinition = {
  id: 'agent-editor-ui', name: '质量异常分析助手', description: '分析质量异常并给出 8D 报告初稿与改进建议。', owner: '陈默',
  department: 'platform', visibility: '未设置', allowWorkspaceJoin: true,
  status: 'draft', version: '0.1.0', activeVersion: null, pendingVersionStatus: 'draft',
  welcomeMessage: '', examplePrompts: ['帮我分析这批来料不良'], systemPrompt: '你是质量异常分析助手，只依据员工提供的数据分析原因。',
  workInstructions: '', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
  skills: [], capabilities: { webSearchEnabled: true }, mcpScope: { mode: 'none', connectorIds: [] }, updatedAt: '2026-12-08 08:00', revision: '1',
}
const publishedAgent: AgentDefinition = { ...freshAgent, status: 'published', version: '1.1.0', activeVersion: '1.0.0', welcomeMessage: '你好' }

function record(agent: AgentDefinition, overrides: Partial<AgentVersionRecord> = {}): AgentVersionRecord {
  return {
    id: 'agent-version-1', agentId: agent.id, version: '1.0.0', status: 'published', createdAt: '2026-12-01', createdBy: '陈默', summary: '',
    name: agent.name, description: agent.description, welcomeMessage: agent.welcomeMessage, examplePrompts: agent.examplePrompts,
    systemPrompt: agent.systemPrompt, workInstructions: '', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], capabilities: { webSearchEnabled: true }, mcpScope: { mode: 'none', connectorIds: [] },
    ...overrides,
  }
}

function access(overrides: Partial<AgentAccess> = {}): AgentAccess {
  return {
    agentId: freshAgent.id, revision: 2, principalId: 'principal-1', principalStatus: 'active',
    visibility: { all: false, departments: [], users: [] }, capabilities: [], routines: [], ...overrides,
  }
}

const Empty = defineComponent({ render: () => h('div') })
const Stub = (name: string) => defineComponent({ name, setup: () => () => h('div', { class: `${name}-stub` }) })
const audienceSave = vi.fn<(options?: { confirm?: boolean }) => Promise<boolean>>(async () => true)
const audienceValidate = vi.fn<() => boolean>(() => true)
const AudienceStub = defineComponent({
  name: 'AgentAudienceStep',
  props: { agent: Object, canManage: Boolean, embedded: Boolean },
  setup(props, { expose }) {
    expose({ save: audienceSave, validateRequired: audienceValidate, dirty: false })
    return () => h('div', { class: 'audience-stub', 'data-embedded': String(props.embedded) })
  },
})

async function mountEditor(options: { agent?: AgentDefinition; path: string; access?: AgentAccess; active?: AgentVersionRecord }) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions: ['admin:write'] })
  const content = useContentStore()
  if (options.agent) content.$patch({ agents: [options.agent] })
  vi.spyOn(content, 'load').mockResolvedValue(undefined)
  vi.spyOn(adminApi, 'getAgent').mockImplementation(async id => ({ agent: content.agentDetails[id] ?? options.agent! }))
  vi.spyOn(adminApi, 'getAgentAccess').mockResolvedValue(options.access ?? access())
  vi.spyOn(adminApi, 'getAgentLimits').mockRejectedValue(new Error('offline'))
  if (options.active) vi.spyOn(adminApi, 'getAgentVersion').mockResolvedValue(options.active)
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/agents/:agentId', name: 'agent-detail', component: AgentEditorView },
    { path: '/agents', component: Empty },
  ] })
  await router.push(options.path)
  await router.isReady()
  const wrapper = mount(AgentEditorView, { global: { plugins: [pinia, router, ElementPlus], stubs: {
    teleport: true,
    AgentAudienceStep: AudienceStub,
    AgentCapabilityStep: Stub('AgentCapabilityStep'),
    AgentReleasePanel: Stub('AgentReleasePanel'),
    AgentRoutinePanel: Stub('AgentRoutinePanel'),
    AgentExperiencePanel: Stub('AgentExperiencePanel'),
    AgentVersionsPanel: Stub('AgentVersionsPanel'),
    AgentRunsPanel: Stub('AgentRunsPanel'),
  } } })
  await flushPromises()
  return { wrapper, router, content }
}

it('新建：第一步只填基本信息，下一步时创建草稿并默认开启全部能力', async () => {
  vi.spyOn(adminApi, 'getAgentCapabilities').mockResolvedValue([
    { key: 'webSearch', apiField: 'webSearchEnabled', label: '联网搜索', switchLabel: '允许联网搜索', description: '' },
    { key: 'planning', apiField: 'planningEnabled', label: '先出计划', switchLabel: '复杂任务先出计划', description: '' },
  ])
  const { wrapper, router, content } = await mountEditor({ path: '/agents/new' })
  const create = vi.spyOn(content, 'createAgentDraft').mockImplementation(async input => {
    const created = { ...freshAgent, id: input.id, name: input.name, description: input.description }
    content.$patch({ agentDetails: { [created.id]: created } })
    return created
  })
  try {
    expect(wrapper.findAll('nav[aria-label="配置步骤"] .editor-step').map(step => step.text().replace(/\s+/g, '')))
      .toEqual(['1基本信息', '2人格与规程', '3能力', '4谁能用', '5发布'])
    expect(wrapper.find('[role="tablist"][aria-label="Agent 分区"]').exists()).toBe(false)

    await wrapper.get('[data-action="next-step"]').trigger('click')
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    expect(wrapper.findAll('.el-form-item.is-error')).toHaveLength(2)

    await wrapper.get('input[aria-label="名称"]').setValue('质量异常分析助手')
    await wrapper.get('textarea[aria-label="说明"]').setValue('分析质量异常并给出 8D 报告初稿与改进建议。')
    expect(wrapper.get('[data-testid="agent-employee-preview"]').text()).toContain('质量异常分析助手')
    await wrapper.get('[data-action="next-step"]').trigger('click')
    await flushPromises()

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: '质量异常分析助手', webSearchEnabled: true, planningEnabled: true,
      systemPrompt: expect.stringContaining('# 质量异常分析助手'),
    }))
    const created = create.mock.calls[0]![0]
    expect(router.currentRoute.value.params.agentId).toBe(created.id)
    expect(router.currentRoute.value.query.section).toBe('soul')
  } finally {
    wrapper.unmount()
  }
})

it('从未发布：离开“谁能用”前检查必填并保存；没选谁能用时不能进入发布', async () => {
  const { wrapper, router } = await mountEditor({ agent: freshAgent, path: `/agents/${freshAgent.id}?section=capabilities` })
  try {
    await wrapper.get('[data-step="release"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query.section).toBe('access')
    expect(wrapper.get('.audience-stub').attributes('data-embedded')).toBe('true')

    audienceValidate.mockReturnValueOnce(false)
    await wrapper.get('[data-action="next-step"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.query.section).toBe('access')
    expect(audienceSave).not.toHaveBeenCalled()

    await wrapper.get('[data-action="next-step"]').trigger('click')
    await flushPromises()
    expect(audienceSave).toHaveBeenCalledWith({ confirm: false, discardIfEmpty: false })
    expect(router.currentRoute.value.query.section).toBe('release')
  } finally {
    wrapper.unmount()
  }
})

it('已发布：配置标签加运营标签，有未发布修改的标签带蓝点，旧地址映射到新分区', async () => {
  const { wrapper } = await mountEditor({
    agent: publishedAgent, path: `/agents/${publishedAgent.id}?section=profile`,
    access: access({ visibility: { all: true, departments: [], users: [] } }),
    active: record(publishedAgent, { welcomeMessage: '旧的欢迎语' }),
  })
  try {
    const tabs = wrapper.findAll('[role="tab"]')
    expect(tabs.map(tab => tab.text())).toEqual(['基本信息', '人格与规程', '能力', '谁能用', '发布', '主动任务', '经验', '版本', '运行记录'])
    expect(wrapper.get('[role="tab"][aria-selected="true"]').text()).toBe('基本信息')
    const dotted = tabs.filter(tab => tab.find('[data-testid="tab-changed"]').exists()).map(tab => tab.text())
    expect(dotted).toEqual(['基本信息', '发布'])
    expect(wrapper.find('[data-action="next-step"]').exists()).toBe(false)
    expect(wrapper.get('[data-action="disable-agent"]').text()).toBe('停用')
  } finally {
    wrapper.unmount()
  }
})
