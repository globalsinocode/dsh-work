import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import AddGroupMembersDialog from './AddGroupMembersDialog.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listWorkspaceAgentCandidates: vi.fn(),
    listMemberCandidates: vi.fn(),
    previewMemberDisclosureImpact: vi.fn(),
    previewKnowledgePause: vi.fn(),
    addWorkspaceAgentMember: vi.fn(),
    addWorkspaceMember: vi.fn(),
  },
}))
const confirm = vi.hoisted(() => vi.fn())
vi.mock('element-plus', async importOriginal => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm } }
})
const notifyActionFailure = vi.hoisted(() => vi.fn())
vi.mock('@/utils/feedback', () => ({ notifyActionFailure }))

function mountDialog() {
  return mount(AddGroupMembersDialog, {
    props: { open: true, workspaceId: 'ws-1', workspaceName: '采购协同' },
    global: {
      plugins: [ElementPlus],
      stubs: { ElDialog: { props: ['modelValue', 'title'], template: '<div v-if="modelValue"><h2>{{ title }}</h2><slot /><slot name="footer" /></div>' } },
    },
  })
}

function checkbox(wrapper: ReturnType<typeof mountDialog>, text: string) {
  const label = wrapper.findAll('label.el-checkbox').find(item => item.attributes('aria-label') === text || item.text().includes(text))
  if (!label) throw new Error(`没有找到勾选框：${text}`)
  return label.get('input[type="checkbox"]')
}
const addButton = (wrapper: ReturnType<typeof mountDialog>) => wrapper.findAll('button').find(button => button.text().startsWith('添加'))!

beforeEach(() => {
  vi.mocked(workbenchApi.listWorkspaceAgentCandidates).mockResolvedValue({
    items: [{ agentId: 'a1', name: '库存助手', description: '库存', activeVersionId: 'v1', activeVersion: '1', status: 'published' }],
    nextCursor: null,
  } as never)
  vi.mocked(workbenchApi.listMemberCandidates).mockResolvedValue({
    items: [{ id: 'u2', displayName: '周衡', department: '计划部' }, { id: 'u3', displayName: '赵宁', department: '采购部' }],
    nextCursor: null,
  })
  vi.mocked(workbenchApi.previewMemberDisclosureImpact).mockResolvedValue([])
  vi.mocked(workbenchApi.previewKnowledgePause).mockResolvedValue({ names: [] })
  vi.mocked(workbenchApi.addWorkspaceAgentMember).mockResolvedValue({} as never)
  vi.mocked(workbenchApi.addWorkspaceMember).mockResolvedValue({} as never)
})
afterEach(() => vi.clearAllMocks())

describe('AddGroupMembersDialog', () => {
  it('列出本空间的 AI 同事与同事候选，选中后逐个加入', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(workbenchApi.listWorkspaceAgentCandidates).toHaveBeenCalledWith('ws-1', { query: undefined, cursor: undefined, limit: 30 })
    expect(workbenchApi.listMemberCandidates).toHaveBeenCalledWith('ws-1', { query: undefined, cursor: undefined, limit: 30 })
    expect(addButton(wrapper).attributes('disabled')).toBeDefined()

    await checkbox(wrapper, '库存助手').setValue(true)
    await checkbox(wrapper, '赵宁').setValue(true)
    expect(addButton(wrapper).text()).toBe('添加 2 位')
    await addButton(wrapper).trigger('click')
    await flushPromises()

    expect(workbenchApi.addWorkspaceAgentMember).toHaveBeenCalledWith('ws-1', { agentId: 'a1' })
    expect(workbenchApi.addWorkspaceMember).toHaveBeenCalledWith('ws-1', { userId: 'u3', role: 'member' })
    expect(wrapper.emitted('added')).toHaveLength(1)
    expect(wrapper.emitted('update:open')?.[0]).toEqual([false])
  })

  it('数据范围已停用（RO-S1）：添加同事不再预览收紧影响，也不弹确认', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    await checkbox(wrapper, '全选同事').setValue(true)
    await addButton(wrapper).trigger('click')
    await flushPromises()

    expect(workbenchApi.previewMemberDisclosureImpact).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(workbenchApi.addWorkspaceMember).toHaveBeenCalled()
  })

  it('选中同事后列出加入会暂停检索的知识库，仍可继续添加；查不到时不妨碍添加（GC-S4）', async () => {
    let answer: (names: string[]) => void = () => {}
    vi.mocked(workbenchApi.previewKnowledgePause)
      .mockReturnValueOnce(new Promise(resolve => { answer = names => resolve({ names }) }))
      .mockRejectedValueOnce(new Error('暂不可用'))
    const wrapper = mountDialog()
    await flushPromises()
    const notice = () => wrapper.find('[data-testid="knowledge-pause-notice"]')
    await checkbox(wrapper, '库存助手').setValue(true)
    expect(workbenchApi.previewKnowledgePause).not.toHaveBeenCalled()
    await checkbox(wrapper, '赵宁').setValue(true)
    expect(workbenchApi.previewKnowledgePause).toHaveBeenCalledWith('ws-1', ['u3'])
    expect(addButton(wrapper).attributes('disabled'), '结果出来前不能确认').toBeDefined()
    answer(['行政办公指南', '采购制度'])
    await flushPromises()
    expect(notice().text()).toBe('「行政办公指南」「采购制度」因部分成员无权访问，加入后将暂停检索')
    expect(addButton(wrapper).attributes('disabled')).toBeUndefined()

    await checkbox(wrapper, '周衡').setValue(true)
    await flushPromises()
    expect(notice().exists()).toBe(false)
    expect(addButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('部分失败时列出未加入的成员并保留其选择', async () => {
    vi.mocked(workbenchApi.addWorkspaceMember).mockImplementation(async (_workspaceId, input) => {
      if (input.userId === 'u3') throw new Error('该员工已停用，不能添加为成员')
      return {} as never
    })
    const wrapper = mountDialog()
    await flushPromises()
    await checkbox(wrapper, '全选同事').setValue(true)
    await addButton(wrapper).trigger('click')
    await flushPromises()

    expect(notifyActionFailure).toHaveBeenCalledWith('添加成员', '“赵宁”', expect.any(Error), expect.stringContaining('其余 1 位已加入'))
    expect(wrapper.emitted('added')).toHaveLength(1)
    expect(wrapper.emitted('update:open')).toBeUndefined()
    expect(wrapper.get('aside[aria-label="已选成员"]').text()).toContain('已选 1')
    expect(wrapper.get('aside[aria-label="已选成员"]').text()).toContain('赵宁')
  })
})
