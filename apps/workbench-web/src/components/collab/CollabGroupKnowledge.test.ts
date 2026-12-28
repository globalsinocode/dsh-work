import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CollabGroupKnowledge from './CollabGroupKnowledge.vue'

const api = vi.hoisted(() => ({
  getKnowledgeStatus: vi.fn(),
  getWorkspaceKnowledgeBases: vi.fn(),
  listWorkspaceKnowledgeCandidates: vi.fn(),
  addWorkspaceKnowledgeBase: vi.fn(),
  removeWorkspaceKnowledgeBase: vi.fn(),
}))
vi.mock('@/api/client', () => ({ workbenchApi: api }))
const notifyActionFailure = vi.hoisted(() => vi.fn())
vi.mock('@/utils/feedback', () => ({ notifyActionFailure }))

enableAutoUnmount(afterEach)

const supply = { id: 'kb-supply', name: '供应链制度库', paused: false }
const office = { id: 'kb-office', name: '行政办公指南', paused: true }

async function mountSection(props: Record<string, unknown> = {}) {
  const wrapper = mount(CollabGroupKnowledge, {
    props: { workspaceId: 'ws-1', canManage: true, memberKey: 'U1,U2', ...props },
    global: {
      plugins: [ElementPlus],
      stubs: { ElDialog: { props: ['modelValue', 'title'], template: '<div v-if="modelValue" role="dialog"><slot /><slot name="footer" /></div>' } },
    },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(api).forEach(fn => fn.mockReset())
  notifyActionFailure.mockReset()
  api.getKnowledgeStatus.mockResolvedValue({ enabled: true, level: 'view' })
  api.getWorkspaceKnowledgeBases.mockResolvedValue({ items: [supply, office], hiddenCount: 1 })
})

describe('CollabGroupKnowledge（GC-S4 群知识库）', () => {
  it('暂停的写明原因，看不到的只写数量；成员变化后重取', async () => {
    const wrapper = await mountSection()
    expect(wrapper.findAll('li').map(item => item.text())).toEqual([
      '供应链制度库', '行政办公指南因部分成员无权访问，已暂停检索', '1 个知识库已暂停检索',
    ])
    api.getWorkspaceKnowledgeBases.mockResolvedValue({ items: [supply, { ...office, paused: false }], hiddenCount: 0 })
    await wrapper.setProps({ memberKey: 'U1' })
    await flushPromises()
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(['供应链制度库', '行政办公指南'])
  })

  it('没有知识库且不能添加时不显示；归档的群只读', async () => {
    api.getKnowledgeStatus.mockResolvedValue({ enabled: false, level: 'none' })
    api.getWorkspaceKnowledgeBases.mockResolvedValueOnce({ items: [], hiddenCount: 0 })
    expect((await mountSection()).find('section').exists()).toBe(false)
    const archived = await mountSection({ canManage: false })
    expect(archived.findAll('li')).toHaveLength(3)
    expect(archived.findAll('button')).toHaveLength(0)
  })

  it('逐个添加选中的知识库，有成员看不到的不能选；中途失败时留下没加上的', async () => {
    api.getWorkspaceKnowledgeBases.mockResolvedValue({ items: [], hiddenCount: 0 })
    api.listWorkspaceKnowledgeCandidates.mockResolvedValue([
      { id: 'kb-supply', name: '供应链制度库', available: true }, { id: 'kb-all', name: '全员制度汇编', available: true },
      { id: 'kb-finance', name: '财务制度库', available: false },
    ])
    api.addWorkspaceKnowledgeBase.mockResolvedValueOnce({ items: [supply], hiddenCount: 0 }).mockRejectedValueOnce(new Error('部分成员无权访问这个知识库，不能添加到群里'))
    const wrapper = await mountSection()
    await wrapper.get('[aria-label="添加知识库"]').trigger('click')
    await flushPromises()
    const dialog = wrapper.get('[role="dialog"]')
    const boxes = dialog.findAll<HTMLInputElement>('input[type="checkbox"]')
    expect(boxes.map(box => box.element.disabled)).toEqual([false, false, true])
    expect(dialog.text()).toContain('财务制度库部分成员无权访问')
    await boxes[0]!.setValue(true)
    await boxes[1]!.setValue(true)
    await dialog.findAll('button').find(button => button.text() === '添加')!.trigger('click')
    await flushPromises()
    expect(api.addWorkspaceKnowledgeBase.mock.calls).toEqual([['ws-1', 'kb-supply'], ['ws-1', 'kb-all']])
    expect(notifyActionFailure).toHaveBeenCalledWith('添加知识库', '“全员制度汇编”', expect.any(Error), expect.any(String))
    expect(wrapper.findAll('.group-knowledge__list li').map(item => item.text())).toEqual(['供应链制度库'])
    expect(wrapper.get('[role="dialog"]').text()).not.toContain('供应链制度库')
  })

  it('确认后移除，取消则保留', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce(new Error('cancel')).mockResolvedValue('confirm' as never)
    api.removeWorkspaceKnowledgeBase.mockResolvedValue({ items: [office], hiddenCount: 1 })
    const wrapper = await mountSection()
    const remove = async () => {
      await wrapper.get('[aria-label="移除 供应链制度库"]').trigger('click')
      await flushPromises()
    }
    await remove()
    expect(api.removeWorkspaceKnowledgeBase).not.toHaveBeenCalled()
    await remove()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(api.removeWorkspaceKnowledgeBase).toHaveBeenCalledWith('ws-1', 'kb-supply')
    expect(wrapper.text()).not.toContain('供应链制度库')
  })
})
