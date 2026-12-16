import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import type { KnowledgeAdminBase, KnowledgeAdminBaseList } from '@/types/knowledge'
import KnowledgeAdminView from './KnowledgeAdminView.vue'

const confirm = vi.hoisted(() => vi.fn())
vi.mock('element-plus', async importOriginal => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm } }
})

function adminBase(overrides: Partial<KnowledgeAdminBase>): KnowledgeAdminBase {
  return {
    id: 'kb-1',
    name: '制度库',
    description: '',
    scope: 'department',
    ownerDepartmentId: 'd1',
    ownerDepartmentName: '计划部',
    ownerDepartmentActive: true,
    ownerUserId: null,
    ownerName: null,
    grants: [{ id: 'g1', departmentId: 'd1', departmentName: '计划部', includeDescendants: true, grantedVia: 'employee' }],
    allEmployees: false,
    users: [],
    maintainers: [],
    documentCount: 3,
    updatedAt: null,
    embeddingModelId: null,
    needsRebuild: false,
    status: 'active',
    summaryModelConfigured: null,
    parentId: null,
    parentName: null,
    depth: 0,
    trueDepth: 0,
    childCount: 0,
    ...overrides,
  }
}

const root = adminBase({ id: 'root', name: '制度库', childCount: 1, documentCount: 3 })
const child = adminBase({ id: 'child', name: '采购子库', parentId: 'root', parentName: '制度库', depth: 1, trueDepth: 1, documentCount: 7 })
const personalTree = adminBase({ id: 'personal-tree', name: '我的树子库', scope: 'personal', ownerName: '张三', parentId: 'personal-root', parentName: '我的资料', depth: 1, trueDepth: 1, grants: [] })
const personalNoTree = adminBase({ id: 'personal-free', name: '我的资料', scope: 'personal', ownerName: '张三', grants: [] })
const deletingBase = adminBase({ id: 'deleting', name: '待收敛库', status: 'deleting' })

function listOf(items: KnowledgeAdminBase[]): KnowledgeAdminBaseList {
  return { items, statsAvailable: true }
}

function render(permissions: string[] = ['admin:*']) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions })
  return mount(KnowledgeAdminView, { global: { plugins: [pinia, ElementPlus] } })
}

const rowByText = (wrapper: ReturnType<typeof render>, text: string) =>
  wrapper.findAll('.el-table__row').find(row => row.text().includes(text))!
const rowByName = (wrapper: ReturnType<typeof render>, name: string) =>
  wrapper.findAll('.el-table__row').find(row => row.find('.knowledge-admin__name').text() === name)!

beforeEach(() => {
  vi.spyOn(adminApi, 'getKnowledgeOverview').mockResolvedValue({
    connection: {
      configured: true, baseUrl: 'https://weknora.example.com', credentialHint: '1234', credentialExpiresAt: null,
      credentialSource: 'admin', embeddingModelId: 'model-1', enabled: true, lastSuccessAt: null, lastFailureAt: null,
      lastFailureReason: null, lastRerankOutcome: null, lastRerankAt: null, credentialReadable: true,
    },
    health: { retrievals24h: 0, unavailable24h: 0 },
  })
  vi.spyOn(adminApi, 'listKnowledgeDepartments').mockResolvedValue([{ id: 'd1', label: '计划部', root: false }])
  vi.spyOn(adminApi, 'listKnowledgeBases').mockImplementation(async (options: { scope?: string; status?: string } = {}) => {
    if (options.scope === 'personal') return listOf([personalTree, personalNoTree])
    if (options.status === 'deleting') return listOf([deletingBase])
    return listOf([root, child, personalNoTree])
  })
})
afterEach(() => vi.clearAllMocks())

describe('KnowledgeAdminView 部门库树（D1）', () => {
  it('按树缩进并显示“上级”“子库 N”，有子库时删除禁用并提示原因', async () => {
    const wrapper = render()
    await flushPromises()
    const rootRow = rowByText(wrapper, '制度库')
    const childRow = rowByText(wrapper, '采购子库')
    expect(rootRow.text()).toContain('子库')
    expect(childRow.text()).toContain('制度库')
    // 子库行缩进更深：第一列内容内联 padding-left 为 16px。
    expect(childRow.find('[style*="padding-left"]').attributes('style')).toContain('16px')
    expect(rootRow.find('[style*="padding-left"]').attributes('style')).toContain('0px')
    const deleteButton = rootRow.findAll('button').find(button => button.text() === '删除')!
    expect(deleteButton.attributes('disabled')).toBeDefined()
    expect(rootRow.findAll('button').some(button => button.text() === '新建子库')).toBe(true)
    expect(rootRow.findAll('button').some(button => button.text() === '调整上级')).toBe(true)
    wrapper.unmount()
  })

  it('普通列表不展示个人库（即使接口返回），也不展示 deleting 占位', async () => {
    const wrapper = render()
    await flushPromises()
    expect(wrapper.text()).toContain('采购子库')
    expect(wrapper.text()).not.toContain('我的资料')
    expect(wrapper.text()).not.toContain('待收敛库')
    wrapper.unmount()
  })

  it('平台管理员个人库治理：有父子关系的个人库只读，无树个人库保留转换入口', async () => {
    const wrapper = render(['admin:*'])
    await flushPromises()
    await wrapper.findAll('.el-tabs__item').find(item => item.text() === '个人库（治理）')!.trigger('click')
    await flushPromises()
    expect(adminApi.listKnowledgeBases).toHaveBeenCalledWith({ scope: 'personal' })
    const readonlyRow = rowByName(wrapper, '我的树子库')
    expect(readonlyRow.text()).toContain('有父子关系，只读')
    expect(readonlyRow.findAll('button').some(button => button.text() === '转为部门库')).toBe(false)
    const freeRow = rowByName(wrapper, '我的资料')
    expect(freeRow.findAll('button').some(button => button.text() === '转为部门库')).toBe(true)
    wrapper.unmount()
  })

  it('删除对账视图只读展示 deleting，禁用删除/恢复，仅允许受控对账', async () => {
    confirm.mockResolvedValue('confirm')
    vi.spyOn(adminApi, 'reconcileKnowledgeBase').mockResolvedValue(listOf([root]))
    const wrapper = render(['admin:*'])
    await flushPromises()
    await wrapper.findAll('.el-tabs__item').find(item => item.text() === '删除对账')!.trigger('click')
    await flushPromises()
    expect(adminApi.listKnowledgeBases).toHaveBeenCalledWith({ status: 'deleting' })
    const row = rowByText(wrapper, '待收敛库')
    expect(row.text()).toContain('删除处理中')
    expect(row.findAll('button').find(button => button.text() === '删除')!.attributes('disabled')).toBeDefined()
    expect(row.findAll('button').find(button => button.text() === '恢复')!.attributes('disabled')).toBeDefined()
    await row.findAll('button').find(button => button.text() === '对账收敛')!.trigger('click')
    await flushPromises()
    expect(adminApi.reconcileKnowledgeBase).toHaveBeenCalledWith('deleting')
    wrapper.unmount()
  })
})


it.each(['model_error', 'model_unavailable'] as const)('重排序 %s 提示本次不使用检索结果', async outcome => {
  const overview = await adminApi.getKnowledgeOverview()
  vi.mocked(adminApi.getKnowledgeOverview).mockResolvedValue({
    ...overview, connection: { ...overview.connection, lastRerankOutcome: outcome },
  })
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain('本次不使用检索结果')
  expect(wrapper.text()).not.toContain('已降级为不重排')
  wrapper.unmount()
})
