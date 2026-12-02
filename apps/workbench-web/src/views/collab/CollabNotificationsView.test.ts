import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useUiModeStore } from '@/stores/ui-mode'
import type { UserNotification } from '@/types/domain'
import CollabNotificationsView from './CollabNotificationsView.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listNotifications: vi.fn(),
    getNotificationUnreadCount: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    getPreferences: vi.fn(),
  },
}))

function mention(overrides: Partial<UserNotification> = {}): UserNotification {
  return {
    id: 'n1',
    kind: 'mention',
    createdAt: new Date().toISOString(),
    read: false,
    visible: true,
    actor: { id: 'u2', name: '王五' },
    workspace: { id: 'w1', name: '月度盘点' },
    objectName: null,
    detail: null,
    target: { type: 'message', id: 'm1', sessionId: 's1' },
    ...overrides,
  }
}

async function mountView() {
  setActivePinia(createPinia())
  useUiModeStore().mode = 'collab'
  const page = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/c/notifications', name: 'collab-notifications', component: page },
      { path: '/c/chats/group/:id', name: 'collab-group-chat', component: page },
    ],
  })
  await router.push('/c/notifications')
  await router.isReady()
  const push = vi.spyOn(router, 'push')
  const wrapper = mount(CollabNotificationsView, { global: { plugins: [router, ElementPlus] } })
  await flushPromises()
  return { wrapper, push }
}

describe('CollabNotificationsView', () => {
  it('lists notifications as a full page and opens the group chat of a mention', async () => {
    vi.mocked(workbenchApi.listNotifications).mockResolvedValue({ items: [mention()], nextCursor: null, retentionDays: 90 })
    vi.mocked(workbenchApi.getNotificationUnreadCount).mockResolvedValue({ unread: 1 })
    vi.mocked(workbenchApi.markNotificationRead).mockResolvedValue({ id: 'n1', read: true })
    const { wrapper, push } = await mountView()

    const items = wrapper.findAll('[data-testid="notification-page-item"]')
    expect(items).toHaveLength(1)
    expect(items[0]!.text()).toContain('王五 在 「月度盘点」 中 @ 了你')
    expect(wrapper.text()).toContain('未读 1')

    await items[0]!.trigger('click')
    await flushPromises()
    expect(workbenchApi.markNotificationRead).toHaveBeenCalledWith('n1')
    expect(push).toHaveBeenCalledWith({ name: 'collab-group-chat', params: { id: 'w1' } })
  })

  it('shows the empty state', async () => {
    vi.mocked(workbenchApi.listNotifications).mockResolvedValue({ items: [], nextCursor: null, retentionDays: 90 })
    vi.mocked(workbenchApi.getNotificationUnreadCount).mockResolvedValue({ unread: 0 })
    const { wrapper } = await mountView()
    expect(wrapper.text()).toContain('暂时没有通知')
  })
})
