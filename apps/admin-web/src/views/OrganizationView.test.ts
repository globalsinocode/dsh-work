import ElementPlus, { ElMessage } from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import type { OrganizationSnapshot } from '@/types/domain'
import OrganizationView from './OrganizationView.vue'

const auth = vi.hoisted(() => ({ canManage: true, canWrite(module: string) { return module === 'org' && this.canManage } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))

const wrappers: VueWrapper[] = []

function organization(): OrganizationSnapshot {
  return {
    departments: [
      { id: 'root', parentId: null, name: '示例企业', sortOrder: 0 },
      { id: 'scm', parentId: 'root', name: '供应链中心', sortOrder: 0 },
      { id: 'buy', parentId: 'scm', name: '采购部', sortOrder: 0 },
      { id: 'fin', parentId: 'root', name: '财务部', sortOrder: 1 },
    ],
    members: [
      { departmentId: 'scm', userId: 'u1', primary: true },
      { departmentId: 'buy', userId: 'u2', primary: true },
      { departmentId: 'scm', userId: 'u3', primary: false },
      { departmentId: 'fin', userId: 'u3', primary: true },
    ],
    employees: [
      { id: 'u1', name: '张伟', email: 'zhangwei@example.invalid', loginAccount: 'zhangwei@example.invalid', status: 'active' },
      { id: 'u2', name: '李娜', email: null, loginAccount: 'lina@example.invalid', status: 'active' },
      { id: 'u3', name: '陈静', email: null, loginAccount: 'chenjing@example.invalid', status: 'active' },
      { id: 'u4', name: '朱琳', email: null, loginAccount: 'zhulin@example.invalid', status: 'active' },
      { id: 'u5', name: '郭雪', email: null, loginAccount: 'guoxue@example.invalid', status: 'active' },
      { id: 'u6', name: '停用员工', email: null, loginAccount: 'disabled@example.invalid', status: 'disabled' },
    ],
    managers: [{ departmentId: 'scm', userId: 'u1' }],
  }
}

async function render() {
  const wrapper = mount(OrganizationView, { global: { plugins: [ElementPlus], stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true } }, attachTo: document.body })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

async function selectDepartment(wrapper: VueWrapper, name: string) {
  const node = wrapper.findAll('.tree-node__name').find(item => item.text() === name)
  expect(node, `部门 ${name}`).toBeTruthy()
  await node!.trigger('click')
  await flushPromises()
}

function button(wrapper: VueWrapper, text: string) {
  const found = wrapper.findAll('button').find(item => item.text() === text)
  expect(found, `按钮 ${text}`).toBeTruthy()
  return found!
}

beforeEach(() => {
  auth.canManage = true
  vi.spyOn(adminApi, 'getOrganization').mockResolvedValue(organization())
})

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  ElMessage.closeAll()
  vi.restoreAllMocks()
})

describe('OrganizationView', () => {
  it('opens straight into the tree with member counts and a compact overview', async () => {
    const wrapper = await render()
    expect(wrapper.text()).not.toContain('部门授权')
    const counts = Object.fromEntries(wrapper.findAll('.tree-node').map(node => [node.get('.tree-node__name').text(), node.get('.tree-node__count').text()]))
    expect(counts).toEqual({ 示例企业: '3', 供应链中心: '3', 采购部: '1', 财务部: '1' })
    const metrics = wrapper.findAll('.overview-stat__value').map(item => item.text())
    expect(metrics).toEqual(['4', '3', '3'])
    expect(wrapper.find('.metric-card').exists()).toBe(false)

    // 根部门没有直属成员时，空状态直接给出查看整棵子树成员的入口。
    expect(wrapper.text()).toContain('本部门还没有直属成员')
    await button(wrapper, '查看含下级部门的 3 名成员').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('张伟')
    expect(wrapper.text()).toContain('李娜')

    await selectDepartment(wrapper, '供应链中心')
    expect(wrapper.get('.department-header').text()).toContain('示例企业 / 供应链中心')
    expect(wrapper.get('.department-header').text()).toContain('直属成员 2 人 · 含下级 3 人 · 下级部门 1 个')
    expect(wrapper.text()).toContain('张伟')
    expect(wrapper.text()).not.toContain('李娜')
    await wrapper.get('.filter-bar input[type="checkbox"]').setValue(true)
    expect(wrapper.text()).toContain('李娜')
    expect(wrapper.text()).toContain('在下级部门')
  })

  it('offers sub-department matches when a search finds no direct members', async () => {
    const wrapper = await render()
    await wrapper.get('input[aria-label="搜索成员"]').setValue('张伟')
    await flushPromises()
    expect(wrapper.text()).toContain('没有匹配的成员')
    await button(wrapper, '在下级部门中找到 1 名匹配成员').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('张伟')
    expect(wrapper.text()).not.toContain('李娜')
  })

  it('asks for a new primary department when removing a member from their primary department', async () => {
    const updated = organization()
    const remove = vi.spyOn(adminApi, 'removeDepartmentMember').mockResolvedValue(updated)
    const wrapper = await render()
    await selectDepartment(wrapper, '财务部')
    await button(wrapper, '移出').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('[role="dialog"]').find(item => item.text().includes('移出部门'))!
    expect(dialog.text()).toContain('新的主部门')
    await dialog.findAll('button').find(item => item.text() === '移出')!.trigger('click')
    await flushPromises()
    expect(remove).toHaveBeenCalledWith('fin', 'u3', 'scm')
  })

  it('adds only unassigned active employees in one batch', async () => {
    const add = vi.spyOn(adminApi, 'addDepartmentMembers').mockResolvedValue(organization())
    const wrapper = await render()
    await selectDepartment(wrapper, '财务部')
    await button(wrapper, '添加成员').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('[role="dialog"]').find(item => item.text().includes('添加成员到'))!
    expect(dialog.text()).not.toContain('停用员工')
    await dialog.findAll('input[type="checkbox"]').find(input => input.element.closest('label')?.textContent?.includes('只看未分配'))!.setValue(true)
    await flushPromises()
    expect(dialog.text()).toContain('显示 2 人')
    await dialog.findAll('button').find(item => item.text() === '全选当前列表')!.trigger('click')
    await flushPromises()
    await dialog.findAll('button').find(item => item.text().startsWith('添加（'))!.trigger('click')
    await flushPromises()
    expect(add).toHaveBeenCalledWith('fin', ['u4', 'u5'])
  })

  it('shows and replaces the department managers (RO-S4)', async () => {
    const updated = organization()
    updated.managers = [{ departmentId: 'fin', userId: 'u3' }]
    const save = vi.spyOn(adminApi, 'setDepartmentManagers').mockResolvedValue(updated)
    const wrapper = await render()
    await selectDepartment(wrapper, '供应链中心')
    expect(wrapper.get('[data-testid="department-managers"]').text()).toContain('负责人：张伟')
    expect(wrapper.text()).not.toContain('查看权限')

    await selectDepartment(wrapper, '财务部')
    expect(wrapper.get('[data-testid="department-managers"]').text()).toContain('负责人：未设置')
    await button(wrapper, '设置').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAll('[role="dialog"]').find(item => item.text().includes('的负责人'))!
    await dialog.findAll('button').find(item => item.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledWith('fin', [])
    expect(wrapper.get('[data-testid="department-managers"]').text()).toContain('负责人：陈静')
  })

  it('hides write actions from read-only administrators', async () => {
    auth.canManage = false
    const wrapper = await render()
    expect(wrapper.findAll('button').some(item => ['新建子部门', '添加成员', '删除', '设置', '更换'].includes(item.text()))).toBe(false)
  })
})
