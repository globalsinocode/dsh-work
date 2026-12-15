import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { APP_DEVELOPER_AGENT_ID, useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useContentStore } from '@/stores/content'
import type { AppShortcutItem, WorkbenchAgent } from '@/types/domain'
import { recommendationPrefillState } from '@/utils/recommendation-prefill'
import AppsView from './AppsView.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listAppShortcuts: vi.fn(),
    deleteAppShortcut: vi.fn(),
    getAgents: vi.fn(),
  },
}))

vi.mock('@/utils/feedback', () => ({
  notifyActionFailure: vi.fn(),
}))

function stubScreen(narrow: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockReturnValue({ matches: narrow, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  )
}

function shortcut(id: string, appKey: string, name: string, overrides: Partial<AppShortcutItem> = {}): AppShortcutItem {
  return {
    id,
    appKey,
    name,
    url: `https://ferry.example.com/apps/${appKey}`,
    description: `${name}说明`,
    sourceSessionId: 'session-1',
    sourceRunId: 'run-1',
    createdAt: '2026-12-13T08:00:00.000Z',
    updatedAt: '2026-12-13T09:00:00.000Z',
    ...overrides,
  }
}

const appDeveloperAgent: WorkbenchAgent = {
  id: APP_DEVELOPER_AGENT_ID,
  name: '应用开发专家',
  version: '1.0.0',
  description: '制作并发布网页应用到 Ferry',
  canCreateSkills: false,
  welcomeMessage: '',
  examplePrompts: [],
}

async function setup(options: {
  items?: AppShortcutItem[]
  agents?: WorkbenchAgent[]
  narrow?: boolean
  initialError?: Error
}) {
  stubScreen(options.narrow ?? false)
  if (options.initialError) {
    vi.mocked(workbenchApi.listAppShortcuts).mockRejectedValueOnce(options.initialError)
  } else {
    vi.mocked(workbenchApi.listAppShortcuts).mockResolvedValue({ items: options.items ?? [] })
  }
  vi.mocked(workbenchApi.getAgents).mockResolvedValue(options.agents ?? [])

  const pinia = createPinia()
  setActivePinia(pinia)
  const contentStore = useContentStore()
  if (options.agents?.length) contentStore.agents = options.agents

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/apps', name: 'apps', component: AppsView },
      { path: '/c/chats', name: 'collab-chats', component: { template: '<div>对话</div>' } },
      { path: '/c/chats/agent/:agentId', name: 'collab-agent-chat', component: { template: '<div>单聊</div>' } },
      { path: '/c/me', name: 'collab-me', component: { template: '<div>我的</div>' } },
    ],
  })
  await router.push('/apps')
  await router.isReady()

  const wrapper = mount(AppsView, {
    attachTo: document.body,
    global: { plugins: [pinia, router, ElementPlus] },
  })
  await flushPromises()
  return { wrapper, router, appShortcuts: useAppShortcutsStore() }
}

describe('AppsView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, '')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders safe external links with target=_blank and rel=noopener noreferrer', async () => {
    const { wrapper } = await setup({
      items: [
        shortcut('s1', 'team-signup', '团建报名'),
        shortcut('s2', 'bad-link', '异常链接', { url: 'javascript:alert(1)' }),
      ],
      agents: [appDeveloperAgent],
    })

    const link = wrapper.get('a[aria-label="打开 团建报名"]')
    expect(link.attributes('href')).toBe('https://ferry.example.com/apps/team-signup')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(wrapper.find('a[aria-label="打开 异常链接"]').exists()).toBe(false)
    expect(wrapper.find('time').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows create/modify actions when app-developer agent is visible and prefills modify prompt', async () => {
    const item = shortcut('s1', 'team-signup', '团建报名')
    const { wrapper, router } = await setup({
      items: [item],
      agents: [appDeveloperAgent],
    })
    const push = vi.spyOn(router, 'push')

    const createButton = wrapper.findAll('button').find(button => button.text().includes('新建应用'))
    expect(createButton).toBeTruthy()
    await createButton!.trigger('click')
    await flushPromises()
    expect(push).toHaveBeenCalledWith({
      name: 'collab-agent-chat',
      params: { agentId: APP_DEVELOPER_AGENT_ID },
      state: recommendationPrefillState(''),
    })
    expect(router.currentRoute.value.path).toBe(`/c/chats/agent/${APP_DEVELOPER_AGENT_ID}`)

    await router.push('/apps')
    await flushPromises()
    push.mockClear()
    await wrapper.get('button[aria-label="修改 团建报名"]').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(`/c/chats/agent/${APP_DEVELOPER_AGENT_ID}`)
    const modifyCall = push.mock.calls[0]?.[0] as { state?: Record<string, string> }
    const prefill = modifyCall?.state?.agentRecommendationPrefill ?? ''
    expect(prefill).toContain('团建报名')
    expect(prefill).toContain('team-signup')
    expect(prefill).toContain(item.url)
    wrapper.unmount()
  })

  it('hides create and modify actions when user cannot access app-developer agent', async () => {
    const { wrapper } = await setup({
      items: [shortcut('s1', 'team-signup', '团建报名')],
      agents: [],
    })

    expect(wrapper.text()).not.toContain('新建应用')
    expect(wrapper.find('button[aria-label="修改 团建报名"]').exists()).toBe(false)
    expect(wrapper.find('a[aria-label="打开 团建报名"]').exists()).toBe(true)
    expect(wrapper.find('button[aria-label="移除 团建报名"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('stays on /apps with empty state after removing the last shortcut', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(workbenchApi.deleteAppShortcut).mockResolvedValue({ removed: true, id: 's1' })

    const { wrapper, router, appShortcuts } = await setup({
      items: [shortcut('s1', 'team-signup', '团建报名')],
      agents: [appDeveloperAgent],
      narrow: false,
    })

    await wrapper.get('button[aria-label="移除 团建报名"]').trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalledWith(
      expect.stringContaining('不影响 Ferry 上的应用'),
      expect.stringContaining('团建报名'),
      expect.any(Object),
    )
    expect(appShortcuts.hasItems).toBe(false)
    expect(router.currentRoute.value.path).toBe('/apps')
    expect(wrapper.text()).toContain('暂无应用')
    // 空态只在正文给出单个「新建应用」按钮，顶栏不重复展示。
    expect(wrapper.find('.page-topbar__actions').exists()).toBe(false)
    const createButtons = wrapper.findAll('button').filter(button => button.text().includes('新建应用'))
    expect(createButtons).toHaveLength(1)
    wrapper.unmount()
  })

  it('marks removal in progress without moving focus and blocks other actions until it settles', async () => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let settle!: (value: { removed: true; id: string }) => void
    vi.mocked(workbenchApi.deleteAppShortcut).mockReturnValue(new Promise(resolve => { settle = resolve }))

    const { wrapper, router } = await setup({
      items: [shortcut('s1', 'team-signup', '团建报名'), shortcut('s2', 'device-ledger', '借还台账')],
      agents: [appDeveloperAgent],
    })
    const push = vi.spyOn(router, 'push')

    const removeButton = wrapper.get('button[aria-label="移除 团建报名"]')
    await removeButton.trigger('click')
    await flushPromises()

    // 不用原生 disabled，焦点保留在按钮上；读屏可感知进行中。
    expect(removeButton.attributes('disabled')).toBeUndefined()
    expect(removeButton.attributes('aria-busy')).toBe('true')
    expect(removeButton.attributes('aria-disabled')).toBe('true')
    expect(removeButton.find('.is-loading').exists()).toBe(true)

    const otherRemove = wrapper.get('button[aria-label="移除 借还台账"]')
    expect(otherRemove.attributes('aria-disabled')).toBe('true')
    expect(otherRemove.attributes('aria-busy')).toBeUndefined()
    await otherRemove.trigger('click')
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)

    // 移除中的应用不可再修改，其他应用仍可修改。
    const modifyRemoving = wrapper.get('button[aria-label="修改 团建报名"]')
    expect(modifyRemoving.attributes('aria-disabled')).toBe('true')
    await modifyRemoving.trigger('click')
    await flushPromises()
    expect(push).not.toHaveBeenCalled()
    expect(wrapper.get('button[aria-label="修改 借还台账"]').attributes('aria-disabled')).toBeUndefined()

    settle({ removed: true, id: 's1' })
    await flushPromises()
    expect(wrapper.find('article[data-app-key="team-signup"]').exists()).toBe(false)
    const remaining = wrapper.get('button[aria-label="移除 借还台账"]')
    expect(remaining.attributes('aria-disabled')).toBeUndefined()
    expect(remaining.attributes('aria-busy')).toBeUndefined()
    wrapper.unmount()
  })

  it('shows empty state with a single create button when app-developer agent is visible', async () => {
    const { wrapper, router } = await setup({
      items: [],
      agents: [appDeveloperAgent],
      narrow: false,
    })
    const push = vi.spyOn(router, 'push')

    expect(router.currentRoute.value.path).toBe('/apps')
    expect(wrapper.text()).toContain('暂无应用')
    expect(wrapper.find('.page-topbar__actions').exists()).toBe(false)
    const createButtons = wrapper.findAll('button').filter(button => button.text().includes('新建应用'))
    expect(createButtons).toHaveLength(1)

    await createButtons[0].trigger('click')
    await flushPromises()
    expect(push).toHaveBeenCalledWith({
      name: 'collab-agent-chat',
      params: { agentId: APP_DEVELOPER_AGENT_ID },
      state: recommendationPrefillState(''),
    })
    expect(router.currentRoute.value.path).toBe(`/c/chats/agent/${APP_DEVELOPER_AGENT_ID}`)
    wrapper.unmount()
  })

  it('shows empty state without create button when user cannot access app-developer agent', async () => {
    const { wrapper, router } = await setup({
      items: [],
      agents: [],
      narrow: true,
    })

    expect(router.currentRoute.value.path).toBe('/apps')
    expect(wrapper.text()).toContain('暂无应用')
    expect(wrapper.find('.page-topbar__actions').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('新建应用')
    wrapper.unmount()
  })

  it('stays on /apps showing error and retry when initial load fails with empty list, and renders items after retry', async () => {
    const { wrapper, router } = await setup({
      initialError: new Error('应用目录服务暂不可用'),
      agents: [appDeveloperAgent],
      narrow: false,
    })

    expect(router.currentRoute.value.path).toBe('/apps')
    expect(wrapper.text()).toContain('应用目录服务暂不可用')
    const retryButton = wrapper.findAll('button').find(button => button.text().trim() === '重试')
    expect(retryButton).toBeTruthy()

    vi.mocked(workbenchApi.listAppShortcuts).mockResolvedValueOnce({
      items: [shortcut('s1', 'team-signup', '团建报名')],
    })
    await retryButton!.trigger('click')
    await flushPromises()

    expect(workbenchApi.listAppShortcuts).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.path).toBe('/apps')
    expect(wrapper.text()).not.toContain('应用目录服务暂不可用')
    expect(wrapper.get('article[data-app-key="team-signup"]').text()).toContain('团建报名')
    wrapper.unmount()
  })
})
