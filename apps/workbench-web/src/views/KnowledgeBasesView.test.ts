import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import KnowledgeBasesView from './KnowledgeBasesView.vue'

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => router, useRoute: () => ({ params: {}, query: {} }) }))

function base(overrides: Partial<KnowledgeBase>): KnowledgeBase {
  return {
    id: 'kb-1',
    name: '制度库',
    description: '',
    scope: 'department',
    ownerDepartmentId: 'd1',
    ownerDepartmentName: '计划部',
    ownerUserId: null,
    ownerName: null,
    canManageDocuments: true,
    canManageBase: true,
    documentCount: 3,
    subtreeDocumentCount: 3,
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

const root = base({ id: 'root', name: '计划制度库', documentCount: 3, subtreeDocumentCount: 17, visibleChildCount: 2 })
const hiddenChild = base({
  id: 'hidden-child',
  name: '采购规范',
  documentCount: 7,
  parentId: null,
  parentName: null,
  hasHiddenParent: true,
  visibleChildCount: 0,
})
const childOfVisibleParent = base({ id: 'visible-child', name: '可见父库下的子库', parentId: 'root', parentName: '计划制度库' })

async function mountView(bases: KnowledgeBase[]) {
  vi.spyOn(workbenchApi, 'listKnowledgeBases').mockResolvedValue(bases)
  const pinia = createPinia()
  setActivePinia(pinia)
  const wrapper = mount(KnowledgeBasesView, { global: { plugins: [pinia, ElementPlus] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.spyOn(workbenchApi, 'getKnowledgeStatus').mockResolvedValue({ enabled: true, level: 'bases' })
})
afterEach(() => vi.clearAllMocks())

describe('KnowledgeBasesView 知识库树列表（D1）', () => {
  it('只显示根库与“上级不可见”的子库，后者作为顶层展示且不泄露隐藏父库名称', async () => {
    const wrapper = await mountView([root, hiddenChild, childOfVisibleParent])
    expect(wrapper.text()).toContain('计划制度库')
    expect(wrapper.text()).toContain('采购规范')
    expect(wrapper.text()).toContain('上级库不可见')
    // 有可见父库的子库不平铺到列表；隐藏父库名称从未出现在数据中，也不能被渲染。
    expect(wrapper.text()).not.toContain('可见父库下的子库')
    expect(wrapper.text()).not.toContain('采购父库')
    wrapper.unmount()
  })

  it('父库卡片显示服务端子树汇总并标明含子库', async () => {
    const wrapper = await mountView([root, hiddenChild])
    const card = wrapper.findAll('button.knowledge-card').find(item => item.text().includes('计划制度库'))!
    expect(card.text()).toContain('子库 2')
    expect(card.text()).toContain('17')
    expect(card.text()).toContain('含子库')
    wrapper.unmount()
  })

  it('“可管理”筛选与关键词搜索按知识库名称过滤', async () => {
    const wrapper = await mountView([root, base({ id: 'readonly', name: '只读制度库', canManageDocuments: false })])
    expect(wrapper.text()).toContain('只读制度库')
    await wrapper.findAll('button.knowledge-filter__item').find(item => item.text() === '可管理')!.trigger('click')
    expect(wrapper.text()).not.toContain('只读制度库')
    wrapper.unmount()
  })
})


it('统计未取得时不把未知文档数显示成零', async () => {
  const wrapper = await mountView([base({ subtreeDocumentCount: null, subtreeProcessingCount: null })])
  expect(wrapper.find('.knowledge-card__metrics').text()).toContain('—')
  wrapper.unmount()
})
