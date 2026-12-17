import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import SettingsView from './SettingsView.vue'

afterEach(() => vi.restoreAllMocks())

describe('SettingsView', () => {
  it('shows enterprise identity and content retention without controlled-memory controls', async () => {
    vi.spyOn(workbenchApi, 'getContentPolicy').mockResolvedValue({
      version: 'v1', physicalDeletion: false, retentionDays: null, notice: '保留规则',
    })
    vi.spyOn(workbenchApi, 'getDingTalkBinding').mockResolvedValue({ enabled: false, status: 'unbound', binding: null, invalid: null, selfRebindLocked: false })
    vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'getSession').mockResolvedValue({
      user: { id: 'U00001', name: '林岚', title: '', department: '', avatarText: '林', role: 'employee'},
      identityProvider: 'prototype-sso',
      apiAudience: 'workbench',
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useAuthStore().load()
    const wrapper = mount(SettingsView, { global: { plugins: [pinia, ElementPlus], stubs: { teleport: true } } })
    await flushPromises()

    expect(wrapper.text()).toContain('企业身份')
    expect(wrapper.text()).toContain('内容保留')
    expect(wrapper.text()).toContain('保留规则')
    expect(wrapper.text()).not.toContain('已连接的应用')
    expect(wrapper.text()).not.toContain('受控记忆')
    // 数据范围已停用（AMP-RO-01）：即使会话仍带旧值也不展示。
    expect(wrapper.text()).not.toContain('数据范围')
    expect(wrapper.text()).not.toContain('华东仓')
    // 没有登录账号时不显示这一行，也不显示内部 id。
    expect(wrapper.text()).not.toContain('登录账号')
    expect(wrapper.text()).not.toContain('U00001')
  })

  it('shows the login account instead of the internal user id', async () => {
    vi.spyOn(workbenchApi, 'getContentPolicy').mockResolvedValue({ version: 'v1', physicalDeletion: false, retentionDays: null, notice: '' })
    vi.spyOn(workbenchApi, 'getDingTalkBinding').mockResolvedValue({ enabled: false, status: 'unbound', binding: null, invalid: null, selfRebindLocked: false })
    vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'getSession').mockResolvedValue({
      user: { id: 'user-af4795c0', name: 'Ethan Cole', title: '', department: '', avatarText: 'E', role: 'employee' },
      identityProvider: 'local-password',
      loginAccount: '13100000000',
      apiAudience: 'workbench',
    })
    const pinia = createPinia()
    setActivePinia(pinia)
    await useAuthStore().load()
    const wrapper = mount(SettingsView, { global: { plugins: [pinia, ElementPlus], stubs: { teleport: true } } })
    await flushPromises()

    expect(wrapper.text()).toContain('登录账号')
    expect(wrapper.text()).toContain('13100000000')
    expect(wrapper.text()).not.toContain('user-af4795c0')
  })
})
