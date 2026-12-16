import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { AgentDefinition, AgentVersionHistoryItem, AgentVersionRecord } from '@/types/domain'
import AgentVersionsPanel from './AgentVersionsPanel.vue'

afterEach(() => vi.restoreAllMocks())

const agentId = 'agent-versions-ui'

const history: AgentVersionHistoryItem[] = [
  { id: 'agent-version-3', version: '0.3.0', status: 'draft', summary: '第三版草稿', createdAt: '2026-10-16T02:00:00.000Z',
    createdBy: '管理员', publishedAt: null, publishedBy: null, active: false },
  { id: 'agent-version-2', version: '0.2.0', status: 'published', summary: '第二版', createdAt: '2026-10-16T01:00:00.000Z',
    createdBy: '管理员', publishedAt: '2026-10-16T01:10:00.000Z', publishedBy: '管理员', active: true },
  { id: 'agent-version-1', version: '0.1.0', status: 'published', summary: '第一版', createdAt: '2026-10-15T01:00:00.000Z',
    createdBy: '管理员', publishedAt: '2026-10-15T01:10:00.000Z', publishedBy: '管理员', active: false },
]

async function mountPanel(canManage = true) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const load = vi.spyOn(adminApi, 'getAgentVersionHistory').mockResolvedValue({ items: history })
  const wrapper = mount(AgentVersionsPanel, {
    props: { agentId, canManage },
    global: { plugins: [pinia, ElementPlus], stubs: { teleport: true } },
  })
  await flushPromises()
  return { wrapper, load }
}

it('只有曾发布且非当前的版本可以回滚，回滚后重新读取', async () => {
  const { wrapper, load } = await mountPanel()
  const rollback = vi.spyOn(useContentStore(), 'rollbackAgent').mockResolvedValue({ id: agentId } as AgentDefinition)
  vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
  try {
    expect(wrapper.text()).toContain('第三版草稿')
    expect(wrapper.text()).toContain('当前')
    const buttons = wrapper.findAll('[data-action="rollback-agent"]')
    expect(buttons).toHaveLength(1)
    await buttons[0]!.trigger('click')
    await flushPromises()
    // 回传打开详情时读到的修订号；未读取过定义时不带（服务端不校验）。
    expect(rollback).toHaveBeenCalledWith(agentId, '0.1.0', undefined)
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
  }
})

it('只读用户看不到回滚操作；读取失败时可以重试', async () => {
  const { wrapper } = await mountPanel(false)
  try {
    expect(wrapper.find('[data-action="rollback-agent"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
  const pinia = createPinia()
  setActivePinia(pinia)
  const load = vi.spyOn(adminApi, 'getAgentVersionHistory').mockRejectedValueOnce(new Error('版本历史暂不可用'))
    .mockResolvedValue({ items: history })
  const failing = mount(AgentVersionsPanel, { props: { agentId, canManage: true }, global: { plugins: [pinia, ElementPlus] } })
  await flushPromises()
  try {
    expect(failing.text()).toContain('版本历史暂不可用')
    await failing.findAll('button').find(item => item.text() === '重新读取')!.trigger('click')
    await flushPromises()
    expect(load).toHaveBeenCalled()
    expect(failing.text()).not.toContain('版本历史暂不可用')
    expect(failing.text()).toContain('第二版')
  } finally {
    failing.unmount()
  }
})

it('版本较多时分页读取，点击“加载更早的版本”接着上一页读取', async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const load = vi.spyOn(adminApi, 'getAgentVersionHistory')
    .mockResolvedValueOnce({ items: history.slice(0, 2), nextCursor: 'agent-version-2' })
    .mockResolvedValueOnce({ items: history.slice(2), nextCursor: null })
  const wrapper = mount(AgentVersionsPanel, { props: { agentId, canManage: true }, global: { plugins: [pinia, ElementPlus] } })
  await flushPromises()
  try {
    expect(load).toHaveBeenLastCalledWith(agentId, { limit: 20 })
    expect(wrapper.text()).not.toContain('第一版')
    await wrapper.get('[data-action="load-more-versions"]').trigger('click')
    await flushPromises()
    expect(load).toHaveBeenLastCalledWith(agentId, { limit: 20, before: 'agent-version-2' })
    expect(wrapper.text()).toContain('第一版')
    expect(wrapper.find('[data-action="load-more-versions"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

function record(version: string, overrides: Partial<AgentVersionRecord> = {}): AgentVersionRecord {
  return {
    id: `agent-version-${version}`, agentId, version, status: 'published', createdAt: '2026-10-16T01:00:00.000Z', createdBy: '管理员',
    summary: '', name: '版本 Agent', description: '用于验证版本对比。', welcomeMessage: '', examplePrompts: ['总结周报'],
    systemPrompt: '你是测试 Agent。', workInstructions: '', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], capabilities: { webSearchEnabled: false }, mcpScope: { mode: 'none', connectorIds: [] },
    ...overrides,
  }
}

it('查看历史版本时与当前版本逐项对比，并可只看不同', async () => {
  const { wrapper } = await mountPanel()
  const read = vi.spyOn(adminApi, 'getAgentVersion').mockImplementation(async (_id, version) => version === '0.2.0'
    ? record('0.2.0', { examplePrompts: ['总结周报', '列出风险'], capabilities: { webSearchEnabled: true } })
    : record('0.1.0'))
  vi.spyOn(adminApi, 'getAgentCapabilities').mockResolvedValue([
    { key: 'webSearch', apiField: 'webSearchEnabled', label: '联网搜索', switchLabel: '允许联网搜索', description: '' },
  ])
  try {
    const view = wrapper.findAll('[data-action="view-agent-version"]')
    expect(view.map(item => item.text())).toEqual(['查看对比', '查看', '查看对比'])
    await view[2]!.trigger('click')
    await flushPromises()
    expect(read).toHaveBeenCalledWith(agentId, '0.1.0')
    expect(read).toHaveBeenCalledWith(agentId, '0.2.0')
    const dialog = wrapper.get('[data-testid="agent-version-compare"]')
    expect(dialog.text()).toContain('与当前版本 v0.2.0 对比：2 项不同')
    expect(dialog.findAll('[data-changed]').map(row => row.attributes('data-field'))).toEqual(['examplePrompts', 'capabilities'])
    expect(dialog.get('[data-field="capabilities"]').text()).toContain('均未开启')
    expect(dialog.get('[data-field="capabilities"]').text()).toContain('联网搜索')

    await dialog.get('[data-action="only-changes"] input').setValue(true)
    await flushPromises()
    expect(wrapper.get('[data-testid="agent-version-compare"]').findAll('tbody tr')).toHaveLength(2)
  } finally {
    wrapper.unmount()
  }
})
