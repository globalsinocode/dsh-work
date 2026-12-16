import ElementPlus, { ElMessage } from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { adminApi, AdminApiError } from '@/api/client'
import IdentityAccessView from './IdentityAccessView.vue'

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ canManageIdentity: true, platformAdmin: true, permissions: ['admin:*'], canWrite: () => true, identityProvider: 'local-password', user: { id: 'test-admin' } }),
}))

const wrappers: VueWrapper[] = []
const duplicateMessage = '登录账号已存在，请使用其他手机号或邮箱'

async function openAccount() {
  const wrapper = mount(IdentityAccessView, {
    global: {
      plugins: [ElementPlus],
      stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true, ElTreeSelect: { template: '<div />' } },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  await wrapper.findAll('button').find(item => item.text() === '新建账号')!.trigger('click')
  await flushPromises()
  return wrapper.get('[role="dialog"]')
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ localEnabled: true }) }))
  vi.spyOn(adminApi, 'getIdentityUsers').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, summary: { synchronized: 0, active: 0, authorized: 0 } })
  vi.spyOn(adminApi, 'getIdentityRoles').mockResolvedValue([])
  vi.spyOn(adminApi, 'getLocalPermissions').mockResolvedValue([])
  vi.spyOn(adminApi, 'createLocalAccount').mockResolvedValue({ userId: 'created-user', username: 'created@example.invalid' })
  vi.spyOn(adminApi, 'getOrganization').mockResolvedValue({ departments: [], members: [], employees: [], managers: [] })
})

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  ElMessage.closeAll()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('new account validation', () => {
  it('ignores a duplicate response for an account that has already been replaced', async () => {
    let finishOldCheck!: (value: { username: string; available: boolean }) => void
    const check = vi.spyOn(adminApi, 'checkLocalLoginAccount')
      .mockImplementationOnce(() => new Promise(resolve => { finishOldCheck = resolve }))
      .mockResolvedValueOnce({ username: 'new@example.invalid', available: true })
    const dialog = await openAccount()
    const input = dialog.get('#account-username')
    await input.setValue('old@example.invalid')
    await input.trigger('blur')
    await input.setValue('new@example.invalid')
    await input.trigger('blur')
    await flushPromises()
    finishOldCheck({ username: 'old@example.invalid', available: false })
    await flushPromises()
    expect(check).toHaveBeenCalledTimes(2)
    expect(dialog.text()).not.toContain(duplicateMessage)
    expect(dialog.find('[role="status"]').exists()).toBe(false)
    expect(adminApi.createLocalAccount).not.toHaveBeenCalled()
  })

  it('waits for the in-flight blur check before submitting and keeps duplicate errors inside the form', async () => {
    let finishCheck!: (value: { username: string; available: boolean }) => void
    const check = vi.spyOn(adminApi, 'checkLocalLoginAccount').mockImplementation(() => new Promise(resolve => { finishCheck = resolve }))
    const dialog = await openAccount()
    await dialog.get('#account-username').setValue('existing@example.invalid')
    await dialog.get('#account-name').setValue('测试员工')
    await dialog.get('#account-password').setValue('Initial1')
    await dialog.get('#account-username').trigger('blur')
    const save = dialog.findAll('button').find(item => item.text() === '开通账号')!
    await save.trigger('click')
    expect(check).toHaveBeenCalledTimes(1)
    expect(adminApi.createLocalAccount).not.toHaveBeenCalled()
    finishCheck({ username: 'existing@example.invalid', available: false })
    await flushPromises()
    expect(adminApi.createLocalAccount).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(dialog.get('.el-form-item__error').text()).toBe(duplicateMessage))
    expect(save.attributes()).not.toHaveProperty('disabled')
    expect((dialog.get('#account-password').element as HTMLInputElement).value).toBe('Initial1')
  })

  it('shows a conflict discovered during creation and allows correction without losing other fields', async () => {
    vi.spyOn(adminApi, 'checkLocalLoginAccount').mockResolvedValue({ username: 'race@example.invalid', available: true })
    vi.mocked(adminApi.createLocalAccount).mockRejectedValueOnce(new AdminApiError({ code: 'local_account_exists', message: duplicateMessage }, 409, '创建失败'))
    const dialog = await openAccount()
    await dialog.get('#account-username').setValue('race@example.invalid')
    await dialog.get('#account-name').setValue('测试员工')
    await dialog.get('#account-password').setValue('Initial1')
    const save = dialog.findAll('button').find(item => item.text() === '开通账号')!
    await save.trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(dialog.get('.el-form-item__error').text()).toBe(duplicateMessage))
    expect((dialog.get('#account-name').element as HTMLInputElement).value).toBe('测试员工')
    expect((dialog.get('#account-password').element as HTMLInputElement).value).toBe('Initial1')
    await dialog.get('#account-username').setValue('corrected@example.invalid')
    await save.trigger('click')
    await flushPromises()
    expect(adminApi.createLocalAccount).toHaveBeenLastCalledWith(expect.objectContaining({ username: 'corrected@example.invalid', name: '测试员工', password: 'Initial1' }))
    expect(adminApi.createLocalAccount).toHaveBeenCalledTimes(2)
  })

  it('offers the organization tree for the department and never sends free-text department', async () => {
    vi.spyOn(adminApi, 'checkLocalLoginAccount').mockResolvedValue({ username: 'tree@example.invalid', available: true })
    vi.spyOn(adminApi, 'getOrganization').mockResolvedValue({
      departments: [{ id: 'root', parentId: null, name: '示例企业', sortOrder: 0 }, { id: 'hr', parentId: 'root', name: '人力资源部', sortOrder: 0 }],
      members: [],
      employees: [],
      managers: [],
    })
    const dialog = await openAccount()
    await flushPromises()
    expect(dialog.find('#account-department').exists()).toBe(true)
    await dialog.get('#account-username').setValue('tree@example.invalid')
    await dialog.get('#account-name').setValue('树形员工')
    await dialog.get('#account-password').setValue('Initial1')
    await dialog.findAll('button').find(item => item.text() === '开通账号')!.trigger('click')
    await flushPromises()
    const payload = vi.mocked(adminApi.createLocalAccount).mock.calls.at(-1)![0]
    expect(payload).not.toHaveProperty('department')
    expect(payload).not.toHaveProperty('departmentId')
  })

  it('explains a failed department load instead of silently hiding the field', async () => {
    vi.spyOn(adminApi, 'getOrganization').mockRejectedValue(new Error('网络错误'))
    const dialog = await openAccount()
    await flushPromises()
    expect(dialog.find('#account-department').exists()).toBe(false)
    expect(dialog.text()).toContain('部门列表加载失败')
  })
})

describe('数据范围已停用（AMP-RO-01）', () => {
  it('员工列表、角色列表与角色配置中都不再出现数据范围', async () => {
    vi.spyOn(adminApi, 'getIdentityRoles').mockResolvedValue([
      { id: 'role-sales', code: 'sales', name: '销售部', description: '', status: 'active', permissions: [], userCount: 1, system: false, updatedAt: '2026-12-04 10:00' },
    ] as never)
    const wrapper = mount(IdentityAccessView, {
      global: {
        plugins: [ElementPlus],
        stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true, ElTreeSelect: { template: '<div />' } },
      },
    })
    wrappers.push(wrapper)
    await flushPromises()
    await wrapper.get('#tab-roles').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('销售部')
    expect(wrapper.text()).not.toContain('数据范围')
    expect(wrapper.text()).not.toContain('region:east')
    await wrapper.findAll('button').find(item => item.text() === '配置')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('功能权限')
    expect(wrapper.text()).not.toContain('数据范围')
  })

  it('角色列表区分内置与按需新增，员工列表只显示管理权限（RO-S4）', async () => {
    vi.spyOn(adminApi, 'getIdentityRoles').mockResolvedValue([
      { id: 'role-platform-admin', code: 'platform_admin', name: '平台管理员', description: '', status: 'active', permissions: ['admin:*'], userCount: 1, system: true, updatedAt: '2026-12-06 10:00' },
      { id: 'role-employee', code: 'employee', name: '员工', description: '', status: 'active', permissions: ['workbench:use'], userCount: 3, system: true, updatedAt: '2026-12-06 10:00' },
      { id: 'role-kb', code: 'kb', name: '知识库模块管理员', description: '', status: 'active', permissions: ['admin:knowledge:write'], userCount: 1, system: false, updatedAt: '2026-12-06 10:00' },
    ] as never)
    vi.spyOn(adminApi, 'getIdentityUsers').mockResolvedValue({
      items: [
        { id: 'u1', loginAccount: 'a@example.invalid', name: '陈思远', email: null, department: '采购部', status: 'active', authorizationVersion: 1, roles: [{ id: 'role-employee', code: 'employee', name: '员工', status: 'active' }], activeSessionCount: 0, lastSeenAt: null },
        { id: 'u2', loginAccount: 'b@example.invalid', name: '吴佳怡', email: null, department: '质量部', status: 'active', authorizationVersion: 1, roles: [{ id: 'role-employee', code: 'employee', name: '员工', status: 'active' }, { id: 'role-kb', code: 'kb', name: '知识库模块管理员', status: 'active' }], activeSessionCount: 0, lastSeenAt: null },
      ],
      total: 2, page: 1, pageSize: 20, summary: { synchronized: 2, active: 2, authorized: 1 },
    } as never)
    const wrapper = mount(IdentityAccessView, {
      global: {
        plugins: [ElementPlus],
        stubs: { teleport: true, ElSelect: { template: '<div><slot /></div>' }, ElOption: true, ElTreeSelect: { template: '<div />' } },
      },
    })
    wrappers.push(wrapper)
    await flushPromises()
    const rows = wrapper.findAll('.el-table__body tr').map(row => row.text())
    expect(rows.find(row => row.includes('陈思远'))).not.toContain('员工 ')
    expect(rows.find(row => row.includes('吴佳怡'))).toContain('知识库模块管理员')

    await wrapper.get('#tab-roles').trigger('click')
    await flushPromises()
    const roleRows = wrapper.findAll('#pane-roles .el-table__body tr').map(row => row.text())
    expect(roleRows.find(row => row.includes('平台管理员'))).toContain('内置')
    expect(roleRows.find(row => row.startsWith('员工'))).toContain('全部在职员工')
    expect(roleRows.find(row => row.includes('知识库模块管理员'))).toContain('按需新增')
    expect(wrapper.findAll('#pane-roles button').filter(item => item.text() === '配置')).toHaveLength(1)
    expect(wrapper.findAll('button').some(item => item.text() === '新建模块管理员角色')).toBe(true)
  })
})
