import ElementPlus, { ElMessageBox } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { WorkspaceMember } from '@/types/domain'
import WorkspaceMemberDialog from './WorkspaceMemberDialog.vue'

const employees: WorkspaceMember[] = [
  { userId: 'u-owner', displayName: '林岚', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z', department: '供应链中心' },
  { userId: 'u-member-2', displayName: '郑野', role: 'member', joinedAt: '2026-09-01T06:00:00.000Z', department: '供应链中心' },
  { userId: 'u-member-3', displayName: '周航', role: 'member', joinedAt: '2026-09-02T00:00:00.000Z', department: '计划部' },
  { userId: 'u-member', displayName: '陈默', role: 'member', joinedAt: '2026-09-03T00:00:00.000Z', department: '计划部' },
  { userId: 'u-viewer', displayName: '苏晚', role: 'member', joinedAt: '2026-09-04T00:00:00.000Z', department: '未分配部门' },
]

function mountDialog(props: Record<string, unknown> = {}) {
  return mount(WorkspaceMemberDialog, {
    props: {
      open: true,
      workspaceId: 'ws-team',
      workspaceName: '供应链团队',
      currentUserRole: 'owner',
      members: employees,
      ...props,
    },
    global: { plugins: [ElementPlus] },
  })
}

/** el-dialog teleports by default; the component opts out so the panel is queryable. */
function panelOf(wrapper: ReturnType<typeof mountDialog>) {
  return wrapper.find('.member-dialog__body')
}

describe('WorkspaceMemberDialog', () => {
  beforeEach(() => {
    vi.spyOn(workbenchApi, 'listMemberCandidates').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'previewMemberDisclosureImpact').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'previewKnowledgePause').mockResolvedValue({ names: [] })
  })

  it('renders the employee segment with a close footer', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    const panel = panelOf(wrapper)

    expect(wrapper.text()).toContain('管理成员')
    expect(panel.find('[data-testid="member-section-employee"]').exists()).toBe(true)
    // Agent 治理已独立到「管理 Agent」弹窗：此处不再渲染 Agent 区块。
    expect(panel.find('[data-testid="member-section-agent"]').exists()).toBe(false)
    // 只有创建人与成员两类，不再提供身份下拉。
    expect(panel.findAll('[data-testid="member-role-select"]')).toHaveLength(0)
    expect(panel.findAll('[data-testid="member-role-owner"]').map(item => item.text())).toEqual(['创建人'])

    const close = panel.find('[data-testid="member-dialog-close"]')
    expect(close.exists()).toBe(true)
    await close.trigger('click')
    expect(wrapper.emitted('update:open')?.at(-1)).toEqual([false])
  })

  it('never renders an "可用能力" entry (plan 3.2 / AC-18)', async () => {
    const wrapper = mountDialog()
    await flushPromises()

    expect(wrapper.text()).not.toContain('可用能力')
  })

  it('excludes already joined employees from the add-employee search results', async () => {
    vi.mocked(workbenchApi.listMemberCandidates).mockResolvedValue({
      items: [
        { id: 'u-member', displayName: '陈默', department: '计划部' },
        { id: 'u-new', displayName: '何雨', department: '采购部' },
      ],
      nextCursor: null,
    })
    const wrapper = mountDialog()
    await flushPromises()

    await panelOf(wrapper).find('[data-testid="member-add-employee"]').trigger('click')
    await panelOf(wrapper).find('[data-testid="member-candidate-search"]').setValue('何')
    // 搜索输入有 300ms 防抖：条件等待请求真正发出，替代固定 350ms sleep，减少时序依赖。
    await vi.waitFor(
      () => expect(workbenchApi.listMemberCandidates).toHaveBeenCalledWith('ws-team', { query: '何', limit: 10 }),
      { timeout: 5_000 },
    )
    await flushPromises()

    expect(workbenchApi.listMemberCandidates).toHaveBeenCalledWith('ws-team', { query: '何', limit: 10 })
    const results = panelOf(wrapper).findAll('[data-testid="member-candidate-row"]')
    expect(results.map(row => row.find('.member-dialog__copy').text())).toEqual(['何雨采购部'])
  })

  it('adds a searched employee with the selected role (server-side paging respected)', async () => {
    vi.mocked(workbenchApi.listMemberCandidates).mockResolvedValue({
      items: [{ id: 'u-new', displayName: '何雨', department: '采购部' }],
      nextCursor: null,
    })
    const addMember = vi.spyOn(workbenchApi, 'addWorkspaceMember').mockResolvedValue({
      userId: 'u-new',
      displayName: '何雨',
      role: 'member',
      joinedAt: '2026-09-10T00:00:00.000Z',
    })
    const wrapper = mountDialog()
    await flushPromises()

    await panelOf(wrapper).find('[data-testid="member-add-employee"]').trigger('click')
    await panelOf(wrapper).find('[data-testid="member-candidate-search"]').setValue('何')
    // 搜索输入有 300ms 防抖：条件等待请求真正发出，替代固定 350ms sleep，减少时序依赖。
    await vi.waitFor(
      () => expect(workbenchApi.listMemberCandidates).toHaveBeenCalledWith('ws-team', { query: '何', limit: 10 }),
      { timeout: 5_000 },
    )
    await flushPromises()

    await panelOf(wrapper).find('[data-testid="member-candidate-row"] button').trigger('click')
    await flushPromises()

    expect(addMember).toHaveBeenCalledWith('ws-team', { userId: 'u-new', role: 'member' })
    expect(wrapper.emitted('refresh')).toBeTruthy()
  })

  it('数据范围已停用（RO-S1）：添加员工不再预览收紧影响，也不弹确认', async () => {
    vi.mocked(workbenchApi.listMemberCandidates).mockResolvedValue({
      items: [{ id: 'u-narrow', displayName: '许宁', department: '财务部' }],
      nextCursor: null,
    })
    vi.mocked(workbenchApi.previewMemberDisclosureImpact).mockResolvedValue([
      { agentMemberId: 'wam-1', name: '经营分析助手', lostDataScopes: ['scope:finance'] },
    ])
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    const addMember = vi.spyOn(workbenchApi, 'addWorkspaceMember')
    const wrapper = mountDialog()
    await flushPromises()

    await panelOf(wrapper).find('[data-testid="member-add-employee"]').trigger('click')
    await panelOf(wrapper).find('[data-testid="member-candidate-search"]').setValue('许')
    await vi.waitFor(
      () => expect(workbenchApi.listMemberCandidates).toHaveBeenCalledWith('ws-team', { query: '许', limit: 10 }),
      { timeout: 5_000 },
    )
    await flushPromises()
    await panelOf(wrapper).find('[data-testid="member-candidate-row"] button').trigger('click')
    await flushPromises()

    expect(workbenchApi.previewMemberDisclosureImpact).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    expect(addMember).toHaveBeenCalledWith('ws-team', { userId: 'u-narrow', role: 'member' })
  })

  it('keeps a trailing cursor to load more employee candidates', async () => {
    vi.mocked(workbenchApi.listMemberCandidates)
      .mockResolvedValueOnce({
        items: [{ id: 'u-a', displayName: '何雨', department: '采购部' }],
        nextCursor: 'cursor-1',
      })
      .mockResolvedValueOnce({
        items: [{ id: 'u-b', displayName: '何晴', department: '财务部' }],
        nextCursor: null,
      })
    const wrapper = mountDialog()
    await flushPromises()

    await panelOf(wrapper).find('[data-testid="member-add-employee"]').trigger('click')
    await flushPromises()

    const loadMore = panelOf(wrapper).find('[data-testid="member-candidate-more"]')
    expect(loadMore.exists()).toBe(true)
    await loadMore.trigger('click')
    await flushPromises()

    expect(workbenchApi.listMemberCandidates).toHaveBeenLastCalledWith('ws-team', { cursor: 'cursor-1', limit: 10 })
    const names = panelOf(wrapper)
      .findAll('[data-testid="member-candidate-row"]')
      .map(row => row.find('.member-dialog__copy').text())
    expect(names).toEqual(['何雨采购部', '何晴财务部'])
  })

  it('lets any member remove anyone except the creator', async () => {
    for (const currentUserRole of ['owner', 'member'] as const) {
      const wrapper = mountDialog({ currentUserRole })
      await flushPromises()
      const panel = panelOf(wrapper)
      // 创建人（行 0）没有移除入口，其余 4 位成员都有。
      expect(panel.findAll('[data-testid="member-remove"]')).toHaveLength(4)
      expect(panel.find('[data-testid="member-add-employee"]').exists()).toBe(true)
      wrapper.unmount()
    }
  })

  it('renders a read-only list while the identity is unknown', async () => {
    const wrapper = mountDialog({ currentUserRole: null })
    await flushPromises()
    const panel = panelOf(wrapper)

    expect(panel.findAll('[data-testid="member-remove"]')).toHaveLength(0)
    expect(panel.find('[data-testid="member-add-employee"]').exists()).toBe(false)
  })

  it('加入会让知识库暂停检索时先列出，取消则不添加（GC-S4）', async () => {
    vi.mocked(workbenchApi.listMemberCandidates).mockResolvedValue({ items: [{ id: 'u-new', displayName: '何雨', department: '采购部' }], nextCursor: null })
    vi.mocked(workbenchApi.previewKnowledgePause).mockResolvedValue({ names: ['行政办公指南'] })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReset().mockRejectedValueOnce(new Error('cancel')).mockResolvedValue('confirm' as never)
    const addMember = vi.spyOn(workbenchApi, 'addWorkspaceMember').mockReset().mockResolvedValue({} as never)
    const wrapper = mountDialog()
    await flushPromises()
    await panelOf(wrapper).get('[data-testid="member-add-employee"]').trigger('click')
    await flushPromises()
    const add = async () => {
      await panelOf(wrapper).get('[data-testid="member-candidate-row"] button').trigger('click')
      await flushPromises()
    }
    await add()
    expect(workbenchApi.previewKnowledgePause).toHaveBeenCalledWith('ws-team', ['u-new'])
    expect(confirm.mock.calls[0]?.[0]).toBe('「行政办公指南」因部分成员无权访问，加入后将暂停检索')
    expect(addMember).not.toHaveBeenCalled()
    await add()
    expect(addMember).toHaveBeenCalledWith('ws-team', { userId: 'u-new', role: 'member' })
  })

  it('confirms removal before calling the API', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const remove = vi.spyOn(workbenchApi, 'removeWorkspaceMember').mockResolvedValue({ userId: 'u-viewer', removed: true })
    const wrapper = mountDialog({ currentUserRole: 'owner' })
    await flushPromises()

    await panelOf(wrapper).findAll('[data-testid="member-remove"]')[3].trigger('click')
    await flushPromises()

    expect(confirm).toHaveBeenCalled()
    expect(remove).toHaveBeenCalledWith('ws-team', 'u-viewer')
    expect(wrapper.emitted('refresh')).toBeTruthy()
  })

  it('does not call the API when removal is cancelled', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    const remove = vi.spyOn(workbenchApi, 'removeWorkspaceMember')
    const wrapper = mountDialog({ currentUserRole: 'owner' })
    await flushPromises()

    await panelOf(wrapper).findAll('[data-testid="member-remove"]')[3].trigger('click')
    await flushPromises()

    expect(remove).not.toHaveBeenCalled()
  })

  it('renders each employee row as 姓名 · 部门（5-T2）', async () => {
    const wrapper = mountDialog()
    await flushPromises()

    const rows = panelOf(wrapper).findAll('[data-testid="member-row"]')
    expect(rows).toHaveLength(5)
    expect(rows[0]?.find('.member-dialog__copy').text()).toContain('林岚')
    expect(rows[0]?.find('.member-dialog__copy').text()).toContain('供应链中心')
    expect(rows[3]?.find('.member-dialog__copy').text()).toContain('计划部')
    // 缺省部门由服务端口径补齐后照常渲染。
    expect(rows[4]?.find('.member-dialog__copy').text()).toContain('未分配部门')
  })

  it('renders the employee empty state', async () => {
    const wrapper = mountDialog({ members: [] })
    await flushPromises()
    expect(panelOf(wrapper).text()).toContain('尚未添加员工')
  })

  it('以归档态打开时隐藏成员写入口，但保留紧急撤权', async () => {
    // design §2.7/§3 + 3-T1 执行轨：归档空间的成员变更会被服务端 403，
    // 渲染出来只会让用户走进死路；但移除成员（紧急收权）必须仍可用。
    const wrapper = mountDialog({ archived: true })
    await flushPromises()

    expect(wrapper.find('[data-testid="member-add-employee"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="member-role-select"]').exists()).toBe(false)
    // 治理例外：撤权入口保留。
    expect(wrapper.findAll('[data-testid="member-remove"]').length).toBeGreaterThan(0)
  })

  it('非归档（默认）仍渲染写入口，避免把归档门禁误加到正常空间', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.find('[data-testid="member-add-employee"]').exists()).toBe(true)
  })
})
