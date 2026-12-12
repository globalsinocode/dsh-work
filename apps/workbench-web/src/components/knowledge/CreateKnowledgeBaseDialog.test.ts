import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import CreateKnowledgeBaseDialog from './CreateKnowledgeBaseDialog.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listKnowledgeDepartments: vi.fn(),
    createKnowledgeBase: vi.fn(),
  },
}))
const notifyActionFailure = vi.hoisted(() => vi.fn())
vi.mock('@/utils/feedback', () => ({ notifyActionFailure }))

function base(overrides: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    id: 'parent-1',
    name: '父库',
    description: '',
    scope: 'department',
    ownerDepartmentId: 'd1',
    ownerDepartmentName: '计划部',
    ownerUserId: null,
    ownerName: null,
    canManageDocuments: true,
    canManageBase: true,
    documentCount: 0,
    subtreeDocumentCount: 0,
    subtreeProcessingCount: 0,
    processingCount: 0,
    updatedAt: null,
    grants: [],
    parentId: null,
    parentName: null,
    hasHiddenParent: false,
    ancestors: [],
    depth: 0,
    trueDepth: 0,
    canCreateChild: true,
    visibleChildCount: 0,
    ...overrides,
  }
}

function mountDialog(parent?: KnowledgeBase | null) {
  return mount(CreateKnowledgeBaseDialog, {
    props: { modelValue: true, ...(parent ? { parent } : {}) },
    global: {
      plugins: [ElementPlus],
      stubs: { ElDialog: { props: ['modelValue', 'title'], template: '<div v-if="modelValue"><h2>{{ title }}</h2><slot /><slot name="footer" /></div>' } },
    },
  })
}

const nameInput = (wrapper: ReturnType<typeof mountDialog>) => wrapper.get('input[placeholder="例如：计划组工作手册"]')
const createButton = (wrapper: ReturnType<typeof mountDialog>) => wrapper.findAll('button').find(button => button.text() === '创建')!

beforeEach(() => {
  vi.mocked(workbenchApi.listKnowledgeDepartments).mockResolvedValue([{ id: 'd1', name: '计划部', primary: true }])
  vi.mocked(workbenchApi.createKnowledgeBase).mockResolvedValue(base({ id: 'created' }))
})
afterEach(() => vi.clearAllMocks())

describe('CreateKnowledgeBaseDialog 新建子库（D1）', () => {
  it('部门父库：标题为新建子库、隐藏归属选择并说明继承，提交 parentId', async () => {
    const wrapper = mountDialog(base())
    await flushPromises()
    expect(wrapper.text()).toContain('新建子库')
    expect(wrapper.text()).toContain('计划部（继承父库，不可修改）')
    expect(wrapper.text()).toContain('子库独立授权，不继承父库可见部门')
    expect(wrapper.find('input[aria-label="归属部门"]').exists()).toBe(false)
    expect(workbenchApi.listKnowledgeDepartments).not.toHaveBeenCalled()

    await nameInput(wrapper).setValue('采购子库')
    await createButton(wrapper).trigger('click')
    await flushPromises()
    expect(workbenchApi.createKnowledgeBase).toHaveBeenCalledWith({ name: '采购子库', description: '', parentId: 'parent-1' })
    expect(wrapper.emitted('created')?.[0]).toEqual([base({ id: 'created' })])
    wrapper.unmount()
  })

  it('个人库父库：说明仅本人可见，不提交部门归属', async () => {
    const personal = base({ id: 'personal-1', name: '我的资料', scope: 'personal', ownerDepartmentId: null, ownerDepartmentName: null })
    const wrapper = mountDialog(personal)
    await flushPromises()
    expect(wrapper.text()).toContain('新建子库')
    expect(wrapper.text()).toContain('个人库（仅你本人可见）')
    expect(wrapper.text()).toContain('不继承父库可见范围')
    await nameInput(wrapper).setValue('个人子库')
    await createButton(wrapper).trigger('click')
    await flushPromises()
    expect(workbenchApi.createKnowledgeBase).toHaveBeenCalledWith({ name: '个人子库', description: '', parentId: 'personal-1' })
    wrapper.unmount()
  })

  it('无父库时仍是新建知识库，读取部门并按所选归属提交', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.text()).toContain('新建知识库')
    expect(workbenchApi.listKnowledgeDepartments).toHaveBeenCalled()
    await nameInput(wrapper).setValue('根库')
    await createButton(wrapper).trigger('click')
    await flushPromises()
    expect(workbenchApi.createKnowledgeBase).toHaveBeenCalledWith({ name: '根库', description: '', ownerDepartmentId: 'd1', includeDescendants: true })
    wrapper.unmount()
  })

  it('名称为空时不能提交', async () => {
    const wrapper = mountDialog(base())
    await flushPromises()
    expect(createButton(wrapper).attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })
})
