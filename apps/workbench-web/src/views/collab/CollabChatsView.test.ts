import ElementPlus, { ElDropdown } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { ConversationTarget } from '@/types/domain'
import CollabChatsView from './CollabChatsView.vue'
import CollabTargetList from '@/components/collab/CollabTargetList.vue'
import DeleteMoreMenu from '@/components/conversation/DeleteMoreMenu.vue'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listConversationTargets: vi.fn(),
    markConversationTargetRead: vi.fn(),
    resolveConversation: vi.fn(),
    getAgents: vi.fn(),
    getSkills: vi.fn(),
    removeAgentConversations: vi.fn(),
    setGroupHidden: vi.fn(),
  },
}))
const messageBox = vi.hoisted(() => ({ confirm: vi.fn() }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: messageBox.confirm } }
})

const targets: ConversationTarget[] = [
  {
    type: 'group', id: 'g1', name: '采购群', description: '', avatarNames: ['甲'], available: true,
    lastActiveAt: '2026-10-23T08:00:00.000Z', unreadCount: 2, muted: false,
    lastMessage: { role: 'user', authorName: '周航', text: '收到', sentAt: '2026-10-23T08:00:00.000Z' },
  },
  {
    type: 'agent', id: 'a1', name: '库存助手', description: '', avatarNames: ['库'], available: true,
    lastActiveAt: '2026-10-23T07:00:00.000Z', unreadCount: 1, muted: false,
    lastMessage: { role: 'assistant', authorName: '库存助手', text: '好了', sentAt: '2026-10-23T07:00:00.000Z' },
  },
]

async function mountAt(path: string) {
  setActivePinia(createPinia())
  const page = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/c/chats', name: 'collab-chats', component: page },
      { path: '/c/chats/agent/:agentId', name: 'collab-agent-chat', component: page },
      { path: '/c/chats/group/:id', name: 'collab-group-chat', component: page },
    ],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(CollabChatsView, {
    global: {
      plugins: [router, ElementPlus],
      stubs: { CollabAgentChat: true, CollabGroupPage: true, CollabAgentPickerDialog: true, CreateProjectSpaceDialog: true },
    },
  })
  await flushPromises()
  return { wrapper, router }
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('CollabChatsView: 未读与已读（S5e）', () => {
  beforeEach(() => {
    vi.mocked(workbenchApi.listConversationTargets).mockReset().mockResolvedValue({ items: structuredClone(targets), nextCursor: null })
    vi.mocked(workbenchApi.markConversationTargetRead).mockReset().mockResolvedValue({ type: 'group', id: 'g1', lastReadAt: '' })
    vi.mocked(workbenchApi.getAgents).mockReset().mockResolvedValue([])
  })
  afterEach(() => {
    setVisibility('visible')
    vi.useRealTimers()
  })

  it('marks only the open conversation read', async () => {
    const { wrapper } = await mountAt('/c/chats/group/g1')
    expect(workbenchApi.markConversationTargetRead).toHaveBeenCalledTimes(1)
    expect(workbenchApi.markConversationTargetRead).toHaveBeenCalledWith('group', 'g1', '2026-10-23T08:00:00.000Z')
    const badges = wrapper.findAll('[data-testid="conversation-unread"]')
    expect(badges).toHaveLength(1)
    expect(badges[0]!.text()).toContain('1 条未读')
    wrapper.unmount()
  })

  it('does not mark read on the bare list or while the page is hidden; marks once visible again', async () => {
    const bare = await mountAt('/c/chats')
    expect(workbenchApi.markConversationTargetRead).not.toHaveBeenCalled()
    bare.wrapper.unmount()

    setVisibility('hidden')
    const { wrapper } = await mountAt('/c/chats/agent/a1')
    expect(workbenchApi.markConversationTargetRead).not.toHaveBeenCalled()
    setVisibility('visible')
    await flushPromises()
    expect(workbenchApi.markConversationTargetRead).toHaveBeenCalledWith('agent', 'a1', '2026-10-23T07:00:00.000Z')
    wrapper.unmount()
  })

  it('refreshes the list when the page becomes visible and every minute while visible', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { wrapper } = await mountAt('/c/chats')
    expect(workbenchApi.listConversationTargets).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    await flushPromises()
    expect(workbenchApi.listConversationTargets).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(workbenchApi.listConversationTargets).toHaveBeenCalledTimes(3)
    setVisibility('hidden')
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(workbenchApi.listConversationTargets).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })
})

describe('CollabChatsView: 从 Skill 广场选用 Skill（MODE-E2E-18）', () => {
  const agent = { id: 'assistant', name: '通用助手', description: '', welcomeMessage: '', version: '1.0.0', examplePrompts: [] }
  beforeEach(() => {
    vi.mocked(workbenchApi.listConversationTargets).mockReset().mockResolvedValue({ items: [], nextCursor: null })
    vi.mocked(workbenchApi.getAgents).mockReset().mockResolvedValue([agent, { ...agent, id: 'other', name: '其他同事' }])
    vi.mocked(workbenchApi.getSkills).mockReset().mockResolvedValue([{ id: 'skill-report', reference: 'skill-report@1.0.0', name: '区域汇总', version: '1.0.0', category: '文件', description: '', owner: '', testPrompt: '', updatedAt: '' }])
  })

  it('opens the first visible AI colleague (the platform assistant) with the Skill kept in the address', async () => {
    const { wrapper, router } = await mountAt('/c/chats?skill=skill-report')
    expect(router.currentRoute.value.name).toBe('collab-agent-chat')
    expect(router.currentRoute.value.params.agentId).toBe('assistant')
    expect(router.currentRoute.value.query.skill).toBe('skill-report@1.0.0')
    expect(wrapper.findComponent({ name: 'CollabAgentChat' }).props('skillId')).toBe('skill-report@1.0.0')
    wrapper.unmount()
  })

  it('removes the Skill from the address when the chat clears it', async () => {
    const { wrapper, router } = await mountAt('/c/chats/agent/assistant?skill=skill-report')
    wrapper.findComponent({ name: 'CollabAgentChat' }).vm.$emit('skill-cleared')
    await flushPromises()
    expect(router.currentRoute.value.query.skill).toBeUndefined()
    expect(router.currentRoute.value.params.agentId).toBe('assistant')
    wrapper.unmount()
  })

  it('follows the session to the AI colleague the server picked', async () => {
    const { wrapper, router } = await mountAt('/c/chats/agent/assistant?skill=skill-report')
    wrapper.findComponent({ name: 'CollabAgentChat' }).vm.$emit('open-agent', 'other', 's-skill')
    await flushPromises()
    expect(router.currentRoute.value.params.agentId).toBe('other')
    expect(router.currentRoute.value.query).toEqual({ session: 's-skill' })
    wrapper.unmount()
  })

  it('loads the AI colleague list once when arriving with a Skill', async () => {
    const { wrapper } = await mountAt('/c/chats?skill=skill-report')
    expect(workbenchApi.getAgents).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('explains instead of showing a blank page when no AI colleague is available', async () => {
    vi.mocked(workbenchApi.getAgents).mockResolvedValue([])
    const { wrapper, router } = await mountAt('/c/chats?skill=skill-report')
    expect(router.currentRoute.value.name).toBe('collab-chats')
    expect(router.currentRoute.value.query.skill).toBeUndefined()
    expect(wrapper.text()).toContain('当前没有可用的 AI 同事，无法用这个 Skill 发起对话')
    wrapper.unmount()
  })
})

describe('CollabChatsView: 对话删除（CD-S2）', () => {
  beforeEach(() => {
    vi.mocked(workbenchApi.listConversationTargets).mockReset().mockResolvedValue({ items: structuredClone(targets), nextCursor: null })
    vi.mocked(workbenchApi.markConversationTargetRead).mockReset().mockResolvedValue({ type: 'group', id: 'g1', lastReadAt: '' })
    vi.mocked(workbenchApi.getAgents).mockReset().mockResolvedValue([])
    vi.mocked(workbenchApi.removeAgentConversations).mockReset().mockResolvedValue({ agentId: 'a1', archivedCount: 2 })
    vi.mocked(workbenchApi.setGroupHidden).mockReset().mockImplementation(async (workspaceId, hidden) => ({ workspaceId, hidden }))
    messageBox.confirm.mockReset().mockResolvedValue('confirm')
  })

  function remove(wrapper: Awaited<ReturnType<typeof mountAt>>['wrapper'], target: ConversationTarget) {
    wrapper.findComponent(CollabTargetList).vm.$emit('remove', target)
    return flushPromises()
  }

  it('deletes all chats with an AI colleague, closing it when it is open', async () => {
    const { wrapper, router } = await mountAt('/c/chats/agent/a1')
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValue({ items: [structuredClone(targets[0]!)], nextCursor: null })
    await remove(wrapper, targets[1]!)
    expect(messageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('与它的全部对话都会删除'), '删除与“库存助手”的全部对话？', expect.objectContaining({ confirmButtonText: '删除' }))
    expect(workbenchApi.removeAgentConversations).toHaveBeenCalledWith('a1')
    expect(router.currentRoute.value.name).toBe('collab-chats')
    expect(wrapper.findAll('.collab-target-row')).toHaveLength(1)
    wrapper.unmount()
  })

  it('removes a group only from the list and does not bring it back while leaving it', async () => {
    const { wrapper, router } = await mountAt('/c/chats/group/g1')
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValue({ items: [structuredClone(targets[1]!)], nextCursor: null })
    await remove(wrapper, targets[0]!)
    expect(messageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('你仍是群成员'), '从对话列表移除“采购群”？', expect.objectContaining({ confirmButtonText: '移除' }))
    expect(workbenchApi.setGroupHidden).toHaveBeenCalledWith('g1', true)
    expect(workbenchApi.setGroupHidden).not.toHaveBeenCalledWith('g1', false)
    expect(router.currentRoute.value.name).toBe('collab-chats')
    wrapper.unmount()
  })

  it('does nothing when the deletion is not confirmed', async () => {
    messageBox.confirm.mockRejectedValue('cancel')
    const { wrapper } = await mountAt('/c/chats')
    await remove(wrapper, targets[1]!)
    expect(workbenchApi.removeAgentConversations).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('brings a removed group back to the list when it is opened', async () => {
    const { wrapper } = await mountAt('/c/chats/group/g-hidden')
    expect(workbenchApi.setGroupHidden).toHaveBeenCalledWith('g-hidden', false)
    expect(workbenchApi.setGroupHidden).not.toHaveBeenCalledWith('g1', false)
    wrapper.unmount()
  })

  it('keeps the open chat when the deletion fails', async () => {
    vi.mocked(workbenchApi.removeAgentConversations).mockRejectedValue(new Error('有一段对话还在运行，请先停止'))
    const { wrapper, router } = await mountAt('/c/chats/agent/a1')
    await remove(wrapper, targets[1]!)
    expect(router.currentRoute.value.name).toBe('collab-agent-chat')
    wrapper.unmount()
  })

  it('checks an opened group against the list again once the search is cleared', async () => {
    const { wrapper, router } = await mountAt('/c/chats')
    const { useCollabConversationStore } = await import('@/stores/collab-conversations')
    const store = useCollabConversationStore()
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValue({ items: [], nextCursor: null })
    await store.load('采购')
    await router.push('/c/chats/group/g-hidden')
    await flushPromises()
    expect(workbenchApi.setGroupHidden).not.toHaveBeenCalled()
    await store.load('')
    await flushPromises()
    expect(workbenchApi.setGroupHidden).toHaveBeenCalledWith('g-hidden', false)
    wrapper.unmount()
  })

  it('greys out deleting an AI colleague that has a run in progress', async () => {
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValue({
      items: [structuredClone(targets[0]!), { ...structuredClone(targets[1]!), hasActiveRun: true }], nextCursor: null,
    })
    const { wrapper } = await mountAt('/c/chats')
    const menus = wrapper.findAllComponents(DeleteMoreMenu)
    expect(menus.map(menu => menu.props('disabled'))).toEqual([false, true])
    expect(menus[1]!.props('label')).toBe('更多：库存助手')
    // 运行结束后列表可能还标着运行中：打开“⋯”时只按名称核对这一行。
    const list = vi.mocked(workbenchApi.listConversationTargets)
    list.mockClear().mockResolvedValue({ items: [structuredClone(targets[1]!)], nextCursor: null })
    menus[0]!.findComponent(ElDropdown).vm.$emit('visible-change', true)
    await flushPromises()
    expect(list).not.toHaveBeenCalled()
    menus[1]!.findComponent(ElDropdown).vm.$emit('visible-change', true)
    await flushPromises()
    expect(list).toHaveBeenCalledWith({ query: '库存助手' })
    expect(wrapper.findAllComponents(DeleteMoreMenu).map(menu => menu.props('disabled'))).toEqual([false, false])
    expect(wrapper.findAll('.collab-target-row')).toHaveLength(2)
    wrapper.unmount()
  })
})
