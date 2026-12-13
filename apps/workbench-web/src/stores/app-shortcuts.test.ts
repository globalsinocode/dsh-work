import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import type { AppShortcutItem } from '@/types/domain'
import { useAppShortcutsStore } from './app-shortcuts'

vi.mock('@/api/client', () => ({
  workbenchApi: {
    listAppShortcuts: vi.fn(),
    deleteAppShortcut: vi.fn(),
  },
}))

function shortcut(id: string, appKey = id, name = `应用 ${id}`): AppShortcutItem {
  return {
    id,
    appKey,
    name,
    url: `https://ferry.example.com/apps/${appKey}`,
    description: `${name}的简短说明`,
    sourceSessionId: 'session-1',
    sourceRunId: 'run-1',
    createdAt: '2026-12-13T08:00:00.000Z',
    updatedAt: '2026-12-13T09:00:00.000Z',
  }
}

describe('useAppShortcutsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('deduplicates concurrent ensureLoaded calls and updates hasItems', async () => {
    let resolveList!: (value: { items: AppShortcutItem[] }) => void
    vi.mocked(workbenchApi.listAppShortcuts).mockImplementation(
      () => new Promise(resolve => { resolveList = resolve }),
    )

    const store = useAppShortcutsStore()
    expect(store.loaded).toBe(false)
    expect(store.hasItems).toBe(false)

    const first = store.ensureLoaded()
    const second = store.load()
    expect(workbenchApi.listAppShortcuts).toHaveBeenCalledTimes(1)

    resolveList({ items: [shortcut('s1', 'team-signup', '团建报名')] })
    await Promise.all([first, second])

    expect(store.loaded).toBe(true)
    expect(store.hasItems).toBe(true)
    expect(store.items).toHaveLength(1)

    // 已加载后 load() 不重复请求
    await store.load()
    expect(workbenchApi.listAppShortcuts).toHaveBeenCalledTimes(1)
  })

  it('removes an item and flips hasItems to false when empty', async () => {
    vi.mocked(workbenchApi.listAppShortcuts).mockResolvedValue({
      items: [shortcut('s1', 'team-signup', '团建报名')],
    })
    vi.mocked(workbenchApi.deleteAppShortcut).mockResolvedValue({ removed: true, id: 's1' })

    const store = useAppShortcutsStore()
    await store.load()
    expect(store.hasItems).toBe(true)

    await store.remove('s1')
    expect(workbenchApi.deleteAppShortcut).toHaveBeenCalledWith('s1')
    expect(store.items).toEqual([])
    expect(store.hasItems).toBe(false)
  })

  it('preserves existing items when a background refresh fails', async () => {
    vi.mocked(workbenchApi.listAppShortcuts)
      .mockResolvedValueOnce({ items: [shortcut('s1', 'team-signup', '团建报名')] })
      .mockRejectedValueOnce(new Error('服务暂不可用'))

    const store = useAppShortcutsStore()
    await store.load()
    await store.refresh()

    expect(store.items).toHaveLength(1)
    expect(store.error).toBe('服务暂不可用')
  })

  it('ignores stale responses after reset()', async () => {
    let resolveList!: (value: { items: AppShortcutItem[] }) => void
    vi.mocked(workbenchApi.listAppShortcuts).mockImplementation(
      () => new Promise(resolve => { resolveList = resolve }),
    )

    const store = useAppShortcutsStore()
    const pending = store.refresh()
    store.reset()
    resolveList({ items: [shortcut('s1')] })
    await pending

    expect(store.items).toEqual([])
    expect(store.loaded).toBe(false)
  })
})
