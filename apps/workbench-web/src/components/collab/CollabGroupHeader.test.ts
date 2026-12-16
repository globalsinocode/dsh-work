import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { describe, expect, it } from 'vitest'

import CollabGroupHeader from './CollabGroupHeader.vue'
import type { Workspace } from '@/types/domain'

const workspace = { id: 'ws-1', name: '渠道复盘', memberCount: 4, status: 'active' } as Workspace

function mountHeader(props: Record<string, unknown> = {}) {
  return mount(CollabGroupHeader, {
    props: {
      workspace, tabs: [{ id: 'chat', label: '对话', count: '' }, { id: 'tasks', label: '任务', count: 3 }],
      activeTab: 'chat', canManageMembers: false, canCreateTask: true, infoOpen: false, ...props,
    },
    global: { plugins: [ElementPlus] },
  })
}

describe('CollabGroupHeader（方案 14.3、14.4）', () => {
  it('标题行固定“拆解项目”与“新建任务”；拆解项目带上规划助手名称', async () => {
    const wrapper = mountHeader({ plannerName: '规划助手' })
    await wrapper.get('[data-testid="collab-plan-project"]').trigger('click')
    expect(wrapper.emitted('plan-project')).toEqual([['规划助手']])
    await wrapper.get('[data-testid="collab-create-task"]').trigger('click')
    expect(wrapper.emitted('create-task')).toHaveLength(1)
  })

  it('没有规划助手或不能新建任务时不显示“拆解项目”', () => {
    expect(mountHeader().find('[data-testid="collab-plan-project"]').exists()).toBe(false)
    const readonly = mountHeader({ plannerName: '规划助手', canCreateTask: false })
    expect(readonly.find('[data-testid="collab-plan-project"]').exists()).toBe(false)
    expect(readonly.find('[data-testid="collab-create-task"]').exists()).toBe(false)
  })
})
