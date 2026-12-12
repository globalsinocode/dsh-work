import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase, SessionKnowledgeBase } from '@/types/knowledge'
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
    subtreeDocumentCount: 5,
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
    includedCount: 1,
    ...overrides,
  }
}

const parent = base({ id: 'parent', name: '父库', visibleChildCount: 1, includedCount: 3 })
const child = base({ id: 'child', name: '子库', parentId: 'parent', parentName: '父库', depth: 1, trueDepth: 1, includedCount: 1 })

async function mountPicker(selected: SessionKnowledgeBase[] = []) {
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

function mountChips(items: SessionKnowledgeBase[]) {
  return mount(KnowledgeBaseChips, { props: { items }, global: { plugins: [ElementPlus] } })
}

beforeEach(() => {
  vi.mocked(workbenchApi.listKnowledgeBases).mockResolvedValue([parent])
  vi.mocked(workbenchApi.listKnowledgeBaseChildren).mockResolvedValue([child])
})
afterEach(() => vi.clearAllMocks())

describe('KnowledgeBasePicker D2 树形浏览与父库展开说明', () => {
  it('说明选择父库会同时检索其可见子库（最多 20 个可见知识库），D1 直选文案已移除', async () => {
    const wrapper = await mountPicker()
    const hint = wrapper.get('[data-testid="knowledge-picker-hint"]')
    expect(hint.text()).toContain('选择父库时将同时检索其可见子库（最多 20 个可见知识库）')
    expect(hint.text()).not.toContain('当前仅检索所选知识库')
    expect(hint.text()).not.toContain('选择子库需单独添加')
    expect(hint.text()).not.toContain('父库不会自动包含其子库')
    expect(hint.text()).not.toContain('含 1 个子库')
    wrapper.unmount()
  })

  it('父库仍可作为独立知识库直选，不自动展开子库', async () => {
    const wrapper = await mountPicker()
    expect(workbenchApi.listKnowledgeBaseChildren).not.toHaveBeenCalled()
    await checkbox(wrapper, '父库').setValue(true)
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[
      { id: 'parent', name: '父库', available: true, includedCount: 3 },
    ]])
    wrapper.unmount()
  })

  it('可展开树浏览子库；父库与子库直选时前端都不丢弃（归一化由服务端保存时完成）', async () => {
    const wrapper = await mountPicker()
    await wrapper.get('button[aria-label="展开 父库 的子库"]').trigger('click')
    await flushPromises()
    expect(workbenchApi.listKnowledgeBaseChildren).toHaveBeenCalledWith('parent')
    expect(wrapper.text()).toContain('子库')
    await checkbox(wrapper, '父库').setValue(true)
    await checkbox(wrapper, '子库').setValue(true)
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[
      { id: 'parent', name: '父库', available: true, includedCount: 3 },
      { id: 'child', name: '子库', available: true, includedCount: 1 },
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

  it('已选但不可见的知识库仍以不可用状态保留，服务端跳过标记不被前端丢弃', async () => {
    const selected: SessionKnowledgeBase[] = [
      { id: 'gone', name: '旧库', available: false, includedCount: 1, hiddenParentSkipped: true },
    ]
    const wrapper = await mountPicker(selected)
    await wrapper.findAll('button').find(button => button.text() === '确定')!.trigger('click')
    expect(wrapper.emitted('change')?.[0]).toEqual([[
      { id: 'gone', name: '旧库', available: false, includedCount: 1, hiddenParentSkipped: true },
    ]])
    wrapper.unmount()
  })
})

describe('KnowledgeBaseChips D2 检索展开语义', () => {
  it('父库芯片显示“含 N 个可见子库”，N = includedCount - 1，不把自身计为子库', () => {
    const wrapper = mountChips([{ id: 'parent', name: '父库', available: true, includedCount: 3 }])
    expect(wrapper.get('[data-testid="knowledge-chip-included-count"]').text()).toBe('含 2 个可见子库')
    expect(wrapper.text()).not.toContain('含 3 个可见子库')
    wrapper.unmount()
  })

  it('includedCount 为 1（无可见子库）或旧服务端未返回时不显示子库副标签', () => {
    const leaf = mountChips([{ id: 'leaf', name: '叶子库', available: true, includedCount: 1 }])
    expect(leaf.find('[data-testid="knowledge-chip-included-count"]').exists()).toBe(false)
    expect(leaf.text()).not.toContain('含')
    leaf.unmount()

    const legacy = mountChips([{ id: 'legacy', name: '旧服务端库', available: true } as SessionKnowledgeBase])
    expect(legacy.find('[data-testid="knowledge-chip-included-count"]').exists()).toBe(false)
    legacy.unmount()
  })

  it('truncated 时显示 20 个可见库截断提醒且不阻止已有选择', () => {
    const wrapper = mountChips([
      { id: 'parent', name: '父库', available: true, includedCount: 21, truncated: true },
      { id: 'leaf', name: '子库', available: true, includedCount: 1, truncated: true },
    ])
    const notice = wrapper.get('[data-testid="knowledge-truncated-notice"]')
    expect(notice.text()).toBe('选择范围超过 20 个可见知识库，仅检索前 20 个；可减少选择或改选子库')
    expect(wrapper.findAll('[data-testid="knowledge-truncated-notice"]')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="knowledge-chip"]')).toHaveLength(2)
    expect(wrapper.findAll('button')).toHaveLength(2)
    wrapper.unmount()
  })

  it('hiddenParentSkipped 时提示通用“父库已不可见”文案，不泄露隐藏名称且只出现一次', () => {
    const wrapper = mountChips([
      { id: 'lost-a', name: '旧库甲', available: false, includedCount: 1, hiddenParentSkipped: true },
      { id: 'lost-b', name: '旧库乙', available: false, includedCount: 1, hiddenParentSkipped: true },
    ])
    const notices = wrapper.findAll('[data-testid="knowledge-hidden-parent-notice"]')
    expect(notices).toHaveLength(1)
    expect(notices[0]!.text()).toBe('父库已不可见，已跳过其子库，请重新选择')
    expect(notices[0]!.text()).not.toContain('旧库')
    expect(wrapper.text()).toContain('旧库甲（已无权查看）')
    wrapper.unmount()
  })

  it('重复返回同一选中库时只展示一次标签与副标签，不重复计数', () => {
    const wrapper = mountChips([
      { id: 'parent', name: '父库', available: true, includedCount: 3, truncated: true },
      { id: 'parent', name: '父库', available: true, includedCount: 3, truncated: true },
    ])
    expect(wrapper.findAll('[data-testid="knowledge-chip"]')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="knowledge-chip-included-count"]')).toHaveLength(1)
    expect(wrapper.text().split('父库')).toHaveLength(2)
    expect(wrapper.findAll('[data-testid="knowledge-truncated-notice"]')).toHaveLength(1)
    wrapper.unmount()
  })
})
