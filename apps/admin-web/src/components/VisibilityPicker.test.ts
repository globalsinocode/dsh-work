import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import VisibilityPicker from './VisibilityPicker.vue'
import { adminApi } from '../api/client'
import type { VisibilityInput } from '../types/domain'
import { describeVisibility, departmentTree, visibilityNarrowed } from '../utils/visibility'

afterEach(() => vi.restoreAllMocks())

const options = {
  departments: [
    { id: 'dept-root', parentId: null, name: '全公司' },
    { id: 'dept-sales', parentId: 'dept-root', name: '销售部' },
    { id: 'dept-east', parentId: 'dept-sales', name: '华东组' },
  ],
  employees: [
    { id: 'U1', name: '林岚', departmentName: '销售部' },
    { id: 'U2', name: '周宁', departmentName: null },
  ],
}

function mountPicker(modelValue: VisibilityInput, props: Record<string, unknown> = {}) {
  vi.spyOn(adminApi, 'getVisibilityOptions').mockResolvedValue(options)
  const wrapper = mount(VisibilityPicker, {
    props: { modelValue, ...props, 'onUpdate:modelValue': (value: VisibilityInput) => wrapper.setProps({ modelValue: value }) },
    global: { plugins: [ElementPlus] },
  })
  return wrapper
}

type Exposed = { addDepartment: (id: string) => void; addUser: (id: string) => void; setDescendants: (id: string, value: boolean) => void }
const state = (wrapper: ReturnType<typeof mountPicker>) => (wrapper.vm.$ as unknown as { setupState: Exposed }).setupState

describe('VisibilityPicker（VIS-P0-01）', () => {
  it('offers everyone or specific departments and people; departments default to including sub-departments', async () => {
    const wrapper = mountPicker({ all: true, departments: [], userIds: [] })
    await flushPromises()
    expect(wrapper.text()).toContain('全体员工')
    expect(wrapper.text()).toContain('指定部门和人员')
    expect(wrapper.text()).not.toContain('角色')
    expect(wrapper.find('[data-testid="visibility-add-user"]').exists()).toBe(false)

    await wrapper.get('[data-testid="visibility-some"] input').setValue(true)
    expect(wrapper.props('modelValue').all).toBe(false)
    expect(wrapper.find('[data-testid="visibility-add-department"]').exists()).toBe(true)

    state(wrapper).addDepartment('dept-sales')
    await flushPromises()
    state(wrapper).addDepartment('dept-sales')
    await flushPromises()
    state(wrapper).addUser('U1')
    await flushPromises()
    expect(wrapper.props('modelValue')).toEqual({ all: false, departments: [{ id: 'dept-sales', includeDescendants: true }], userIds: ['U1'] })
    const chosen = wrapper.findAll('[data-testid^="visibility-chosen-"]').map(item => item.text())
    expect(chosen[0]).toContain('销售部')
    expect(chosen[1]).toContain('林岚')

    state(wrapper).setDescendants('dept-sales', false)
    await flushPromises()
    expect(wrapper.props('modelValue').departments).toEqual([{ id: 'dept-sales', includeDescendants: false }])

    await wrapper.get('[aria-label="移除林岚"]').trigger('click')
    expect(wrapper.props('modelValue').userIds).toEqual([])
  })

  it('people only when departments are managed elsewhere (knowledge base)', async () => {
    const wrapper = mountPicker({ all: false, departments: [], userIds: ['U2'] }, { departments: false })
    await flushPromises()
    expect(wrapper.text()).toContain('指定人员')
    expect(wrapper.find('[data-testid="visibility-add-department"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="visibility-chosen-user"]').text()).toContain('周宁')
  })

  it('names departments and people that are no longer active from the saved value', async () => {
    const wrapper = mountPicker({ all: false, departments: [{ id: 'dept-gone', includeDescendants: true }], userIds: [] }, {
      saved: { all: false, departments: [{ id: 'dept-gone', name: '旧质量部', includeDescendants: true, active: false }], users: [] },
    })
    await flushPromises()
    expect(wrapper.get('[data-testid="visibility-chosen-department"]').text()).toContain('旧质量部')
  })

  it('shows how many people the choice covers and warns when it leaves out the administrator', async () => {
    vi.useFakeTimers()
    try {
      const preview = vi.spyOn(adminApi, 'previewVisibilityAudience').mockResolvedValue({ userCount: 37, includesActor: false })
      const wrapper = mountPicker({ all: false, departments: [], userIds: [] }, { audience: true })
      await flushPromises()
      expect(wrapper.get('[data-testid="visibility-audience"]').text()).toBe('还没有选择，任何员工都看不到它')
      expect(preview).not.toHaveBeenCalled()

      state(wrapper).addDepartment('dept-sales')
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(preview).toHaveBeenCalledWith({ all: false, departments: [{ id: 'dept-sales', includeDescendants: true }], userIds: [] })
      expect(wrapper.get('[data-testid="visibility-audience"]').text()).toBe('37 人可以使用，不包含你：发布后你在员工端看不到它')

      preview.mockResolvedValue({ userCount: 120, includesActor: true })
      await wrapper.get('[data-testid="visibility-all"] input').setValue(true)
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(wrapper.get('[data-testid="visibility-audience"]').text()).toBe('120 人可以使用，包含你')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not ask for the audience unless asked to (Skill and knowledge base pickers)', async () => {
    const preview = vi.spyOn(adminApi, 'previewVisibilityAudience')
    const wrapper = mountPicker({ all: true, departments: [], userIds: [] })
    await flushPromises()
    expect(wrapper.find('[data-testid="visibility-audience"]').exists()).toBe(false)
    expect(preview).not.toHaveBeenCalled()
  })
})

describe('visibility utils', () => {
  it('builds the department tree, describes and detects narrowing', () => {
    expect(departmentTree(options.departments)[0]?.children[0]?.children[0]?.label).toBe('华东组')
    expect(describeVisibility({ all: false, departments: [{ id: 'd', name: '销售部', includeDescendants: true, active: true }], users: [{ id: 'U1', name: '林岚', active: true }] }))
      .toBe('销售部（含下级）、林岚')
    expect(describeVisibility({ all: false, departments: [], users: [] })).toBe('无人')
    const sales = { all: false, departments: [{ id: 'd', includeDescendants: true }], userIds: [] }
    expect(visibilityNarrowed({ all: true, departments: [], userIds: [] }, sales)).toBe(true)
    expect(visibilityNarrowed(sales, { ...sales, departments: [{ id: 'd', includeDescendants: false }] })).toBe(true)
    expect(visibilityNarrowed(sales, { all: true, departments: [], userIds: [] })).toBe(false)
  })
})
