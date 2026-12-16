/**
 * 3-T8（TW-08 前端）群信息“最近动态”的回归锚点：切换空间后晚到的旧响应、挂载期重复请求、
 * 以及越界响应体导致整页渲染失败。竞态用例
 * 需要**可响应式**地切换路由（`route.params.id`），因此本文件自带一份 reactive 的
 * vue-router mock（`WorkspaceDetailView.test.ts` 用的是普通对象，切不了空间）。
 */
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type { Workspace, WorkspaceActivityItem, WorkspaceActivityPage } from '@/types/domain'
import WorkspaceDetailView from './WorkspaceDetailView.vue'

const holders = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn() },
  route: null as unknown as { query: Record<string, unknown>; params: Record<string, unknown> },
}))

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue')
  holders.route = reactive({ query: {} as Record<string, unknown>, params: { id: 'ws-team-1' } })
  const { defineComponent, h } = await import('vue')
  const RouterLink = defineComponent({
    props: { to: { type: [String, Object], required: true } },
    setup(props, { slots }) {
      return () => h('a', { href: String(props.to) }, slots.default?.())
    },
  })
  const RouterView = defineComponent({ setup: () => () => h('div') })
  return { useRouter: () => holders.router, useRoute: () => holders.route, RouterLink, RouterView }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function ws(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: `空间 ${id}`,
    description: 'x',
    type: 'team',
    memberCount: 2,
    sessionCount: 0,
    artifactCount: 0,
    updatedAt: '2026-09-10T00:00:00.000Z',
    owner: '林岚',
    members: ['林岚', '周航'],
    files: [],
    status: 'active',
    archivedAt: null,
    ...overrides,
  }
}

function item(id: string, overrides: Partial<WorkspaceActivityItem> = {}): WorkspaceActivityItem {
  return {
    id,
    kind: 'workspace_archived',
    actorUserId: 'u-1',
    actorDisplayName: id,
    objectType: 'workspace',
    objectId: 'obj',
    safeMetadata: {},
    occurredAt: '2026-09-10T08:00:00.000Z',
    ...overrides,
  }
}

function page(workspaceId: string, items: WorkspaceActivityItem[], nextCursor: string | null = null): WorkspaceActivityPage {
  return { workspaceId, items, nextCursor }
}

const mounted: Array<{ unmount: () => void }> = []
const renderErrors: unknown[] = []

async function mountWith(
  workspaces: Workspace[],
  routeId?: string,
  options: { refresh?: (store: ReturnType<typeof useContentStore>) => void | Promise<void> } = {},
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const contentStore = useContentStore(pinia)
  contentStore.workspaces.splice(0, contentStore.workspaces.length, ...workspaces)
  // 页面挂载走 sync()：转到被替身的 refresh()，保持原有请求计数口径。
  vi.spyOn(contentStore, 'sync').mockImplementation(() => contentStore.refresh())
  vi.spyOn(contentStore, 'refresh').mockImplementation(async () => {
    await options.refresh?.(contentStore)
  })
  const authStore = useAuthStore(pinia)
  vi.spyOn(authStore, 'user', 'get').mockReturnValue({
    id: 'u-current',
    name: '周航',
    title: '计划经理',
    department: '计划部',
    avatarText: '周',
    role: 'employee',
  } as never)
  holders.route.params.id = routeId ?? workspaces[0]!.id
  // 群信息在群组页默认收起，这里打开以覆盖右栏内容。
  const wrapper = mount(WorkspaceDetailView, {
    props: { infoOpen: true },
    global: {
      plugins: [pinia, ElementPlus],
      config: { errorHandler: (error: unknown) => { renderErrors.push(error) } },
    },
  })
  mounted.push(wrapper)
  await flushPromises()
  return { wrapper, contentStore }
}

const panelRows = (wrapper: { findAll: (selector: string) => Array<{ text: () => string }> }) =>
  wrapper.findAll('[data-testid="group-info-activity"]').map(node => node.text()).join(' | ')

beforeEach(() => {
  holders.route.params.id = 'ws-team-1'
  holders.route.query = {}
  holders.router.push.mockReset()
  holders.router.replace.mockReset()
  renderErrors.splice(0, renderErrors.length)
  vi.spyOn(workbenchApi, 'listWorkspaceAgentMembers').mockResolvedValue([])
  vi.spyOn(workbenchApi, 'listWorkspaceMembers').mockResolvedValue({ items: [], currentUserRole: 'owner' })
  vi.spyOn(workbenchApi, 'listWorkspaceSessions').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(workbenchApi, 'listWorkspaceActivity').mockResolvedValue(page('ws-team-1', []))
  vi.spyOn(workbenchApi, 'getWorkspaceNotifications')
  vi.spyOn(workbenchApi, 'getProjectBrief').mockResolvedValue(null)
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) {
    try { wrapper.unmount() } catch { /* ignore */ }
  }
  document.body.innerHTML = ''
})

describe('3-T8 竞态：晚到的旧响应不得写进当前空间（评审 P1-2）', () => {
  it('切换空间后，旧空间的摘要响应必须被丢弃', async () => {
    const stale = deferred<WorkspaceActivityPage>()
    vi.mocked(workbenchApi.listWorkspaceActivity).mockImplementation(async (id: string, input: { limit?: number } = {}) => {
      if (id === 'ws-team-1' && input.limit === 3) return stale.promise
      return page(id, [item(`FRESH-${id}`)])
    })
    const { wrapper } = await mountWith([ws('ws-team-1'), ws('ws-team-2')], 'ws-team-1')
    // ws-team-1 的摘要仍在途中，此时切到 ws-team-2。
    holders.route.params.id = 'ws-team-2'
    await flushPromises()
    expect(panelRows(wrapper)).toContain('FRESH-ws-team-2')

    stale.resolve(page('ws-team-1', [item('STALE-ws-team-1')]))
    await flushPromises()
    expect(panelRows(wrapper)).not.toContain('STALE-ws-team-1')
  })
})

describe('3-T8 挂载期请求去重（规格评审 F1）', () => {
  it('挂载时 refresh 用同 id 的新对象替换 store，不得重复请求摘要；群信息不再请求提醒状态', async () => {
    // 真实路径：从空间列表进入详情时 store 已由壳层 load() 填充，本组件的 onMounted
    // 再 refresh 一次会换掉数组里的对象，immediate watcher 因此第二次触发。
    const { wrapper } = await mountWith([ws('ws-team-1')], 'ws-team-1', {
      refresh: (store) => {
        store.workspaces.splice(0, store.workspaces.length, ws('ws-team-1'))
      },
    })
    expect(wrapper.find('[data-testid="collab-group-info"]').exists()).toBe(true)

    const summaryCalls = vi.mocked(workbenchApi.listWorkspaceActivity).mock.calls
      .filter(call => (call[1] as { limit?: number } | undefined)?.limit === 3)
    expect(summaryCalls).toHaveLength(1)
    expect(vi.mocked(workbenchApi.getWorkspaceNotifications)).not.toHaveBeenCalled()
    expect(vi.mocked(workbenchApi.listWorkspaceAgentMembers).mock.calls).toHaveLength(1)
  })

  it('切到另一个空间时仍会加载新空间，且只加载一次', async () => {
    const { wrapper } = await mountWith([ws('ws-team-1'), ws('ws-team-2')], 'ws-team-1')
    expect(wrapper.find('[data-testid="collab-group-info"]').exists()).toBe(true)
    vi.mocked(workbenchApi.listWorkspaceActivity).mockClear()

    holders.route.params.id = 'ws-team-2'
    await flushPromises()

    const summary = vi.mocked(workbenchApi.listWorkspaceActivity).mock.calls
      .filter(call => (call[1] as { limit?: number } | undefined)?.limit === 3)
    expect(summary.map(call => call[0])).toEqual(['ws-team-2'])
  })
})

describe('3-T8 越界响应', () => {
  it('摘要 items 越界（非数组）时不得抛错，群信息其余部分照常显示', async () => {
    vi.mocked(workbenchApi.listWorkspaceActivity).mockResolvedValue({
      workspaceId: 'ws-team-1',
      items: 'nope' as unknown as WorkspaceActivityItem[],
      nextCursor: null,
    })
    const { wrapper } = await mountWith([ws('ws-team-1')], 'ws-team-1')
    expect(renderErrors).toEqual([])
    expect(wrapper.findAll('[data-testid="group-info-activity"]')).toHaveLength(0)
    expect(wrapper.find('[data-testid="panel-employee-section"]').exists()).toBe(true)
  })
})
