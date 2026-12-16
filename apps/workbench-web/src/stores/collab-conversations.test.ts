import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { ConversationTarget } from '@/types/domain'
import { useCollabConversationStore } from './collab-conversations'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listConversationTargets: vi.fn(),
    markConversationTargetRead: vi.fn(),
  },
}))

function target(overrides: Partial<ConversationTarget>): ConversationTarget {
  return {
    type: 'group', id: 'g1', name: '采购群', description: '', avatarNames: [], available: true,
    lastActiveAt: '2026-10-23T08:00:00.000Z', unreadCount: 0, muted: false,
    lastMessage: { role: 'user', authorName: '周航', text: '收到', sentAt: '2026-10-23T08:00:00.000Z' },
    ...overrides,
  }
}

describe('collab conversations store: 已读（S5e）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(workbenchApi.markConversationTargetRead).mockReset().mockResolvedValue({ type: 'group', id: 'g1', lastReadAt: '' })
    vi.mocked(workbenchApi.listConversationTargets).mockReset().mockImplementation(async () => ({
      items: [target({ unreadCount: 2 }), target({ type: 'agent', id: 'a1', unreadCount: 0 })],
      nextCursor: null,
    }))
  })

  it('marks read up to the last listed message and clears the count locally', async () => {
    const store = useCollabConversationStore()
    await store.load()
    await store.markRead('group', 'g1')
    expect(workbenchApi.markConversationTargetRead).toHaveBeenCalledWith('group', 'g1', '2026-10-23T08:00:00.000Z')
    expect(store.targets[0]!.unreadCount).toBe(0)
  })

  it('skips targets without unread messages or not in the list', async () => {
    const store = useCollabConversationStore()
    await store.load()
    await store.markRead('agent', 'a1')
    await store.markRead('group', 'missing')
    expect(workbenchApi.markConversationTargetRead).not.toHaveBeenCalled()
  })

  it('swallows a failed write; the next refresh shows the unread count again', async () => {
    vi.mocked(workbenchApi.markConversationTargetRead).mockRejectedValue(new Error('offline'))
    const store = useCollabConversationStore()
    await store.load()
    await expect(store.markRead('group', 'g1')).resolves.toBeUndefined()
    await store.refresh()
    expect(store.targets[0]!.unreadCount).toBe(2)
  })
})

describe('collab conversations store: 核对 AI 同事是否仍在运行（对话删除）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(workbenchApi.listConversationTargets).mockReset()
  })

  async function loaded() {
    const store = useCollabConversationStore()
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValueOnce({
      items: [target({}), target({ type: 'agent', id: 'a1', name: '库存助手', hasActiveRun: true })],
      nextCursor: 'page-2',
    })
    await store.load()
    return store
  }

  it('updates only that row and keeps the loaded pages', async () => {
    const store = await loaded()
    vi.mocked(workbenchApi.listConversationTargets).mockResolvedValueOnce({ items: [target({ type: 'agent', id: 'a1', name: '库存助手', hasActiveRun: false })], nextCursor: null })
    await store.recheckActiveRun('a1', 0)
    expect(workbenchApi.listConversationTargets).toHaveBeenLastCalledWith({ query: '库存助手' })
    expect(store.targets.map(item => [item.id, item.hasActiveRun])).toEqual([['g1', undefined], ['a1', false]])
    expect(store.nextCursor).toBe('page-2')
  })

  it('checks once more when the run still shows as active', async () => {
    const store = await loaded()
    vi.mocked(workbenchApi.listConversationTargets)
      .mockResolvedValueOnce({ items: [target({ type: 'agent', id: 'a1', name: '库存助手', hasActiveRun: true })], nextCursor: null })
      .mockResolvedValueOnce({ items: [target({ type: 'agent', id: 'a1', name: '库存助手', hasActiveRun: false })], nextCursor: null })
    await store.recheckActiveRun('a1', 0)
    expect(workbenchApi.listConversationTargets).toHaveBeenCalledTimes(3)
    expect(store.targets[1]!.hasActiveRun).toBe(false)
  })

  it('leaves the list and its error state alone when the check fails', async () => {
    const store = await loaded()
    vi.mocked(workbenchApi.listConversationTargets).mockRejectedValueOnce(new Error('网络失败'))
    await store.recheckActiveRun('a1', 0)
    expect(store.error).toBe('')
    expect(store.targets[1]!.hasActiveRun).toBe(true)
  })
})
