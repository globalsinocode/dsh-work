import { reactive } from 'vue'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import KnowledgeDocumentPreview from '@/components/KnowledgeDocumentPreview.vue'
import KnowledgeBaseDetailView from './KnowledgeBaseDetailView.vue'

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
const route = vi.hoisted(() => ({ params: { id: 'kb-1' }, query: {} as Record<string, unknown> }))
const routeState = reactive(route)
vi.mock('vue-router', () => ({ useRouter: () => router, useRoute: () => routeState }))
vi.mock('@/api/client', () => ({
  workbenchApi: {
    getKnowledgeBase: vi.fn(),
    listKnowledgeDocuments: vi.fn(),
    listKnowledgeBaseChildren: vi.fn(),
    deleteKnowledgeBase: vi.fn(),
    moveKnowledgeBase: vi.fn(),
    listKnowledgeBases: vi.fn(),
    updateKnowledgeBase: vi.fn(),
    uploadKnowledgeDocument: vi.fn(),
    previewKnowledgeDocument: vi.fn(),
  },
}))
const confirm = vi.hoisted(() => vi.fn())
const prompt = vi.hoisted(() => vi.fn())
vi.mock('element-plus', async importOriginal => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, prompt, confirm } }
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
    subtreeDocumentCount: 4,
    subtreeProcessingCount: 0,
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
  routeState.params = { id: detail.id }
  vi.mocked(workbenchApi.listKnowledgeBases).mockResolvedValue([detail])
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

beforeEach(() => {
  prompt.mockResolvedValue({ value: '当前库' })
  confirm.mockResolvedValue('confirm')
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

  it('左树按需展开子库，右侧保持当前库直属文档与独立汇总', async () => {
    const child = base({ id: 'child-1', name: '采购子库', documentCount: 9 })
    const wrapper = await mountView(base({ parentId: null, ancestors: [], visibleChildCount: 1, subtreeDocumentCount: 13 }), [child])
    expect(wrapper.text()).toContain('本库直属 4 篇 / 含子库共 13 篇')
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false)
    await wrapper.get('button[aria-label="展开 当前库"]').trigger('click')
    await flushPromises()
    expect(workbenchApi.listKnowledgeBaseChildren).toHaveBeenCalledWith('kb-1', { stats: false })
    await wrapper.get('button[aria-label="选择知识库 采购子库"]').trigger('click')
    expect(router.push).toHaveBeenCalledWith('/knowledge/child-1')
    wrapper.unmount()
  })

  it('用服务端 canCreateChild 决定“新建子库”入口，不用可见 depth 推断', async () => {
    const allowed = await mountView(base({ depth: 0, trueDepth: 1, canCreateChild: true }), [])
    await flushPromises()
    const createButton = allowed.findAll('button').find(button => button.text() === '新建子库')!
    expect(createButton).toBeTruthy()
    await createButton.trigger('click')
    expect(allowed.find('[data-testid="create-child-dialog"]').exists()).toBe(true)
    allowed.unmount()

    const denied = await mountView(base({ depth: 1, trueDepth: 2, canCreateChild: false }), [])
    await flushPromises()
    expect(denied.findAll('button').some(button => button.text() === '新建子库')).toBe(false)
    denied.unmount()
  })

  it('侧栏显示上级知识库链接、子库数与“调整上级”，并说明子库独立授权', async () => {
    const wrapper = await mountView(base({ visibleChildCount: 2 }))
    const aside = wrapper.get('details[aria-label="知识库信息"]')
    expect(aside.text()).toContain('上级知识库')
    expect(aside.text()).toContain('子库')
    expect(aside.text()).toContain('子库独立授权，不继承父库可见部门')
    await aside.findAll('button').find(button => button.text() === '调整上级')!.trigger('click')
    expect(wrapper.find('[data-testid="move-dialog"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('有子库时删除按钮禁用并提示先处理子库', async () => {
    const wrapper = await mountView(base({ visibleChildCount: 2 }))
    const aside = wrapper.get('details[aria-label="知识库信息"]')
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
      const deleteButton = wrapper.get('details[aria-label="知识库信息"]').findAll('button').find(button => button.text() === '删除知识库')!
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


it('快速切换知识库时清空筛选，旧文档响应不会覆盖新位置', async () => {
  const wrapper = await mountView(base())
  let finishOld!: (value: { items: never[]; total: number; page: number; pageSize: number }) => void
  vi.mocked(workbenchApi.getKnowledgeBase).mockImplementation(async id => base({ id, name: id, parentId: null, ancestors: [] }))
  vi.mocked(workbenchApi.listKnowledgeDocuments).mockImplementation(id => id === 'old'
    ? new Promise(resolve => { finishOld = resolve })
    : Promise.resolve({ items: [], total: 0, page: 1, pageSize: 20 }))
  await wrapper.get('input[aria-label="按标题或文件名搜索"]').setValue('旧库关键词')
  routeState.params = { id: 'old' }
  await flushPromises()
  routeState.params = { id: 'new' }
  await flushPromises()
  finishOld({ items: [], total: 999, page: 1, pageSize: 20 })
  await flushPromises()
  expect(wrapper.get('h1').text()).toContain('new · 本库文档')
  expect(wrapper.find('.knowledge-pagination').exists()).toBe(false)
  expect((wrapper.get('input[aria-label="按标题或文件名搜索"]').element as HTMLInputElement).value).toBe('')
  wrapper.unmount()
})

it('上传在确认前固定目标，确认期间切换知识库不会改变存放位置', async () => {
  const wrapper = await mountView(base())
  let approve!: () => void
  confirm.mockImplementationOnce(() => new Promise<void>(resolve => { approve = resolve }))
  vi.mocked(workbenchApi.uploadKnowledgeDocument).mockResolvedValue({ id: 'uploaded' } as never)
  const input = wrapper.get('input[type="file"]')
  const file = new File(['sample'], 'sample.txt', { type: 'text/plain' })
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change')
  vi.mocked(workbenchApi.getKnowledgeBase).mockResolvedValue(base({ id: 'new', name: '新库' }))
  routeState.params = { id: 'new' }
  await flushPromises()
  approve()
  await flushPromises()
  expect(workbenchApi.uploadKnowledgeDocument).toHaveBeenCalledWith('kb-1', file)
  wrapper.unmount()
})

it('只对疑似扫描件显示抽样警告，保留解析状态和文档操作', async () => {
  vi.mocked(workbenchApi.listKnowledgeDocuments).mockResolvedValue({ items: ['images_only', 'text', 'unknown'].map((state, index) => ({ id: String(index), title: `文档${index}`, fileName: `${index}.pdf`, fileSize: 1, status: 'completed' as const, retrievalState: state as 'images_only' | 'text' | 'unknown', errorMessage: null, uploadedBy: null, updatedAt: null })), total: 3, page: 1, pageSize: 20 })
  const wrapper = mount(KnowledgeBaseDetailView, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  expect(wrapper.text().match(/疑似无可检索文本/g)).toHaveLength(1)
  expect(wrapper.text()).toContain('已完成')
  expect(wrapper.findAll('button').filter(button => button.text() === '预览')).toHaveLength(3)
  wrapper.unmount()
})

it('点“预览”打开文档内容并显示所在位置，可以关闭', async () => {
  const wrapper = await mountView(base())
  vi.mocked(workbenchApi.listKnowledgeDocuments).mockResolvedValue({ items: [{ id: 'doc-1', title: '员工休假管理办法', fileName: '休假.docx', fileSize: 1, status: 'completed', errorMessage: null, uploadedBy: null, updatedAt: null }], total: 1, page: 1, pageSize: 20 })
  vi.mocked(workbenchApi.previewKnowledgeDocument).mockResolvedValue({ text: '未休完的年假可以顺延', truncated: false })
  routeState.params = { id: 'kb-2' }
  vi.mocked(workbenchApi.getKnowledgeBase).mockResolvedValue(base({ id: 'kb-2' }))
  await flushPromises()

  await wrapper.findAll('button').find(button => button.text() === '预览')!.trigger('click')
  await flushPromises()
  expect(workbenchApi.previewKnowledgeDocument).toHaveBeenCalledWith('kb-2', 'doc-1')
  const preview = wrapper.getComponent(KnowledgeDocumentPreview)
  expect(preview.text()).toContain('员工休假管理办法')
  expect(preview.text()).toContain('未休完的年假可以顺延')
  expect(preview.text()).toMatch(/所在位置：.*父库.*当前库/)
  preview.vm.$emit('close')
  await flushPromises()
  expect(preview.props('preview')).toBeNull()
  wrapper.unmount()
})
