import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import KnowledgeBaseDetailView from './KnowledgeBaseDetailView.vue'

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
const route = vi.hoisted(() => ({ params: { id: 'kb-1' }, query: {} as Record<string, unknown> }))
vi.mock('vue-router', () => ({ useRouter: () => router, useRoute: () => route }))
vi.mock('@/api/client', () => ({
  workbenchApi: {
    getKnowledgeBase: vi.fn(),
    listKnowledgeDocuments: vi.fn(),
    listKnowledgeBaseChildren: vi.fn(),
    deleteKnowledgeBase: vi.fn(),
    moveKnowledgeBase: vi.fn(),
    listKnowledgeBases: vi.fn(),
    updateKnowledgeBase: vi.fn(),
  },
}))
const prompt = vi.hoisted(() => vi.fn())
vi.mock('element-plus', async importOriginal => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, prompt } }
})
const notifyActionFailure = vi.hoisted(() => vi.fn())
vi.mock('@/utils/feedback', () => ({ notifyActionFailure }))

function base(overrides: Partial<KnowledgeBase> = {}): KnowledgeBase {
  return {
    id: 'kb-1',
    name: '当前库',
    description: '',
    scope: 'department',
    ownerDepartmentId: 'd1',
    ownerDepartmentName: '计划部',
    ownerUserId: null,
    ownerName: null,
    canManageDocuments: true,
    canManageBase: true,
    documentCount: 4,
    processingCount: 0,
    updatedAt: null,
    grants: [{ id: 'g1', departmentId: 'd1', departmentName: '计划部', includeDescendants: false, grantedVia: 'employee' }],
    parentId: 'parent',
    parentName: '父库',
    hasHiddenParent: false,
    ancestors: [{ id: 'parent', name: '父库' }],
    depth: 1,
    trueDepth: 1,
    canCreateChild: true,
    visibleChildCount: 0,
    ...overrides,
  }
}

async function mountView(
  detail: KnowledgeBase,
  children: KnowledgeBase[] = [],
  options: { stubs?: Record<string, unknown> } = {},
) {
  route.params = { id: detail.id }
  vi.mocked(workbenchApi.getKnowledgeBase).mockResolvedValue(detail)
  vi.mocked(workbenchApi.listKnowledgeDocuments).mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 })
  vi.mocked(workbenchApi.listKnowledgeBaseChildren).mockResolvedValue(children)
  const pinia = createPinia()
  setActivePinia(pinia)
  const wrapper = mount(KnowledgeBaseDetailView, {
    global: {
      plugins: [pinia, ElementPlus],
      stubs: {
        RouterLink: { props: ['to'], template: '<a><slot /></a>' },
        ElDialog: { props: ['modelValue', 'title'], template: '<div v-if="modelValue"><h2>{{ title }}</h2><slot /><slot name="footer" /></div>' },
        KnowledgeGrantDialog: true,
        CreateKnowledgeBaseDialog: {
          props: ['modelValue', 'parent'],
          template: '<div v-if="modelValue" data-testid="create-child-dialog">新建子库</div>',
        },
        KnowledgeBaseMoveDialog: { props: ['modelValue', 'base'], template: '<div v-if="modelValue" data-testid="move-dialog">调整上级</div>' },
        ...options.stubs,
      },
    },
  })
  await flushPromises()
  return wrapper
}

function childrenTab(wrapper: Awaited<ReturnType<typeof mountView>>) {
  return wrapper.findAll('button').find(button => button.text().startsWith('子库'))!
}

beforeEach(() => {
  prompt.mockResolvedValue({ value: '当前库' })
})
afterEach(() => vi.clearAllMocks())

describe('KnowledgeBaseDetailView 父子库（D1）', () => {
  it('面包屑显示可见祖先：知识库 / 父库 / 当前库', async () => {
    const wrapper = await mountView(base())
    const crumbs = wrapper.get('nav[aria-label="当前位置"]')
    expect(crumbs.text()).toContain('知识库')
    expect(crumbs.text()).toContain('父库')
    expect(crumbs.text()).toContain('当前库')
    expect(crumbs.text()).not.toContain('上级库不可见')
    wrapper.unmount()
  })

  it('隐藏祖先时只显示当前库并提示“上级库不可见”，不泄露父库名称', async () => {
    const detail = base({ parentId: null, parentName: null, hasHiddenParent: true, ancestors: [], depth: 0, trueDepth: 2 })
    const wrapper = await mountView(detail)
    const crumbs = wrapper.get('nav[aria-label="当前位置"]')
    expect(crumbs.text()).toContain('当前库')
    expect(crumbs.text()).toContain('上级库不可见')
    expect(crumbs.text()).not.toContain('父库')
    wrapper.unmount()
  })

  it('“子库”页签列出可见子库的文档数与可见部门', async () => {
    const child = base({ id: 'child-1', name: '采购子库', documentCount: 9, grants: [{ id: 'g2', departmentId: 'd2', departmentName: '采购部', includeDescendants: true, grantedVia: 'employee' }] })
    const wrapper = await mountView(base({ visibleChildCount: 1 }), [child])
    await childrenTab(wrapper).trigger('click')
    await flushPromises()
    expect(workbenchApi.listKnowledgeBaseChildren).toHaveBeenCalledWith('kb-1')
    expect(wrapper.text()).toContain('采购子库')
    expect(wrapper.text()).toContain('采购部（含下级）')
    expect(wrapper.text()).toContain('9')
    wrapper.unmount()
  })

  it('用服务端 canCreateChild 决定“新建子库”入口，不用可见 depth 推断', async () => {
    const allowed = await mountView(base({ depth: 0, trueDepth: 1, canCreateChild: true }), [])
    await childrenTab(allowed).trigger('click')
    await flushPromises()
    const createButton = allowed.findAll('button').find(button => button.text() === '新建子库')!
    expect(createButton).toBeTruthy()
    await createButton.trigger('click')
    expect(allowed.find('[data-testid="create-child-dialog"]').exists()).toBe(true)
    allowed.unmount()

    const denied = await mountView(base({ depth: 1, trueDepth: 2, canCreateChild: false }), [])
    await childrenTab(denied).trigger('click')
    await flushPromises()
    expect(denied.findAll('button').some(button => button.text() === '新建子库')).toBe(false)
    denied.unmount()
  })

  it('侧栏显示上级知识库链接、子库数与“调整上级”，并说明子库独立授权', async () => {
    const wrapper = await mountView(base({ visibleChildCount: 2 }))
    const aside = wrapper.get('aside[aria-label="知识库信息"]')
    expect(aside.text()).toContain('上级知识库')
    expect(aside.text()).toContain('子库')
    expect(aside.text()).toContain('子库独立授权，不继承父库可见部门')
    await aside.findAll('button').find(button => button.text() === '调整上级')!.trigger('click')
    expect(wrapper.find('[data-testid="move-dialog"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('有子库时删除按钮禁用并提示先处理子库', async () => {
    const wrapper = await mountView(base({ visibleChildCount: 2 }))
    const aside = wrapper.get('aside[aria-label="知识库信息"]')
    const deleteButton = aside.findAll('button').find(button => button.text() === '删除知识库')!
    expect(deleteButton.attributes('disabled')).toBeDefined()
    expect(aside.text()).toContain('删除前请先删除或移出 2 个子库')
    wrapper.unmount()
  })

  it('异步删除受理后显示“删除处理中”，恢复为可用时给出可见提示', async () => {
    const detail = base({ visibleChildCount: 0 })
    const wrapper = await mountView(detail)
    vi.mocked(workbenchApi.deleteKnowledgeBase).mockResolvedValue({ deleted: true, status: 'deleting' })
    vi.useFakeTimers()
    try {
      const deleteButton = wrapper.get('aside[aria-label="知识库信息"]').findAll('button').find(button => button.text() === '删除知识库')!
      await deleteButton.trigger('click')
      await vi.advanceTimersByTimeAsync(0)
      expect(wrapper.text()).toContain('删除处理中')
      // 后台删除失败、库恢复为可用时，详情页不能静默恢复。
      vi.mocked(workbenchApi.getKnowledgeBase).mockResolvedValue(detail)
      await vi.advanceTimersByTimeAsync(4100)
    } finally {
      vi.useRealTimers()
    }
    await flushPromises()
    expect(wrapper.text()).toContain('删除未完成')
    wrapper.unmount()
  })
})
