import ElementPlus, { ElMessageBox, ElSelect } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import type { AgentModelOption, AgentModelSetting } from '@/types/domain'
import AgentModelSelect from './AgentModelSelect.vue'

afterEach(() => vi.restoreAllMocks())

const deepseek: AgentModelOption = { id: 'm-1', name: 'DeepSeek V4 Pro', modelKey: 'deepseek-v4-pro', providerName: 'DeepSeek 官方', available: true, webSearch: true, imageInput: true }
const qwen: AgentModelOption = { id: 'm-2', name: 'Qwen Flash', modelKey: 'qwen-flash', providerName: '百炼', available: true, webSearch: false, imageInput: false }
const setting: AgentModelSetting = { agentId: 'agent-1', modelId: null, defaultModel: deepseek, options: [deepseek, qwen] }

async function mountSelect(value: AgentModelSetting = setting, props: Partial<{ readonly: boolean; webSearchOn: boolean }> = {}) {
  vi.spyOn(adminApi, 'getAgentModel').mockResolvedValue(value)
  const save = vi.spyOn(adminApi, 'setAgentModel').mockImplementation(async (_id, modelId) => ({ ...value, modelId }))
  const wrapper = mount(AgentModelSelect, {
    props: { agentId: 'agent-1', readonly: false, webSearchOn: true, ...props }, global: { plugins: [ElementPlus] },
  })
  await flushPromises()
  return { wrapper, save, select: wrapper.findComponent(ElSelect) }
}

it('默认显示跟随平台默认及其模型，不提示能力限制', async () => {
  const { wrapper, select } = await mountSelect()
  expect(select.text()).toContain('跟随平台默认（DeepSeek V4 Pro）')
  expect(wrapper.find('[data-testid="agent-model-warning"]').exists()).toBe(false)
})

it('选择模型先说明限制，确认后保存并保留提示；改回默认提交 null', async () => {
  const { wrapper, save, select } = await mountSelect()
  const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
  select.vm.$emit('update:modelValue', 'm-2')
  await flushPromises()
  expect(confirm.mock.calls[0]![0]).toContain('不支持联网搜索、不能看图')
  expect(save).toHaveBeenCalledWith('agent-1', 'm-2')
  expect(wrapper.get('[data-testid="agent-model-warning"]').text()).toBe('不支持联网搜索 · 不能看图')
  select.vm.$emit('update:modelValue', '')
  await flushPromises()
  expect(save).toHaveBeenLastCalledWith('agent-1', null)
})

it('取消时不保存；Agent 没开联网搜索时不提示联网搜索', async () => {
  const { save, select } = await mountSelect(setting, { webSearchOn: false })
  const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
  select.vm.$emit('update:modelValue', 'm-2')
  await flushPromises()
  expect(confirm.mock.calls[0]![0]).not.toContain('联网搜索')
  expect(save).not.toHaveBeenCalled()
})

it('指定的模型已不可用时提示；只读时不能修改', async () => {
  const { wrapper, select } = await mountSelect({ ...setting, modelId: 'm-2', options: [deepseek, { ...qwen, available: false }] }, { readonly: true })
  expect(wrapper.get('[data-testid="agent-model-warning"]').text()).toContain('已不可用')
  expect(select.props('disabled')).toBe(true)
})
