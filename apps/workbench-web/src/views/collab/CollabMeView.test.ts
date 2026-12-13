import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import CollabMeView from './CollabMeView.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    getSession: vi.fn(),
    getNotificationUnreadCount: vi.fn().mockResolvedValue({ unread: 0 }),
    listAppShortcuts: vi.fn().mockResolvedValue({ items: [] }),
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function setup(role: 'employee' | 'platform_admin') {
  vi.mocked(workbenchApi.getSession).mockResolvedValue({
    user: { id: 'U00001', name: '林岚', title: '', department: '', avatarText: '林', role },
    identityProvider: 'local-password',
    apiAudience: 'workbench',
  } as never)
  const pinia = createPinia()
  setActivePinia(pinia)
  await useAuthStore().load()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:rest(.*)*', component: { template: '<div />' } }] })
  await router.push('/c/me')
  const wrapper = mount(CollabMeView, { global: { plugins: [pinia, router, ElementPlus] } })
  await flushPromises()
  return wrapper
}

// 窄屏“我的”在浏览器与钉钉中相同：原头像菜单的入口都在这里（浏览器窄屏同样没有头像菜单）。
describe('CollabMeView', () => {
  it('lists the avatar-menu entries, the app download and, for admins, the admin console', async () => {
    const wrapper = await setup('platform_admin')
    const labels = wrapper.findAll('.collab-me__label').map(label => label.text())
    expect(labels).toEqual(['通知', '定时任务', 'Skill 广场', '我的文件', '历史对话', '用户中心', '下载手机 App', '打开管理后台'])
    expect(wrapper.text()).toContain('退出登录')
    wrapper.unmount()
  })

  it('hides the admin console for employees and the app download inside DingTalk', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone) AliApp(DingTalk/7.6.0) DingTalk/7.6.0' })
    const wrapper = await setup('employee')
    const labels = wrapper.findAll('.collab-me__label').map(label => label.text())
    expect(labels).not.toContain('打开管理后台')
    expect(labels).not.toContain('下载手机 App')
    wrapper.unmount()
  })

  it('shows the Apps row above Skill Plaza only when shortcuts exist', async () => {
    vi.mocked(workbenchApi.listAppShortcuts).mockResolvedValueOnce({
      items: [{
        id: 's1', appKey: 'team-signup', name: '团建报名', url: 'https://ferry.example.com/apps/team-signup',
        description: '', sourceSessionId: null, sourceRunId: null, createdAt: '', updatedAt: '',
      }],
    })
    const wrapper = await setup('employee')
    const labels = wrapper.findAll('.collab-me__label').map(label => label.text())
    expect(labels.indexOf('应用')).toBe(labels.indexOf('Skill 广场') - 1)
    expect(wrapper.find('.collab-me__count').exists()).toBe(false)
    wrapper.unmount()
  })
})
