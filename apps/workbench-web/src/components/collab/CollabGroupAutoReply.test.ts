import ElementPlus, { ElOption, ElSelect } from 'element-plus'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GroupAutoReplySettings, WorkspaceMember } from '@/types/domain'
import CollabGroupAutoReply from './CollabGroupAutoReply.vue'

const api = vi.hoisted(() => ({ getGroupAutoReply: vi.fn(), updateGroupAutoReply: vi.fn() }))
vi.mock('@/api/client', () => ({ workbenchApi: api }))
const notifyActionFailure = vi.hoisted(() => vi.fn())
vi.mock('@/utils/feedback', () => ({ notifyActionFailure }))

enableAutoUnmount(afterEach)

const members = [
  { userId: 'U1', displayName: '林岚', role: 'owner' }, { userId: 'U2', displayName: '周宁', role: 'member' },
] as WorkspaceMember[]
const helper = { userId: 'U1', name: '林岚' }
const stored = (value: GroupAutoReplySettings) => api.getGroupAutoReply.mockResolvedValue(value)

async function mountSection(props: Record<string, unknown> = {}) {
  const wrapper = mount(CollabGroupAutoReply, { props: { workspaceId: 'ws-1', canEdit: true, members, ...props }, global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  Object.values(api).forEach(fn => fn.mockReset())
  notifyActionFailure.mockReset()
  stored({ mode: 'idle', helper })
})

describe('CollabGroupAutoReply（GC-S5 群助手自动回复）', () => {
  it('创建人开关与改档：“立即”才选答不上时可请的同事，改档后告知宿主', async () => {
    const wrapper = await mountSection()
    expect(wrapper.get('h3').text()).toBe('群助手自动回复')
    expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.findAll('.el-radio').map(item => item.text())).toEqual(['没人回应时', '立即'])
    expect(wrapper.text()).not.toContain('答不上时可请')

    api.updateGroupAutoReply.mockResolvedValueOnce({ mode: 'now', helper })
    await wrapper.findAll('input[type="radio"]')[1]!.setValue(true)
    await flushPromises()
    expect(api.updateGroupAutoReply).toHaveBeenLastCalledWith('ws-1', { mode: 'now' })
    expect(wrapper.text()).toContain('答不上时可请')
    expect(wrapper.findComponent(ElSelect).props('modelValue')).toBe('U1')
    expect(wrapper.findAllComponents(ElOption).map(option => option.props('label'))).toEqual(['林岚', '周宁'])
    expect(wrapper.emitted('changed')).toHaveLength(1)

    api.updateGroupAutoReply.mockResolvedValueOnce({ mode: 'now', helper: { userId: 'U2', name: '周宁' } })
    wrapper.findComponent(ElSelect).vm.$emit('change', 'U2')
    await flushPromises()
    expect(api.updateGroupAutoReply).toHaveBeenLastCalledWith('ws-1', { helperUserId: 'U2' })
    expect(wrapper.findComponent(ElSelect).props('modelValue')).toBe('U2')

    api.updateGroupAutoReply.mockResolvedValueOnce({ mode: 'off', helper })
    await wrapper.get('[role="switch"]').trigger('click')
    await flushPromises()
    expect(api.updateGroupAutoReply).toHaveBeenLastCalledWith('ws-1', { mode: 'off' })
    expect(wrapper.findAll('.el-radio')).toHaveLength(0)
    expect(wrapper.emitted('changed')).toHaveLength(2)
  })

  it('其他成员只看到现在的设置；成员变化后重取', async () => {
    stored({ mode: 'now', helper: { userId: 'U2', name: '周宁' } })
    const wrapper = await mountSection({ canEdit: false })
    expect(wrapper.find('[role="switch"], input, button').exists()).toBe(false)
    expect(wrapper.text()).toBe('群助手自动回复立即答不上时可请周宁')
    stored({ mode: 'off', helper })
    await wrapper.setProps({ members: members.slice(0, 1) })
    await flushPromises()
    expect(wrapper.text()).toBe('群助手自动回复已关闭')
  })

  it('修改失败时按服务端的设置显示；读取失败可以重试', async () => {
    const wrapper = await mountSection()
    api.updateGroupAutoReply.mockRejectedValueOnce(new Error('仅空间创建人可以修改自动回复'))
    await wrapper.get('[role="switch"]').trigger('click')
    await flushPromises()
    expect(notifyActionFailure).toHaveBeenCalledWith('修改', '群助手自动回复', expect.any(Error), expect.any(String))
    expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.emitted('changed')).toBeUndefined()

    api.getGroupAutoReply.mockRejectedValueOnce(new Error('网络错误'))
    await wrapper.setProps({ workspaceId: 'ws-2' })
    await flushPromises()
    expect(wrapper.text()).toContain('加载失败')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('true')
  })
})
