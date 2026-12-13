import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useAuthStore } from '@/stores/auth'
import CollabShell from './CollabShell.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    getSession: vi.fn(),
    listTasks: vi.fn(),
    listSessions: vi.fn(),
    getWorkspaces: vi.fn(),
    listAppShortcuts: vi.fn().mockResolvedValue({ items: [] }),
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const dingTalkUserAgent = 'Mozilla/5.0 (iPhone) AliApp(DingTalk/7.6.0) DingTalk/7.6.0'

/** 模拟窗口宽度：窄屏（≤820px）或宽屏。 */
function stubScreen(narrow: boolean) {
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: narrow, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
}

function tabs(wrapper: Awaited<ReturnType<typeof setup>>['wrapper']) {
  return wrapper.get('nav[aria-label="协作模式主导航"]').findAll('button')
}

async function setup(role: 'employee' | 'platform_admin', path = '/c/chats') {
  vi.mocked(workbenchApi.getSession).mockResolvedValue({
    user: { id: 'U00001', name: '林岚', title: '', department: '', avatarText: '林', role },
    identityProvider: 'prototype-sso',
    apiAudience: 'workbench',
  } as never)
  const pinia = createPinia()
  setActivePinia(pinia)
  await useAuthStore().load()
  const page = { template: '<div>页面</div>' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/c/chats', '/c/agents', '/c/groups', '/apps', '/automations', '/settings', '/skills', '/files', '/history']
      .map(p => ({ path: `${p}/:rest(.*)*`, component: page })),
  })
  await router.push(path)
  await router.isReady()
  const push = vi.spyOn(router, 'push')
  const wrapper = mount(CollabShell, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router, ElementPlus],
      stubs: {
        ElDropdown: { template: '<div><slot /><div class="menu"><slot name="dropdown" /></div></div>' },
        ElDropdownMenu: { template: '<ul><slot /></ul>' },
        ElDropdownItem: { template: '<li><slot /></li>' },
        ModeSwitchMenu: { template: '<div><slot /></div>' }, AppLogo: true,
      },
    },
  })
  await flushPromises()
  return { wrapper, router, push }
}

describe('CollabShell', () => {
  it('turns off nav tooltips on narrow screens, where the tab bar already shows labels', async () => {
    stubScreen(true)
    const narrow = await setup('employee')
    expect(narrow.wrapper.findAllComponents({ name: 'ElTooltip' }).map(t => t.props('disabled'))).toEqual([true, true, true])
    narrow.wrapper.unmount()

    stubScreen(false)
    const wide = await setup('employee')
    expect(wide.wrapper.findAllComponents({ name: 'ElTooltip' }).map(t => t.props('disabled'))).toEqual([false, false, false, false, false])
    wide.wrapper.unmount()
  })

  // 浏览器窄屏与钉钉窄屏是同一套导航：底部“对话、通讯录、（知识库、）我的”，铃铛与头像菜单收进“我的”。
  for (const [host, userAgent] of [['browser', undefined], ['DingTalk', dingTalkUserAgent]] as const) {
    it(`uses the shared narrow tab bar in the ${host}`, async () => {
      if (userAgent) vi.stubGlobal('navigator', { userAgent })
      stubScreen(true)
      const { wrapper, router, push } = await setup('employee')
      expect(tabs(wrapper).map(b => b.text())).toEqual(['对话', '通讯录', '我的'])
      await tabs(wrapper)[1].trigger('click')
      expect(push).toHaveBeenCalledWith('/c/agents')
      // 通讯录合并 AI 同事与群组；“我的”的子页（定时任务等）高亮“我的”。
      await router.push('/c/groups/ws-1')
      await flushPromises()
      expect(wrapper.findAll('nav button[aria-current="page"]').map(b => b.text())).toEqual(['通讯录'])
      await router.push('/automations')
      await flushPromises()
      expect(wrapper.findAll('nav button[aria-current="page"]').map(b => b.text())).toEqual(['我的'])
      // 只有宿主导航栏（钉钉）带来的差异：页面标题与返回交给钉钉导航栏。
      expect(wrapper.find('.collab-shell--host-nav').exists()).toBe(host === 'DingTalk')
      wrapper.unmount()
    })
  }

  it('keeps the tab bar on "me" subpages in the browser, which has no host back button', async () => {
    stubScreen(true)
    const { wrapper } = await setup('employee', '/settings')
    expect(wrapper.find('.collab-shell--immersive').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows chats full screen on narrow screens in the browser, keeping the in-page back', async () => {
    stubScreen(true)
    const page = { template: '<div>对话</div>' }
    const { wrapper, router } = await setup('employee')
    router.addRoute({ path: '/c/chats/agent/:agentId', name: 'collab-agent-chat', component: page })
    await router.push('/c/chats/agent/a1')
    await flushPromises()
    expect(wrapper.find('.collab-shell--immersive').exists()).toBe(true)
    // 浏览器里不隐藏页内对话头与返回（没有 host-nav）。
    expect(wrapper.find('.collab-shell--host-nav').exists()).toBe(false)
    wrapper.unmount()
  })

  it('renders the five primary nav buttons in order', async () => {
    const { wrapper } = await setup('employee')
    const nav = wrapper.findAll('nav[aria-label="协作模式主导航"]')
    expect(nav).toHaveLength(1)
    expect(nav[0].findAll('button').map(b => b.text())).toEqual(['对话', 'AI 同事', '群组', '应用', '定时任务'])
    // 宽屏只显示图标：名称由可访问名称（与悬停提示）提供。
    expect(nav[0].findAll('button').map(b => b.attributes('aria-label'))).toEqual(['对话', 'AI 同事', '群组', '应用', '定时任务'])
    wrapper.unmount()
  })

  it('navigates when a nav button is clicked', async () => {
    const { wrapper, push } = await setup('employee')
    await wrapper.findAll('nav button').find(b => b.text() === '群组')!.trigger('click')
    expect(push).toHaveBeenCalledWith('/c/groups')
    wrapper.unmount()
  })

  it('marks the current section with aria-current', async () => {
    const { wrapper, router } = await setup('employee', '/c/chats/group/ws-1')
    const current = () => wrapper.findAll('nav button[aria-current="page"]').map(b => b.text())
    expect(current()).toEqual(['对话'])
    await router.push('/c/groups/ws-1')
    await flushPromises()
    expect(current()).toEqual(['群组'])
    await router.push('/apps')
    await flushPromises()
    expect(current()).toEqual(['应用'])
    await router.push('/automations')
    await flushPromises()
    expect(current()).toEqual(['定时任务'])
    wrapper.unmount()
  })

  it('lists account menu entries and hides admin for employees', async () => {
    const { wrapper } = await setup('employee')
    expect(wrapper.find('button[aria-label="打开用户菜单"]').text()).toBe('林')
    const text = wrapper.get('.menu').text()
    for (const label of ['用户中心', 'Skill 广场', '我的文件', '历史对话']) expect(text).toContain(label)
    expect(text.indexOf('用户中心')).toBeLessThan(text.indexOf('历史对话'))
    expect(text).not.toContain('打开管理后台')
    wrapper.unmount()
  })

  it('shows the admin entry for admin roles', async () => {
    const { wrapper } = await setup('platform_admin')
    expect(wrapper.get('.menu').text()).toContain('打开管理后台')
    wrapper.unmount()
  })

  it('renders no rail, tab bar, logout or admin entry inside the Android App (mobile plan M0)', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14; wv) Chrome/130 Mobile DshWorkAndroid/0.1.0' })
    stubScreen(true)
    const { wrapper } = await setup('platform_admin')
    expect(wrapper.find('.collab-shell--app').exists()).toBe(true)
    expect(wrapper.find('nav[aria-label="协作模式主导航"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('退出登录')
    expect(wrapper.text()).not.toContain('打开管理后台')
    expect(wrapper.text()).toContain('页面')
    wrapper.unmount()
  })

  it('always shows the Apps nav entry without preloading app shortcuts on shell mount, and resets them on account switch', async () => {
    vi.mocked(workbenchApi.listAppShortcuts).mockClear()
    stubScreen(false)
    const wide = await setup('employee')
    expect(tabs(wide.wrapper).map(b => b.text())).toEqual(['对话', 'AI 同事', '群组', '应用', '定时任务'])
    // 导航入口已常驻，壳层挂载不应额外预加载 /app-shortcuts。
    expect(workbenchApi.listAppShortcuts).not.toHaveBeenCalled()

    // 无论有无记录，宽屏导航始终显示「应用」（位于「群组/知识库」之后、「定时任务」之前）。
    vi.mocked(workbenchApi.listAppShortcuts).mockResolvedValueOnce({
      items: [{
        id: 's1', appKey: 'team-signup', name: '团建报名', url: 'https://ferry.example.com/apps/team-signup',
        description: '', sourceSessionId: null, sourceRunId: null, createdAt: '', updatedAt: '',
      }],
    })
    const appShortcuts = useAppShortcutsStore()
    await appShortcuts.refresh()
    await flushPromises()
    expect(appShortcuts.hasItems).toBe(true)
    expect(tabs(wide.wrapper).map(b => b.text())).toEqual(['对话', 'AI 同事', '群组', '应用', '定时任务'])

    // 切换账号时必须清空上一账号的 appShortcuts 缓存，且不主动预加载。
    vi.mocked(workbenchApi.getSession).mockResolvedValueOnce({
      user: { id: 'U00002', name: '周航', title: '', department: '', avatarText: '周', role: 'employee' },
      identityProvider: 'prototype-sso',
      apiAudience: 'workbench',
    } as never)
    const authStore = useAuthStore()
    authStore.initialized = false
    await authStore.load()
    await flushPromises()
    expect(appShortcuts.items).toEqual([])
    expect(appShortcuts.loaded).toBe(false)
    expect(workbenchApi.listAppShortcuts).toHaveBeenCalledTimes(1)
    expect(tabs(wide.wrapper).map(b => b.text())).toEqual(['对话', 'AI 同事', '群组', '应用', '定时任务'])
    wide.wrapper.unmount()

    // 窄屏底部标签栏不变，/apps 无论有无记录均高亮「我的」。
    vi.mocked(workbenchApi.listAppShortcuts).mockClear()
    stubScreen(true)
    const narrow = await setup('employee', '/apps')
    expect(tabs(narrow.wrapper).map(b => b.text())).toEqual(['对话', '通讯录', '我的'])
    expect(narrow.wrapper.findAll('nav button[aria-current="page"]').map(b => b.text())).toEqual(['我的'])
    expect(workbenchApi.listAppShortcuts).not.toHaveBeenCalled()
    narrow.wrapper.unmount()
  })
})
