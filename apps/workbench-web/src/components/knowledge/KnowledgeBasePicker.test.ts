import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import KnowledgeBaseChips from './KnowledgeBaseChips.vue'
import KnowledgeBasePicker from './KnowledgeBasePicker.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listKnowledgeBases: vi.fn(),
    listKnowledgeBaseChildren: vi.fn(),
  },
}))

function base(overrides: Partial<KnowledgeBase>): KnowledgeBase {
  return {
    id: 'parent',
    name: '父库',
    description: '',
    scope: 'department',
    ownerDepartmentId: 'd1',
    ownerDepartmentName: '计划部',
    ownerUserId: null,
    ownerName: null,
    canManageDocuments: true,
    canManageBase: true,
    documentCount: 5,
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

const parent = base({ id: 'parent', name: '父库', visibleChildCount: 1 })
const child = base({ id: 'child', name: '子库', parentId: 'parent', parentName: '父库', depth: 1, trueDepth: 1 })

async function mountPicker(selected: Array<{ id: string; name: string; available: boolean }> = []) {
  const wrapper = mount(KnowledgeBasePicker, {
    props: { selected },
    global: {
      plugins: [ElementPlus],
      stubs: { ElDialog: { props: ['modelValue', 'title'], template: '<div v-if="modelValue"><slot /><slot name="footer" /></div>' } },
    },
  })
  await wrapper.get('button[aria-label="添加知识库"]').trigger('click')
  await flushPromises()
  return wrapper
}

function checkbox(wrapper: ReturnType<typeof mount>, name: string) {
  const label = wrapper.findAll('label.el-checkbox').find(item => item.attributes('aria-label') === name || item.text().includes(name))
  if (!label) throw new Error(`没有找到勾选框：${name}`)
  return label.get('input[type="checkbox"]')
}

beforeEach(() => {
  vi.mocked(workbenchApi.listKnowledgeBases).mockResolvedValue([parent])
  vi.mocked(workbenchApi.listKnowledgeBaseChildren).mockResolvedValue([child])
})
afterEach(() => vi.clearAllMocks())

describe('KnowledgeBasePicker D1 树形浏览与直选库', () => {
  it('说明当前仅检索所选知识库、选择子库需单独添加，不承诺包含子库', async () => {
    const wrapper = await mountPicker()
    expect(wrapper.text()).toContain('当前仅检索所选知识库；选择子库需单独添加')
    expect(wrapper.text()).not.toContain('将同时检索其可见子库')
    expect(wrapper.text()).not.toContain('含 1 个子库')
    expect(wrapper.text()).not.toContain('20')
    wrapper.unmount()
  })

  it('父库可作为独立知识库直选，不自动展开子库', async () => {
    const wrapper = await mountPicker()
    expect(workbenchApi.listKnowledgeBaseChildren).not.toHaveBeenCalled()
    await checkbox(wrapper, '父库').setValue(true)
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[{ id: 'parent', name: '父库', available: true }]])
    wrapper.unmount()
  })

  it('可展开树浏览子库；父库与子库直选时都保留，不做“已随父库包含”归一化', async () => {
    const wrapper = await mountPicker()
    await wrapper.get('button[aria-label="展开 父库 的子库"]').trigger('click')
    await flushPromises()
    expect(workbenchApi.listKnowledgeBaseChildren).toHaveBeenCalledWith('parent')
    expect(wrapper.text()).toContain('子库')
    await checkbox(wrapper, '父库').setValue(true)
    await checkbox(wrapper, '子库').setValue(true)
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[
      { id: 'parent', name: '父库', available: true },
      { id: 'child', name: '子库', available: true },
    ]])
    wrapper.unmount()
  })

  it('隐藏祖先下的子库作为顶层展示并标“上级库不可见”，不泄露父库名称', async () => {
    vi.mocked(workbenchApi.listKnowledgeBases).mockResolvedValue([
      base({ id: 'orphan', name: '采购规范', hasHiddenParent: true, parentId: null, parentName: null }),
    ])
    const wrapper = await mountPicker()
    expect(wrapper.text()).toContain('采购规范')
    expect(wrapper.text()).toContain('上级库不可见')
    expect(wrapper.text()).not.toContain('采购父库')
    wrapper.unmount()
  })

  it('已选但不可见的知识库仍以不可用状态保留', async () => {
    const wrapper = await mountPicker([{ id: 'gone', name: '旧库', available: false }])
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[{ id: 'gone', name: '旧库', available: false }]])
    wrapper.unmount()
  })
})

describe('KnowledgeBaseChips D1 直选语义', () => {
  it('只显示直选库，不可用仍标“已无权查看”，不出现含子库数量', () => {
    const wrapper = mount(KnowledgeBaseChips, {
      props: {
        items: [
          { id: 'a', name: '父库', available: true },
          { id: 'b', name: '旧库', available: false },
        ],
      },
    })
    expect(wrapper.text()).toContain('父库')
    expect(wrapper.text()).toContain('旧库（已无权查看）')
    expect(wrapper.text()).not.toContain('含')
    expect(wrapper.text()).not.toContain('子库')
    wrapper.unmount()
  })
})
