import ElementPlus, { ElMessage, ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { useTaskStore } from '@/stores/tasks'
import { WorkbenchApiError } from '@/api/client'
import { notifyActionFailure } from '@/utils/feedback'
import { saveBlobAsFile } from '@/utils/save-file'
import type { AutoReplyPrompt, GroupQuestion, GroupRecommendation, TaskRun, TimelineAutoReply, WorkspaceFile, WorkspaceTimelineItem } from '@/types/domain'
import TaskComposer from '@/components/TaskComposer.vue'
import CollabGroupTimeline from './CollabGroupTimeline.vue'
import ConversationMessageItem from '@/components/conversation/ConversationMessageItem.vue'

const router = vi.hoisted(() => ({ push: vi.fn() }))
const api = vi.hoisted(() => ({
  getWorkspaceTimeline: vi.fn(),
  createSession: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
  runEventsUrl: vi.fn((id: string) => `/runs/${id}/events`),
  answerAgentQuestion: vi.fn(),
  handOffRecommendation: vi.fn(),
  askAutoReplyHelper: vi.fn(),
  previewKnowledgeDocument: vi.fn(),
  downloadKnowledgeDocument: vi.fn(),
  listConversationTargets: vi.fn(),
  workspaceSessionEventsUrl: vi.fn((id: string) => `/events/${id}`),
}))
vi.mock('vue-router', () => ({ useRouter: () => router }))
vi.mock('@/api/client', () => ({
  workbenchApi: api,
  WorkbenchApiError: class extends Error { constructor(readonly code: string) { super(code) } },
}))
vi.mock('@/utils/save-file', () => ({ saveBlobAsFile: vi.fn() }))
vi.mock('@/utils/feedback', () => ({ notifyActionFailure: vi.fn() }))

class FakeEventSource {
  addEventListener() {}
  close() {}
}

enableAutoUnmount(afterEach)

const items: WorkspaceTimelineItem[] = [
  { kind: 'task', id: 'tc:t1', at: '2026-10-08T00:00:00Z', event: 'created', actorName: '林岚', viaAgentName: null, task: { id: 't1', title: '库存周报', status: 'in_progress', assigneeType: 'agent', assigneeName: '库存助手', schedule: { kind: 'manual', timezone: 'Asia/Shanghai' } as never, removed: false }, run: null, note: null },
  { kind: 'task', id: 'tc:via', at: '2026-10-07T12:00:00Z', event: 'created', actorName: '林岚', viaAgentName: 'dsh-work Assistant', task: { id: 't-via', title: '经助手分配的周报', status: 'todo', assigneeType: 'employee', assigneeName: '周衡', schedule: null, removed: false }, run: null, note: null },
  { kind: 'task', id: 'tr:r9', at: '2026-10-07T00:00:00Z', event: 'run_finished', actorName: '林岚', viaAgentName: null, task: { id: 't1', title: '库存周报', status: 'in_progress', assigneeType: 'agent', assigneeName: '库存助手', schedule: null, removed: false }, run: { id: 'r9', status: 'succeeded', scheduled: true, quiet: true, summary: '无变化' }, note: null },
  { kind: 'message', id: 'm:2', at: '2026-10-06T00:00:00Z', sessionId: 's-new', sessionTitle: '第二段', role: 'user', content: '新话题', senderId: 'U1', senderName: '林岚', agentName: null, runId: null, runRequesterName: null },
  { kind: 'run', id: 'r:r1', at: '2026-10-05T00:01:00Z', sessionId: 's-old', sessionTitle: '第一段', runId: 'r1', status: 'succeeded', requesterName: '周航', agentName: '库存助手', stoppedByName: null },
  { kind: 'message', id: 'm:1', at: '2026-10-05T00:00:00Z', sessionId: 's-old', sessionTitle: '第一段', role: 'user', content: '大家看看', senderId: 'U2', senderName: '周航', agentName: null, runId: null, runRequesterName: null },
  { kind: 'system', id: 'w:ws', at: '2026-10-01T00:00:00Z', activityKind: 'workspace_created', actorName: '林岚', safeMetadata: {} },
]

const props = {
  workspaceId: 'ws-1',
  canWrite: true,
  archived: false,
  mentionOptions: [{ id: 'wam-1', name: '库存助手' }],
  colleagueOptions: [] as Array<{ id: string; name: string; kind: 'member' }>,
  pendingFile: null as WorkspaceFile | null,
}

async function mountTimeline(overrides: Partial<typeof props> = {}) {
  const wrapper = mount(CollabGroupTimeline, { props: { ...props, ...overrides }, global: { plugins: [ElementPlus] }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function submit(wrapper: Awaited<ReturnType<typeof mountTimeline>>, prompt: string, mentions: string[] = [], files: File[] = []) {
  const confirm = vi.fn()
  wrapper.findComponent(TaskComposer).vm.$emit('submit', { prompt, files, workspaceId: 'ws-1', mentions, confirm })
  await flushPromises()
  return confirm
}

function topicMessage(id: string, sessionId: string, sessionTitle: string, content: string, at: string): WorkspaceTimelineItem {
  return {
    kind: 'message', id, at, sessionId, sessionTitle, role: 'user', content, senderId: 'U2', senderName: '周航',
    agentName: null, runId: null, runRequesterName: null, mentionedUserIds: [],
  }
}

function systemRecord(id: string, activityKind: string, subjectName: string | null, at: string): WorkspaceTimelineItem {
  return { kind: 'system', id, at, activityKind, actorId: 'U1', actorName: '林岚', subjectName, safeMetadata: {} }
}

describe('CollabGroupTimeline (S5d 群聊)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('EventSource', FakeEventSource)
    Object.values(api).forEach(fn => 'mockReset' in fn && fn.mockReset())
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items, nextCursor: null })
    api.listConversationTargets.mockResolvedValue({ items: [], nextCursor: null })
    api.workspaceSessionEventsUrl.mockImplementation((id: string) => `/events/${id}`)
    api.runEventsUrl.mockImplementation((id: string) => `/runs/${id}/events`)
    router.push.mockReset()
    vi.spyOn(useAuthStore(), 'user', 'get').mockReturnValue({ id: 'U1', name: '林岚', title: '', department: '', avatarText: '林', role: 'employee'})
    Element.prototype.scrollTo = vi.fn()
  })

  it('shows discussions oldest first with topic dividers, task cards and system records', async () => {
    const wrapper = await mountTimeline()
    const dividers = wrapper.findAll('.collab-group-timeline__divider').map(item => item.text())
    expect(dividers[0]).toContain('第一段 ·')
    expect(dividers[1]).toContain('第二段 ·')
    expect(wrapper.get('[data-testid="group-system-record"]').text()).toContain('林岚 创建了群组')
    // 没有回复的已结束执行以 Agent 条目出现，不再是问题与回复之间的执行记录。
    const entry = wrapper.get('[data-testid="group-run-entry"]')
    expect(entry.text()).toContain('库存助手')
    expect(entry.text()).not.toContain('发起')
    expect(entry.text()).toContain('执行已结束，没有生成回复')
    const cards = wrapper.findAll('[data-testid="group-task-card"]')
    expect(cards).toHaveLength(3)
    expect(cards[0]!.text()).toContain('定时执行无变化（展开）')
    expect(cards[1]!.text()).toContain('林岚 创建了任务')
    expect(cards[1]!.get('.collab-task-card__via').text()).toBe('经 dsh-work Assistant')
    expect(cards[1]!.text()).toContain('经助手分配的周报')
    expect(cards[2]!.text()).toContain('林岚 创建了任务')
    expect(cards[2]!.text()).toContain('执行规则 · 手动')
  })

  it('SM1：连续的建群、添加成员与 Agent 合为一行，点开看逐条；其他系统消息各占一行', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 8, 11 + minute)).toISOString()
    const system = (id: string, activityKind: string, subjectName: string | null, minute: number): WorkspaceTimelineItem => ({
      kind: 'system', id, at: at(minute), activityKind, actorId: 'U1', actorName: '林岚', subjectName, safeMetadata: {},
    })
    // 接口新到旧。
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', nextCursor: null, items: [
      system('a:removed', 'member_removed', '林夕', 20),
      system('a:agent-2', 'agent_member_added', '风险分析助手', 1),
      system('a:agent-1', 'agent_member_added', '群助手', 1),
      system('a:member-2', 'member_added', '林夕', 0),
      system('a:member-1', 'member_added', '周航', 0),
      system('w:ws', 'workspace_created', null, 0),
    ] })
    const wrapper = await mountTimeline()

    const records = wrapper.findAll('[data-testid="group-system-record"]')
    expect(records).toHaveLength(2)
    const toggle = records[0]!.get('button')
    expect(toggle.text()).toContain('林岚 创建了群组，添加了 周航、林夕 和 群助手 等 2 个 Agent ·')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(records[0]!.find('li').exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const entries = records[0]!.findAll('li').map(item => item.text())
    expect(entries).toHaveLength(5)
    expect(entries[0]).toContain('林岚 创建了群组')
    expect(entries[1]).toContain('林岚 添加了 周航')
    expect(entries[3]).toContain('林岚 添加了 Agent 群助手')
    expect(records[0]!.get('ul').attributes('id')).toBe(toggle.attributes('aria-controls'))

    await toggle.trigger('click')
    expect(records[0]!.find('li').exists()).toBe(false)

    expect(records[1]!.find('button').exists()).toBe(false)
    expect(records[1]!.text()).toContain('林岚 移除了 林夕')
  })

  it('SM5：第一段话题的名称就是首条消息（含超过 40 字截断）时不插入分隔，跳转锚点挂在这条消息上；改过名的话题照常分隔', async () => {
    const long = '请把华东区本月所有延期订单按风险高低排好，给出每一单的跟进负责人和预计交付时间，并在周五前同步给大家。'
    expect(long.length).toBeGreaterThan(40)
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', nextCursor: null, items: [
      topicMessage('m:2', 's-b', '改名后的话题', '你好', '2026-10-02T00:00:00Z'),
      topicMessage('m:1', 's-a', `${long.slice(0, 40)}…`, `  ${long}\n`, '2026-10-01T00:00:00Z'),
    ] })
    const scrolled: Element[] = []
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this) }
    const wrapper = mount(CollabGroupTimeline, {
      props: { ...props, focusSessionId: 's-a' },
      global: { plugins: [ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    const dividers = wrapper.findAll('.collab-group-timeline__divider')
    expect(dividers.map(item => item.attributes('data-session-id'))).toEqual(['s-b'])
    expect(dividers[0]!.text()).toContain('改名后的话题 ·')
    const anchors = wrapper.findAll('.collab-group-timeline__message[data-session-id]').map(item => item.attributes('data-session-id'))
    expect(anchors).toEqual(['s-a'])
    expect(scrolled.at(-1)?.getAttribute('data-session-id')).toBe('s-a')
  })

  it('SM5：从别的话题换过来时照常插入分隔，即使话题名就是首条消息', async () => {
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', nextCursor: null, items: [
      topicMessage('m:4', 's-a', '大家看看', '我先补充一下', '2026-10-01T10:10:00Z'),
      topicMessage('m:3', 's-b', '下周排产怎么安排', '下周排产怎么安排', '2026-10-01T10:05:00Z'),
      topicMessage('m:2', 's-a', '大家看看', '收到', '2026-10-01T10:01:00Z'),
      topicMessage('m:1', 's-a', '大家看看', '大家看看', '2026-10-01T10:00:00Z'),
    ] })
    const wrapper = await mountTimeline()

    const dividers = wrapper.findAll('.collab-group-timeline__divider')
    expect(dividers.map(item => item.attributes('data-session-id'))).toEqual(['s-b', 's-a'])
    expect(dividers[0]!.text()).toContain('下周排产怎么安排 ·')
    expect(dividers[1]!.text()).toContain('大家看看 ·')
    expect(wrapper.findAll('.collab-group-timeline__message[data-session-id]').map(item => item.attributes('data-session-id'))).toEqual(['s-a'])
  })

  it('SM1：先收拢同一执行新建的任务，原本只隔着任务卡片的系统消息随之合并', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 8, minute)).toISOString()
    const created = (id: string, minute: number): WorkspaceTimelineItem => ({
      kind: 'task', id: `tc:${id}`, at: at(minute), event: 'created', actorName: '林岚', viaAgentName: '群助手', viaRunId: 'run-plan',
      task: { id, title: `任务 ${id}`, status: 'todo', assigneeType: 'employee', assigneeName: '周航', schedule: null, removed: false }, run: null, note: null,
    } as WorkspaceTimelineItem)
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', nextCursor: null, items: [
      systemRecord('a:m2', 'member_added', '林夕', at(4)),
      created('p2', 3),
      systemRecord('a:m1', 'member_added', '周航', at(2)),
      created('p1', 1),
      systemRecord('w:ws', 'workspace_created', null, at(0)),
    ] })
    const wrapper = await mountTimeline()

    expect(wrapper.findAll('[data-testid="group-task-batch-card"]')).toHaveLength(1)
    const records = wrapper.findAll('[data-testid="group-system-record"]').map(item => item.text())
    expect(records).toHaveLength(2)
    expect(records[0]).toContain('林岚 创建了群组 ·')
    expect(records[1]).toContain('林岚 添加了 周航、林夕 ·')
  })

  it('已展开的合并系统消息在加载更早的消息后拆成两行时，只有含原组首的那行展开', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 8, minute)).toISOString()
    api.getWorkspaceTimeline
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: 'older', items: [
        systemRecord('a:agent', 'agent_member_added', '群助手', at(8)),
        systemRecord('a:m2', 'member_added', '林夕', at(6)),
        systemRecord('a:m1', 'member_added', '周航', at(3)),
      ] })
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: null, items: [
        systemRecord('w:ws', 'workspace_created', null, at(0)),
      ] })
    const wrapper = await mountTimeline()
    await wrapper.get('[data-testid="group-system-record"] button').trigger('click')
    expect(wrapper.findAll('[data-testid="group-system-record"] li')).toHaveLength(3)

    await wrapper.get('.thread-earlier').trigger('click')
    await flushPromises()
    const records = wrapper.findAll('[data-testid="group-system-record"]')
    expect(records).toHaveLength(2)
    expect(records[0]!.get('button').text()).toContain('林岚 创建了群组，添加了 周航')
    expect(records[0]!.get('button').attributes('aria-expanded')).toBe('true')
    expect(records[0]!.findAll('li')).toHaveLength(2)
    expect(records[1]!.get('button').attributes('aria-expanded')).toBe('false')
    expect(records[1]!.find('li').exists()).toBe(false)
  })

  it('已展开的合并系统消息在加载更早的消息、组首换成更早的一条之后保持展开', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 8, minute)).toISOString()
    api.getWorkspaceTimeline
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: 'older', items: [
        systemRecord('a:m2', 'member_added', '林夕', at(1)),
        systemRecord('a:m1', 'member_added', '周航', at(0)),
      ] })
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: null, items: [
        systemRecord('w:ws', 'workspace_created', null, at(0)),
      ] })
    const wrapper = await mountTimeline()
    await wrapper.get('[data-testid="group-system-record"] button').trigger('click')
    expect(wrapper.findAll('[data-testid="group-system-record"] li')).toHaveLength(2)

    await wrapper.get('.thread-earlier').trigger('click')
    await flushPromises()
    const record = wrapper.get('[data-testid="group-system-record"]')
    expect(record.get('button').text()).toContain('林岚 创建了群组，添加了 周航、林夕')
    expect(record.get('button').attributes('aria-expanded')).toBe('true')
    expect(record.findAll('li')).toHaveLength(3)
  })

  it('refreshes only on its own group activity and keeps unchanged messages as the same props', async () => {
    const wrapper = await mountTimeline()
    const store = useTaskStore()
    const before = wrapper.findAllComponents(ConversationMessageItem).map(item => item.props('message'))
    expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(1)

    store.workspaceActivity = { ...store.workspaceActivity, 'ws-other': 'updated:1' }
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(1)

    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: structuredClone(items), nextCursor: null })
    store.workspaceActivity = { ...store.workspaceActivity, 'ws-1': 'updated:2' }
    await vi.waitFor(() => expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(2))
    await flushPromises()
    const after = wrapper.findAllComponents(ConversationMessageItem).map(item => item.props('message'))
    expect(after).toHaveLength(before.length)
    after.forEach((message, index) => expect(message).toBe(before[index]))
  })

  it('首次加载失败后，活动流重新连上即重新加载，不停在报错', async () => {
    api.getWorkspaceTimeline.mockRejectedValueOnce(new Error('服务暂时不可用'))
    const wrapper = await mountTimeline()
    expect(wrapper.text()).toContain('服务暂时不可用')
    const store = useTaskStore()
    store.workspaceActivity = { ...store.workspaceActivity, 'ws-1': 'resync:1' }
    await vi.waitFor(() => expect(wrapper.text()).toContain('大家看看'))
    expect(wrapper.text()).not.toContain('服务暂时不可用')
  })

  describe('断线期间新增的超过一页', () => {
    const PAGE = 5
    const name = (index: number) => `第${index}条`
    let total = 0
    /** 按 5 条一页、新到旧返回第 1～total 条。 */
    const serve = (_workspaceId: string, before?: string) => {
      const end = before ? Number(before) - 1 : total
      const start = Math.max(1, end - PAGE + 1)
      const page = Array.from({ length: end - start + 1 }, (_, offset) => end - offset)
        .map(index => topicMessage(`m:${index}`, 's', '讨论', name(index), new Date(Date.UTC(2026, 11, 26, 8, index)).toISOString()))
      return Promise.resolve({ workspaceId: 'ws-1', items: page, nextCursor: start > 1 ? String(start) : null })
    }
    const shown = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) =>
      wrapper.findAllComponents(ConversationMessageItem).map(item => (item.props('message') as { content: string }).content)
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, offset) => name(from + offset))
    const reconnect = async (wrapper: Awaited<ReturnType<typeof mountTimeline>>, request: number) => {
      await wrapper.setProps({ refreshRequest: request })
      await flushPromises()
    }

    beforeEach(() => {
      total = 10
      api.getWorkspaceTimeline.mockImplementation(serve)
    })

    it('往前补到与已有内容相接，中间不缺', async () => {
      const wrapper = await mountTimeline()
      expect(shown(wrapper)).toEqual(range(6, 10))
      total = 23
      await reconnect(wrapper, 1)
      expect(shown(wrapper)).toEqual(range(6, 23))

      // 没有缺口时只取一页。
      const calls = api.getWorkspaceTimeline.mock.calls.length
      total = 24
      await reconnect(wrapper, 2)
      expect(shown(wrapper)).toEqual(range(6, 24))
      expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(calls + 1)
    })

    it('原来最新的一条移到了新一页（任务执行重试后按新时间排序）：仍补齐中间的', async () => {
      const wrapper = await mountTimeline()
      total = 23
      api.getWorkspaceTimeline.mockImplementationOnce(async () => {
        const page = await serve('ws-1')
        const moved = topicMessage('m:10', 's', '讨论', name(10), new Date(Date.UTC(2026, 11, 26, 8, 24)).toISOString())
        return { ...page, items: [moved, ...page.items] }
      })
      await reconnect(wrapper, 1)
      expect(shown(wrapper)).toEqual([...range(6, 9), ...range(11, 23), name(10)])
    })

    it('多到补不齐时只留新内容，不留看不见的缺口', async () => {
      const wrapper = await mountTimeline()
      total = 100
      await reconnect(wrapper, 1)
      expect(shown(wrapper)).toEqual(range(51, 100))
    })

    it('较早发起的重取后返回时，不盖掉较新的内容', async () => {
      const wrapper = await mountTimeline()
      total = 11
      const stale = await serve('ws-1')
      let release!: () => void
      api.getWorkspaceTimeline.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve(stale) }))
      await reconnect(wrapper, 1)
      total = 12
      await reconnect(wrapper, 2)
      release()
      await flushPromises()
      expect(shown(wrapper)).toEqual(range(6, 12))
    })
  })

  it('宿主请求刷新时重取最新一页：新的系统消息出现在底部，停在底部时贴底，上翻阅读时不动', async () => {
    const wrapper = await mountTimeline()
    expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(1)
    const added: WorkspaceTimelineItem = {
      kind: 'system', id: 'a:member-new', at: '2026-10-09T00:00:00Z', activityKind: 'member_added',
      actorId: 'U1', actorName: '林岚', subjectName: '周航', safeMetadata: { userId: 'U2', role: 'member' },
    }
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: [added, ...items], nextCursor: null })
    const scrollTo = vi.mocked(Element.prototype.scrollTo)
    scrollTo.mockClear()

    await wrapper.setProps({ refreshRequest: 1 })
    await flushPromises()
    expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-testid="group-system-record"]').at(-1)!.text()).toMatch(/^林岚 添加了 周航 · /)
    expect(scrollTo).toHaveBeenCalled()

    // 上翻阅读历史时只更新内容，不把人拉回底部。
    Object.defineProperties(wrapper.get('.collab-group-timeline__scroll').element, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, writable: true, value: 200 },
    })
    scrollTo.mockClear()
    await wrapper.setProps({ refreshRequest: 2 })
    await flushPromises()
    expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(3)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('活动流推送的新内容同样：停在底部时跟随，上翻阅读时不动', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const wrapper = await mountTimeline()
      const store = useTaskStore()
      const scrollTo = vi.mocked(Element.prototype.scrollTo)
      const push = async (marker: string) => {
        scrollTo.mockClear()
        store.workspaceActivity = { ...store.workspaceActivity, 'ws-1': marker }
        await flushPromises()
        await vi.advanceTimersByTimeAsync(300)
        await flushPromises()
      }
      await push('updated:1')
      expect(scrollTo).toHaveBeenCalled()
      Object.defineProperties(wrapper.get('.collab-group-timeline__scroll').element, {
        scrollHeight: { configurable: true, value: 2000 },
        clientHeight: { configurable: true, value: 600 },
        scrollTop: { configurable: true, writable: true, value: 200 },
      })
      await push('updated:2')
      expect(api.getWorkspaceTimeline).toHaveBeenCalledTimes(3)
      expect(scrollTo).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('是否贴底以新内容换上的那一刻为准：请求期间上翻的不拉回，首次加载还没完成时不跟随', async () => {
    const page = { workspaceId: 'ws-1', items, nextCursor: null }
    const wrapper = await mountTimeline()
    const scroller = wrapper.get('.collab-group-timeline__scroll').element
    const scrollTo = vi.mocked(Element.prototype.scrollTo)
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, writable: true, value: 1400 },
    })
    let finish: (value: unknown) => void = () => {}
    api.getWorkspaceTimeline.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    scrollTo.mockClear()
    await wrapper.setProps({ refreshRequest: 1 })
    scroller.scrollTop = 200
    finish(page)
    await flushPromises()
    expect(scrollTo).not.toHaveBeenCalled()

    // 从通知打开：首次加载还在骨架屏时活动流先触发了重取，定位完成后它才返回。
    let load: (value: unknown) => void = () => {}
    api.getWorkspaceTimeline
      .mockReturnValueOnce(new Promise(resolve => { load = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const opened = await mountTimeline({ focusMessageId: '1' } as never)
    await opened.setProps({ refreshRequest: 1 })
    load(page)
    await flushPromises()
    expect(opened.get('[data-entry-id="m:1"]').classes()).toContain('is-highlighted')
    Object.defineProperties(opened.get('.collab-group-timeline__scroll').element, {
      scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, writable: true, value: 300 },
    })
    scrollTo.mockClear()
    finish(page)
    await flushPromises()
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('刷新最新一页时，已加载的更早内容里与这一页最后一条同一毫秒的条目不丢', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString()
    const message = (id: string, content: string, minute: number) => topicMessage(id, 's-a', '排产', content, at(minute))
    api.getWorkspaceTimeline
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: 'older', items: [message('m:n1', '第三条', 1), message('m:a', '第二条甲', 0)] })
      .mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: null, items: [message('m:b', '第二条乙', 0), message('m:c', '第一条', -1)] })
    const wrapper = await mountTimeline()
    await wrapper.get('.thread-earlier').trigger('click')
    await flushPromises()
    const contents = () => wrapper.findAllComponents(ConversationMessageItem).map(item => item.props('message').content)
    expect(contents()).toEqual(['第一条', '第二条乙', '第二条甲', '第三条'])

    api.getWorkspaceTimeline.mockResolvedValueOnce({ workspaceId: 'ws-1', nextCursor: 'newest-page-end', items: [
      message('m:n2', '第四条', 2), message('m:n1', '第三条', 1), message('m:a', '第二条甲', 0),
    ] })
    await wrapper.setProps({ refreshRequest: 1 })
    await flushPromises()
    expect(contents()).toEqual(['第一条', '第二条乙', '第二条甲', '第三条', '第四条'])
    // 更早内容都已在列表里：不出现“加载更早的消息”。
    expect(wrapper.find('.thread-earlier').exists()).toBe(false)
  })

  it('输入区高度变化时，停在底部的再贴底，上翻阅读时不动', async () => {
    const wrapper = await mountTimeline({ mentionOptions: [] })
    expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(false)
    const scroller = wrapper.get('.collab-group-timeline__scroll').element
    const scrollTo = vi.mocked(Element.prototype.scrollTo)

    // 加入第一个 Agent：多出预选行。
    scrollTo.mockClear()
    await wrapper.setProps({ mentionOptions: [{ id: 'wam-1', name: '库存助手' }] })
    await flushPromises()
    expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(true)
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'auto' }))
    expect(scrollTo.mock.contexts).toContain(scroller)

    // 上翻阅读历史时归档：只换输入区，不把人拉回底部。
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: { configurable: true, writable: true, value: 200 },
    })
    scrollTo.mockClear()
    await wrapper.setProps({ archived: true, canWrite: false })
    await flushPromises()
    expect(wrapper.find('[data-testid="group-archived-notice"]').exists()).toBe(true)
    expect(scrollTo).not.toHaveBeenCalled()

    // 停在底部时恢复群组：提示换回输入框后再贴底。
    scroller.scrollTop = 1400
    await wrapper.setProps({ archived: false, canWrite: true })
    await flushPromises()
    expect(wrapper.findComponent(TaskComposer).exists()).toBe(true)
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'auto' }))
  })

  it('S6：经 Agent 的改派与编辑卡片列出改动，不显示为完成说明', async () => {
    const via = 'dsh-work Assistant'
    const task = { id: 't-via', title: '核对供应商交期', status: 'in_progress' as const, assigneeType: 'employee' as const, assigneeName: 'roy', schedule: null, removed: false }
    api.getWorkspaceTimeline.mockResolvedValue({
      workspaceId: 'ws-1',
      items: [
        { kind: 'task', id: 'td:e2', at: '2026-10-09T00:01:00Z', event: 'edited', actorName: 'roy', viaAgentName: via, task, run: null, note: null, changes: { dueDate: '2026-10-24', previous: { dueDate: '2026-10-25' } } },
        { kind: 'task', id: 'td:e1', at: '2026-10-09T00:00:00Z', event: 'reassigned', actorName: 'roy', viaAgentName: via, task, run: null, note: null, changes: { from: '周衡', to: 'roy' } },
      ],
      nextCursor: null,
    })
    const wrapper = await mountTimeline()
    const cards = wrapper.findAll('[data-testid="group-task-card"]')
    expect(cards.map(card => card.text()).join('|')).not.toContain('完成说明')
    const reassigned = cards.find(card => card.text().includes('改派了任务'))!
    expect(reassigned.text()).toContain('负责人 周衡 → roy')
    expect(reassigned.get('.collab-task-card__via').text()).toBe(`经 ${via}`)
    expect(cards.find(card => card.text().includes('修改了任务'))!.text()).toContain('截止 2026-10-25 → 2026-10-24')
  })

  it('同一次执行新建的多个任务合为一张汇总卡片，点任务进入任务详情（方案 14.4）', async () => {
    const task = (id: string, title: string) => ({ id, title, status: 'todo' as const, assigneeType: 'employee' as const, assigneeName: '周衡', schedule: null, removed: false })
    const created = (id: string, title: string, at: string) => ({
      kind: 'task' as const, id: `tc:${id}`, at, event: 'created' as const, actorName: '周衡', viaAgentName: '群助手', viaRunId: 'run-plan',
      task: task(id, title), run: null, note: null,
    })
    api.getWorkspaceTimeline.mockResolvedValue({
      workspaceId: 'ws-1',
      items: [
        { kind: 'message', id: 'm:r', at: '2026-10-09T00:02:00Z', sessionId: 's1', sessionTitle: '拆解', role: 'assistant', content: '已新建 2 个任务', senderId: null, senderName: null, agentName: '群助手', runId: 'run-plan', runRequesterName: '周衡' },
        created('p2', '整理渠道数据', '2026-10-09T00:01:00Z'),
        created('p1', '访谈三家经销商', '2026-10-09T00:00:00Z'),
      ],
      nextCursor: null,
    })
    const wrapper = await mountTimeline()
    expect(wrapper.findAll('[data-testid="group-task-card"]')).toHaveLength(0)
    const card = wrapper.get('[data-testid="group-task-batch-card"]')
    expect(card.text()).toContain('周衡 新建了 2 个任务')
    expect(card.get('.collab-task-card__via').text()).toBe('经 群助手')
    const rows = card.findAll('.collab-task-card__batch-row')
    expect(rows.map(row => row.text())).toEqual([expect.stringContaining('访谈三家经销商'), expect.stringContaining('整理渠道数据')])
    await rows[1]!.trigger('click')
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/tasks/p2'))
  })

  it('群助手不算作“只有一个 Agent 时预选”的对象：仍预选唯一的工作 Agent', async () => {
    const wrapper = await mountTimeline({
      mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-plan', name: '群助手' }],
      plannerMemberId: 'wam-plan',
    } as never)
    expect(wrapper.get('[data-testid="group-preset"]').text()).toBe('@库存助手')
    expect(wrapper.find('[aria-label="改为讨论"]').exists()).toBe(true)
  })

  it('“拆解项目”的草稿填进输入框，并通知宿主已填入', async () => {
    const wrapper = await mountTimeline()
    await wrapper.setProps({ draftRequest: { seq: 1, text: '@群助手 按项目目标拆解任务，直接加到任务列表' } })
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('@群助手 按项目目标拆解任务，直接加到任务列表')
    expect(wrapper.emitted('draft-applied')).toHaveLength(1)
  })

  it('opens the task detail and run detail inside the group', async () => {
    const wrapper = await mountTimeline()
    await wrapper.get('[aria-label="打开任务：库存周报"]').trigger('click')
    expect(router.push).toHaveBeenLastCalledWith('/c/chats/group/ws-1/tasks/t1')
    await wrapper.get('[data-testid="group-run-entry"]').get('button').trigger('click')
    expect(router.push).toHaveBeenLastCalledWith('/c/chats/group/ws-1/conversations/r1')
  })

  it('posts a plain message as discussion in the latest topic once the single-agent preset is cancelled', async () => {
    const wrapper = await mountTimeline()
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never)
    const start = vi.spyOn(store, 'startRunWithSessionFiles')
    await wrapper.get('.collab-group-timeline__preset-toggle').trigger('click')
    const confirm = await submit(wrapper, '大家怎么看')
    expect(post).toHaveBeenCalledWith('s-new', '大家怎么看', [], undefined)
    expect(start).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalled()
  })

  it('sends once while a message is pending, without blocking another group', async () => {
    const wrapper = await mountTimeline()
    let done!: () => void
    const start = vi.spyOn(useTaskStore(), 'startRunWithSessionFiles')
      .mockImplementation(() => new Promise((resolve) => { done = () => resolve({ id: 'run-x' } as TaskRun) }))
    vi.spyOn(useTaskStore(), 'subscribe').mockImplementation(() => undefined)
    await submit(wrapper, '分析一下')
    await submit(wrapper, '分析一下')
    expect(start).toHaveBeenCalledTimes(1)
    expect(wrapper.findComponent(TaskComposer).props('submitting')).toBe(true)
    // 换群组会重建组件：其他群组不受影响，回来后仍在发送。
    wrapper.unmount()
    const other = await mountTimeline({ workspaceId: 'ws-2' })
    expect(other.findComponent(TaskComposer).props('submitting')).toBe(false)
    other.unmount()
    const back = await mountTimeline()
    expect(back.findComponent(TaskComposer).props('submitting')).toBe(true)
    done()
    await flushPromises()
    expect(back.findComponent(TaskComposer).props('submitting')).toBe(false)
  })

  it('hands the message to the preselected agent, or the explicitly mentioned one', async () => {
    const wrapper = await mountTimeline({ mentionOptions: [{ id: 'wam-1', name: '库存助手' }] })
    const store = useTaskStore()
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-x' } as TaskRun)
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    await submit(wrapper, '分析一下')
    expect(start).toHaveBeenCalledWith('s-new', { prompt: '分析一下', attachments: [], referencedFileIds: [], workspaceAgentMemberId: 'wam-1', mentionedUserIds: [] })

    const multi = await mountTimeline({ mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-2', name: '排产助手' }] })
    await submit(multi, '@排产助手 排一下', ['wam-2'])
    expect(start).toHaveBeenLastCalledWith('s-new', expect.objectContaining({ workspaceAgentMemberId: 'wam-2' }))
  })

  it('lists colleagues for @ and only reminds them; @Agent with a colleague still runs (D38)', async () => {
    const colleagueOptions = [{ id: 'user:U2', name: '周航', kind: 'member' as const }]
    const wrapper = await mountTimeline({ mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-2', name: '排产助手' }], colleagueOptions })
    expect(wrapper.findComponent(TaskComposer).props('mentionOptions')).toEqual([
      { id: 'wam-1', name: '库存助手', kind: 'agent' },
      { id: 'wam-2', name: '排产助手', kind: 'agent' },
      ...colleagueOptions,
    ])
    expect(wrapper.find('.collab-group-timeline__preset').exists()).toBe(false)
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never)
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-z' } as TaskRun)
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)

    await submit(wrapper, '@周航 看下排期', ['user:U2'])
    expect(post).toHaveBeenLastCalledWith('s-new', '@周航 看下排期', ['U2'], undefined)
    expect(start).not.toHaveBeenCalled()

    await submit(wrapper, '@排产助手 @周航 排一下', ['wam-2', 'user:U2'])
    expect(start).toHaveBeenLastCalledWith('s-new', expect.objectContaining({ workspaceAgentMemberId: 'wam-2', mentionedUserIds: ['U2'] }))
  })

  it('有其他同事的群不预选 Agent：不 @ 就是讨论，@ 了才执行（GC-S1）', async () => {
    const wrapper = await mountTimeline({ colleagueOptions: [{ id: 'user:U2', name: '周航', kind: 'member' }] })
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never)
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-z' } as TaskRun)
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(false)
    expect(wrapper.findComponent(TaskComposer).props('filesRequireMention')).toBe(true)
    await submit(wrapper, '分析一下')
    expect(post).toHaveBeenCalledWith('s-new', '分析一下', [], undefined)
    expect(start).not.toHaveBeenCalled()

    await submit(wrapper, '@库存助手 分析一下', ['wam-1'])
    expect(start).toHaveBeenCalledWith('s-new', expect.objectContaining({ workspaceAgentMemberId: 'wam-1' }))
  })

  it('同事加入后预选消失，剩下自己和一个工作 Agent 时恢复；多个工作 Agent 不预选（GC-S1）', async () => {
    const wrapper = await mountTimeline()
    const preset = () => wrapper.find('[data-testid="group-preset"]')
    expect(preset().text()).toBe('@库存助手')
    await wrapper.setProps({ colleagueOptions: [{ id: 'user:U2', name: '周航', kind: 'member' }] })
    expect(preset().exists()).toBe(false)
    await wrapper.setProps({ colleagueOptions: [] })
    expect(preset().exists()).toBe(true)
    await wrapper.setProps({ mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-2', name: '排产助手' }] })
    expect(preset().exists()).toBe(false)
  })

  it('输入框里 @ 了两个 Agent 时，提示代替预选标签并禁止发送（GC-S1）', async () => {
    const wrapper = await mountTimeline({
      mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-plan', name: '群助手' }], plannerMemberId: 'wam-plan',
    } as never)
    const input = wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]')
    await input.setValue('@库存助手 @群助手 一起看看')
    expect(wrapper.get('[role="alert"]').text()).toBe('单条消息只能交给一位 AI 同事')
    expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="发送消息"]').attributes('disabled')).toBeDefined()
    await input.setValue('@群助手 一起看看')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(true)
  })

  it('tags messages from others that mention me with “@了你” (D38)', async () => {
    api.getWorkspaceTimeline.mockResolvedValue({
      workspaceId: 'ws-1',
      nextCursor: null,
      items: [
        { kind: 'message', id: 'm:3', at: '2026-10-09T00:00:00Z', sessionId: 's-new', sessionTitle: '第二段', role: 'user', content: '@林岚 请确认', senderId: 'U2', senderName: '周航', agentName: null, runId: null, runRequesterName: null, mentionedUserIds: ['U1'] },
        { kind: 'message', id: 'm:4', at: '2026-10-08T00:00:00Z', sessionId: 's-new', sessionTitle: '第二段', role: 'user', content: '@赵宁 看下', senderId: 'U2', senderName: '周航', agentName: null, runId: null, runRequesterName: null, mentionedUserIds: ['U3'] },
      ],
    })
    const wrapper = await mountTimeline()
    const tags = wrapper.findAll('[data-testid="task-conversation-tag"]')
    expect(tags.map(tag => tag.text())).toEqual(['@了你'])
  })

  it('starts the first topic when the group has no discussion yet', async () => {
    api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: [items.at(-1)!], nextCursor: null })
    api.createSession.mockResolvedValue({ id: 's-first' })
    const wrapper = await mountTimeline({ mentionOptions: [] })
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never)
    await submit(wrapper, '开个头')
    expect(api.createSession).toHaveBeenCalledWith({ title: '开个头', workspaceId: 'ws-1' })
    expect(post).toHaveBeenCalledWith('s-first', '开个头', [], undefined)
  })

  it('requires @Agent for a referenced workspace file', async () => {
    const file = { id: 'file-1', name: '经销商名单.xlsx' } as WorkspaceFile
    const wrapper = await mountTimeline({ pendingFile: file, mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-2', name: '排产助手' }] })
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage')
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-y' } as TaskRun)
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    expect(wrapper.get('[data-testid="group-referenced-file"]').text()).toContain('经销商名单.xlsx')
    await submit(wrapper, '看看这个文件')
    expect(post).not.toHaveBeenCalled()
    await submit(wrapper, '@库存助手 看看这个文件', ['wam-1'])
    expect(start).toHaveBeenCalledWith('s-new', expect.objectContaining({ referencedFileIds: ['file-1'], workspaceAgentMemberId: 'wam-1' }))
    expect(wrapper.emitted('clear-file')).toHaveLength(1)
  })

  it('shows no input for unknown identities and archived groups; groups without agents can still talk (GC-S4)', async () => {
    const unknown = await mountTimeline({ canWrite: false })
    expect(unknown.findComponent(TaskComposer).exists()).toBe(false)
    const archived = await mountTimeline({ canWrite: false, archived: true })
    expect(archived.get('[data-testid="group-archived-notice"]').text()).toContain('已归档')
    const noAgent = await mountTimeline({ mentionOptions: [] })
    const post = vi.spyOn(useTaskStore(), 'postSessionMessage').mockResolvedValue(undefined as never)
    await submit(noAgent, '大家下午对一下')
    expect(post).toHaveBeenCalledWith('s-new', '大家下午对一下', [], undefined)
  })
  describe('回复、引用与跳转（GC-S2）', () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 9, 28, 12, minutes)).toISOString()
    const base = { sessionId: 's-g', sessionTitle: '报价', runRequesterName: null, mentionedUserIds: [] }
    const user = (id: string, minutes: number, senderId: string, senderName: string, content: string, extra = {}): WorkspaceTimelineItem =>
      ({ kind: 'message', id: `m:${id}`, at: at(minutes), ...base, role: 'user', content, senderId, senderName, agentName: null, runId: null, ...extra })
    const agent = (id: string, minutes: number, runId: string, content: string, extra = {}): WorkspaceTimelineItem =>
      ({ kind: 'message', id: `m:${id}`, at: at(minutes), ...base, role: 'assistant', content, senderId: null, senderName: null, agentName: '定价助手', runId, agentMemberId: 'wam-1', ...extra })
    const run = (runId: string, minutes: number, status: string, extra = {}): WorkspaceTimelineItem =>
      ({ kind: 'run', id: `r:${runId}`, at: at(minutes), ...base, runId, status, requesterName: '周航', agentName: '定价助手', stoppedByName: null, ...extra })
    const timeline = (...entries: WorkspaceTimelineItem[]) =>
      api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: [...entries].reverse(), nextCursor: null })
    const colleagueOptions = [{ id: 'user:U2', name: '周航', kind: 'member' as const }]
    const mentionOptions = [{ id: 'wam-1', name: '定价助手' }, { id: 'wam-2', name: '排产助手' }]
    const files = [{ id: 'f1', name: '报价.xlsx' }, { id: 'f2', name: '交期.pdf' }]
    const question = { messageId: 'q1', senderName: '周航', text: '@定价助手 最低报多少？' }

    const input = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => wrapper.get<HTMLTextAreaElement>('[aria-label="对话输入"]').element.value
    const context = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => wrapper.find('[data-testid="group-reply-context"]')
    async function replyTo(wrapper: Awaited<ReturnType<typeof mountTimeline>>, id: string) {
      const entry = wrapper.get(`[data-entry-id="m:${id}"]`)
      await entry.findAll('button').find(button => button.text() === '回复' || button.attributes('aria-label')?.startsWith('回复 '))!.trigger('click')
      await flushPromises()
    }
    async function send(wrapper: Awaited<ReturnType<typeof mountTimeline>>, text: string) {
      await wrapper.get('[aria-label="对话输入"]').setValue(text)
      await wrapper.get('[aria-label="发送消息"]').trigger('click')
      await flushPromises()
    }
    function spies() {
      const store = useTaskStore()
      vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
      vi.spyOn(store, 'loadTask').mockResolvedValue(undefined as never)
      return {
        start: vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-new' } as TaskRun),
        post: vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never),
      }
    }
    beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })

    it('回复 Agent：自动 @ 它、引用原文并带上那次执行的附件，附件可以移除，发送后清空', async () => {
      timeline(user('q1', 0, 'U2', '周航', '@定价助手 最低报多少？'), agent('a1', 1, 'run-1', '最低 **128** 元。', { question, files }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const { start } = spies()
      await replyTo(wrapper, 'a1')
      expect(input(wrapper)).toBe('@定价助手 ')
      expect(context(wrapper).text()).toContain('定价助手：')
      expect(context(wrapper).text()).toContain('报价.xlsx')
      expect(wrapper.findComponent(TaskComposer).props('reservedFileCount')).toBe(2)

      await context(wrapper).get('[aria-label="移除 交期.pdf"]').trigger('click')
      await send(wrapper, '@定价助手 按这个口径再算')
      expect(start).toHaveBeenCalledWith('s-g', expect.objectContaining({ workspaceAgentMemberId: 'wam-1', referencedFileIds: ['f1'], replyToMessageId: 'a1', mentionedUserIds: [] }))
      expect(context(wrapper).exists()).toBe(false)
      expect(input(wrapper)).toBe('')
    })

    it('删掉自动带上的 @：附件不显示也不提交，只作为带引用的讨论发送', async () => {
      timeline(agent('a1', 1, 'run-1', '最低 128 元。', { files }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const { start, post } = spies()
      await replyTo(wrapper, 'a1')
      await wrapper.get('[aria-label="对话输入"]').setValue('这个价格偏低')
      expect(context(wrapper).text()).not.toContain('报价.xlsx')
      expect(wrapper.findComponent(TaskComposer).props('reservedFileCount')).toBe(0)
      await send(wrapper, '这个价格偏低')
      expect(start).not.toHaveBeenCalled()
      expect(post).toHaveBeenCalledWith('s-g', '这个价格偏低', [], 'a1')
    })

    it('回复同事自动 @ 对方，换成回复自己时去掉 @、保留已写的内容；取消引用同样去掉', async () => {
      timeline(user('u1', 0, 'U2', '周航', '周五能到货吗？'), user('u2', 1, 'U1', '林岚', '我问下工厂'))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const { post } = spies()
      await wrapper.get('[aria-label="对话输入"]').setValue('可以')
      await replyTo(wrapper, 'u1')
      expect(input(wrapper)).toBe('@周航 可以')
      await replyTo(wrapper, 'u2')
      expect(input(wrapper)).toBe('可以')
      expect(context(wrapper).text()).toContain('林岚：我问下工厂')

      await replyTo(wrapper, 'u1')
      await context(wrapper).get('[aria-label="取消引用"]').trigger('click')
      expect(input(wrapper)).toBe('可以')
      expect(context(wrapper).exists()).toBe(false)

      await replyTo(wrapper, 'u1')
      await send(wrapper, '@周航 可以')
      expect(post).toHaveBeenCalledWith('s-g', '@周航 可以', ['U2'], 'u1')
    })

    it.each([
      ['已移出', null],
      ['自己不能使用', 'wam-9'],
    ])('被回复的 Agent %s：只引用、不带附件，也不交给默认选中的 Agent', async (_label, agentMemberId) => {
      timeline(agent('a1', 1, 'run-1', '最低 128 元。', { files, agentMemberId }))
      const wrapper = await mountTimeline({ mentionOptions: [{ id: 'wam-2', name: '排产助手' }] })
      const { start, post } = spies()
      expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(true)
      await replyTo(wrapper, 'a1')
      expect(input(wrapper)).toBe('')
      expect(wrapper.get('.collab-group-timeline__reply-notice').text()).toBe('定价助手不可用，这条只作为讨论发送')
      expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(false)
      expect(context(wrapper).text()).not.toContain('报价.xlsx')
      await send(wrapper, '先按这个报')
      expect(start).not.toHaveBeenCalled()
      expect(post).toHaveBeenCalledWith('s-g', '先按这个报', [], 'a1')
      expect(wrapper.find('[data-testid="group-preset"]').exists()).toBe(true)
    })

    it('点“回复”后输入框变高：原本停在底部的保持贴底，上翻阅读时不动', async () => {
      timeline(agent('a1', 1, 'run-1', '最低 128 元。', { files }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const scroller = wrapper.get('.collab-group-timeline__scroll').element
      const scrollTo = vi.mocked(Element.prototype.scrollTo)
      scrollTo.mockClear()
      await replyTo(wrapper, 'a1')
      expect(scrollTo).toHaveBeenCalled()

      await context(wrapper).get('[aria-label="取消引用"]').trigger('click')
      await flushPromises()
      Object.defineProperties(scroller, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 500, configurable: true } })
      scrollTo.mockClear()
      await replyTo(wrapper, 'a1')
      expect(scrollTo).not.toHaveBeenCalled()
    })

    it('发送失败时保留引用与附件，便于重试', async () => {
      timeline(agent('a1', 1, 'run-1', '最低 128 元。', { files }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const { start } = spies()
      start.mockRejectedValue(new Error('网络错误'))
      await replyTo(wrapper, 'a1')
      await send(wrapper, '@定价助手 再算一次')
      expect(input(wrapper)).toBe('@定价助手 再算一次')
      expect(context(wrapper).text()).toContain('报价.xlsx')
    })

    it('发送途中不能取消引用、移除附件或换成回复别的消息；长按仍可复制', async () => {
      timeline(user('u1', 0, 'U2', '周航', '周五能到货吗？'), agent('a1', 1, 'run-1', '最低 128 元。', { files }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const { start } = spies()
      let finish!: (run: TaskRun) => void
      start.mockReturnValue(new Promise((resolve) => { finish = resolve }))
      await replyTo(wrapper, 'a1')
      await send(wrapper, '@定价助手 再算一次')

      for (const button of context(wrapper).findAll('button')) {
        expect(button.attributes('disabled')).toBeDefined()
        await button.trigger('click')
      }
      const press = (wrapper.vm.$ as unknown as { setupState: { pressMenu: unknown; startReply: (item: unknown) => void } }).setupState
      press.pressMenu = { target: { id: 'm:u1', content: '周五能到货吗？', role: 'user' }, x: 60, y: 200 }
      await flushPromises()
      const items = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="group-press-menu"] button')]
      expect(items.map(item => item.disabled)).toEqual([true, false])
      press.startReply({ id: 'm:u1', content: '周五能到货吗？', role: 'user' })
      await flushPromises()
      expect(context(wrapper).text()).toContain('定价助手：')
      expect(context(wrapper).text()).toContain('报价.xlsx')
      expect(input(wrapper)).toBe('@定价助手 再算一次')

      finish({ id: 'run-new' } as TaskRun)
      await flushPromises()
      expect(context(wrapper).exists()).toBe(false)
      expect(input(wrapper)).toBe('')
    })

    it('只读成员没有“回复”', async () => {
      timeline(user('u1', 0, 'U2', '周航', '周五能到货吗？'), agent('a1', 1, 'run-1', '可以。'))
      const wrapper = await mountTimeline({ canWrite: false })
      expect(wrapper.findAll('button').filter(button => button.text() === '回复' || button.attributes('aria-label')?.startsWith('回复 '))).toHaveLength(0)
    })

    it('Agent 的回复与执行不紧跟所答的问题时显示一行引用，去掉其中 @ 它的部分；紧跟时不显示', async () => {
      timeline(
        user('q1', 0, 'U2', '周航', '@定价助手 最低报多少？'),
        user('q2', 1, 'U1', '林岚', '@定价助手 交期呢？'),
        agent('a2', 2, 'run-2', '两周。', { question: { messageId: 'q2', senderName: '林岚', text: '@定价助手 交期呢？' } }),
        agent('a1', 3, 'run-1', '最低 128 元。', { question }),
        run('run-3', 4, 'failed', { question: { messageId: 'gone', senderName: '周航', text: null } }),
      )
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const quote = (id: string) => wrapper.get(`[data-entry-id="${id}"]`).find('[data-testid="message-quote"]')
      expect(quote('m:a2').exists()).toBe(false)
      expect(quote('m:a1').text()).toBe('周航：最低报多少？')
      expect(quote('r:run-3').text()).toBe('原消息不可用')
      expect(quote('r:run-3').element.tagName).toBe('SPAN')
    })

    it('点引用跳回原消息并高亮；原消息在更早一页时先加载', async () => {
      const older = user('q0', 0, 'U2', '周航', '周五能到货吗？')
      const newer = user('u1', 9, 'U1', '林岚', '可以', { replyTo: { messageId: 'q0', senderName: '周航', text: '周五能到货吗？' } })
      api.getWorkspaceTimeline.mockImplementation(async (_id: string, before?: string) => before
        ? { workspaceId: 'ws-1', items: [older], nextCursor: null }
        : { workspaceId: 'ws-1', items: [newer], nextCursor: 'c1' })
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      await wrapper.get('[data-testid="message-quote"]').trigger('click')
      await flushPromises()
      const target = wrapper.get('[data-entry-id="m:q0"]')
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
      expect(target.classes()).toContain('is-highlighted')
    })

    it('通知带来的执行：定位到它的回复，没有回复时定位到执行条目，完成后告知宿主', async () => {
      timeline(user('q1', 0, 'U2', '周航', '问'), run('run-1', 1, 'succeeded'), agent('a1', 2, 'run-1', '答'), run('run-2', 3, 'failed'))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions, focusRunId: 'run-1' } as never)
      expect(wrapper.get('[data-entry-id="m:a1"]').classes()).toContain('is-highlighted')
      expect(wrapper.emitted('focused')).toHaveLength(1)
      await wrapper.setProps({ focusRunId: undefined } as never)
      await wrapper.setProps({ focusRunId: 'run-2' } as never)
      await flushPromises()
      expect(wrapper.get('[data-entry-id="r:run-2"]').classes()).toContain('is-highlighted')
      expect(wrapper.emitted('focused')).toHaveLength(2)
    })

    it('@ 通知带来的消息：定位到那条消息；已经找不到时说明', async () => {
      const info = vi.spyOn(ElMessage, 'info').mockReturnValue(undefined as never)
      timeline(user('q1', 0, 'U2', '周航', '问'), user('q2', 1, 'U2', '周航', '再问'))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions, focusMessageId: 'q1' } as never)
      expect(wrapper.get('[data-entry-id="m:q1"]').classes()).toContain('is-highlighted')
      expect(wrapper.emitted('focused')).toHaveLength(1)
      await wrapper.setProps({ focusMessageId: undefined } as never)
      await wrapper.setProps({ focusMessageId: 'gone' } as never)
      await flushPromises()
      expect(info).toHaveBeenCalledWith('没有找到原消息')
      expect(wrapper.emitted('focused')).toHaveLength(2)
    })

    it('手机上长按员工的消息弹出“回复”“复制”；移动手指、按在按钮上或用鼠标都不弹', async () => {
      timeline(user('u1', 0, 'U2', '周航', '周五能到货吗？', { replyTo: { messageId: 'x', senderName: '林岚', text: '到货时间' } }))
      const wrapper = await mountTimeline({ mentionOptions, colleagueOptions })
      const menu = () => document.querySelector('[data-testid="group-press-menu"] button') as HTMLButtonElement | null
      const writeText = vi.fn().mockResolvedValue(undefined)
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      const entry = wrapper.get('[data-entry-id="m:u1"]').element
      const fire = (type: string, target: Element, init: PointerEventInit = {}) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.clientX ?? 60, clientY: init.clientY ?? 200 })
        Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'touch' })
        target.dispatchEvent(event)
      }
      const bubble = entry.querySelector('.message-bubble > p')!
      vi.useFakeTimers()
      try {
        const hold = async () => { vi.advanceTimersByTime(450); await wrapper.vm.$nextTick() }
        fire('pointerdown', bubble, { pointerType: 'mouse' }); await hold()
        expect(menu()).toBeNull()
        fire('pointerdown', entry.querySelector('.message-quote')!); await hold()
        expect(menu()).toBeNull()
        fire('pointerdown', bubble); fire('pointermove', bubble, { clientY: 240 }); await hold()
        expect(menu()).toBeNull()
        fire('pointerdown', bubble); fire('pointerup', bubble); await hold()
        expect(menu()).toBeNull()

        fire('pointerdown', bubble); await hold()
        const copy = document.querySelectorAll<HTMLButtonElement>('[data-testid="group-press-menu"] button')[1]!
        expect(copy.textContent).toBe('复制')
        copy.click(); await wrapper.vm.$nextTick()
        expect(writeText).toHaveBeenCalledWith('周五能到货吗？')
        expect(menu()).toBeNull()

        fire('pointerdown', bubble); await hold()
        expect(menu()?.textContent).toBe('回复')
      } finally {
        vi.useRealTimers()
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
        else Reflect.deleteProperty(navigator, 'clipboard')
      }
      menu()!.click()
      await flushPromises()
      expect(menu()).toBeNull()
      expect(input(wrapper)).toBe('@周航 ')
      expect(context(wrapper).text()).toContain('周航：周五能到货吗？')
    })
  })

  describe('推荐与“交给它”（GC-S4）', () => {
    const inGroup: GroupRecommendation = { id: 'rec-1', agentId: 'agent-supply', name: '供应链分析助手', action: 'handoff', handedOffBy: null }
    const alternative: GroupRecommendation = { id: 'rec-2', agentId: 'agent-price', name: '定价助手', action: 'handoff', handedOffBy: null }
    const outside: GroupRecommendation = { id: 'rec-3', agentId: 'agent-hr', name: '人事助手', action: 'chat', suggestedPrompt: '我去年 3 月入职，还能休几天年假？', handedOffBy: null }
    const handed: GroupRecommendation = { ...inGroup, action: null, handedOffBy: { userId: 'U3', userName: '赵敏' } }
    const base = { sessionId: 's1', sessionTitle: '到货', agentName: '群助手', agentMemberId: 'wam-g', runId: 'run-r' }
    const reply = (recommendations: GroupRecommendation[]): WorkspaceTimelineItem => ({
      ...base, kind: 'message', id: 'm:r', at: '2026-12-26T02:00:00Z', role: 'assistant', content: '供应链分析助手能查这个。',
      senderId: null, senderName: null, runRequesterName: '周航', recommendations,
    })
    const show = (...items: WorkspaceTimelineItem[]) => api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items, nextCursor: null })
    const section = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => wrapper.get('[data-testid="group-recommendations"]')
    const buttons = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => section(wrapper).findAll('button').map(button => button.text())

    it('交给它：同一次推荐只提交一次，原处变成谁交给了谁，单聊按钮不受影响', async () => {
      show(reply([inGroup, alternative, outside]))
      const wrapper = await mountTimeline()
      expect(buttons(wrapper)).toEqual(['交给供应链分析助手', '交给定价助手', '和人事助手单聊'])
      let finish: (value: unknown) => void = () => {}
      api.handOffRecommendation.mockReturnValue(new Promise(resolve => { finish = resolve }))
      const [first, second] = section(wrapper).findAll('button')
      await first!.trigger('click')
      await second!.trigger('click')
      expect(api.handOffRecommendation).toHaveBeenCalledExactlyOnceWith('ws-1', 'rec-1')
      expect(section(wrapper).findAll('button').map(button => button.attributes('disabled') !== undefined)).toEqual([true, true, false])

      const result = [{ ...handed, handedOffBy: { userId: 'U1', userName: '林岚' } }, outside]
      show(reply(result))
      finish({ accepted: true, recommendations: result })
      await flushPromises()
      expect(section(wrapper).get('p').text()).toBe('林岚 已交给 供应链分析助手')
      expect(buttons(wrapper)).toEqual(['和人事助手单聊'])
    })

    it('已被别人交出时说明是谁交给了谁；失败时按钮保留', async () => {
      const info = vi.spyOn(ElMessage, 'info').mockReturnValue(undefined as never)
      show(reply([inGroup]))
      const wrapper = await mountTimeline()
      api.handOffRecommendation.mockRejectedValueOnce(new Error('供应链分析助手已不在群里或已停用'))
      await section(wrapper).get('button').trigger('click')
      await flushPromises()
      expect(notifyActionFailure).toHaveBeenCalledWith('交给供应链分析助手', '群聊', expect.any(Error), expect.any(String))
      expect(buttons(wrapper)).toEqual(['交给供应链分析助手'])

      api.handOffRecommendation.mockResolvedValueOnce({ accepted: false, recommendations: [handed] })
      await section(wrapper).get('button').trigger('click')
      await flushPromises()
      expect(info).toHaveBeenCalledWith('赵敏已经交给供应链分析助手了')
      expect(section(wrapper).get('p').text()).toBe('赵敏 已交给 供应链分析助手')
    })

    it('去单聊带上完整问题；归档后只剩单聊；没有回复的执行也显示推荐', async () => {
      show({ ...base, kind: 'run', id: 'r:r', at: '2026-12-26T02:00:00Z', status: 'succeeded', requesterName: '周航', stoppedByName: null, recommendations: [inGroup, outside] })
      const wrapper = await mountTimeline({ canWrite: false, archived: true })
      expect(wrapper.get('[data-testid="group-run-entry"]').text()).not.toContain('没有生成回复')
      expect(buttons(wrapper)).toEqual(['和人事助手单聊'])
      await section(wrapper).get('button').trigger('click')
      expect(router.push).toHaveBeenCalledWith({
        name: 'collab-agent-chat', params: { agentId: 'agent-hr' }, state: { agentRecommendationPrefill: '我去年 3 月入职，还能休几天年假？' },
      })
    })
  })

  describe('群助手自动回复（GC-S5）', () => {
    const autoReply = (extra: Partial<TimelineAutoReply> = {}, content = '知识库中没有查到这个问题。'): WorkspaceTimelineItem => ({
      kind: 'message', id: 'm:auto', at: '2026-12-26T02:00:00Z', sessionId: 's1', sessionTitle: '到货', role: 'assistant', content,
      senderId: null, senderName: null, agentName: '群助手', runId: 'run-auto', runRequesterName: '林岚', agentMemberId: 'wam-g',
      autoReply: { id: 'auto-1', sources: [], helper: null, asked: null, ...extra },
    })
    const show = (item: WorkspaceTimelineItem, autoReplyPrompt: AutoReplyPrompt | null = null) =>
      api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: [item], nextCursor: null, autoReplyPrompt })
    const entry = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => wrapper.get('[data-entry-id="m:auto"]')
    const buttons = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => entry(wrapper).findAll('button').map(button => button.text())
    const prompt = (wrapper: Awaited<ReturnType<typeof mountTimeline>>) => wrapper.find('[data-testid="group-auto-reply-prompt"]')

    it('来源在正文下：文档打开预览，简报交给宿主打开；没有“查看执行详情”', async () => {
      show(autoReply({ sources: [{ kind: 'knowledge', knowledgeBaseId: 'kb-1', documentId: 'doc-1', title: 'IT 服务手册', fileName: 'it.pdf' }, { kind: 'brief' }] }, '每 90 天更换一次。'))
      const wrapper = await mountTimeline()
      expect(buttons(wrapper)).toEqual(['IT 服务手册', '项目简报', '回复', '复制'])
      const [document, brief] = entry(wrapper).findAll('button')
      api.previewKnowledgeDocument.mockResolvedValueOnce({ text: 'VPN 密码每 90 天更换一次', truncated: false })
      await document!.trigger('click')
      await flushPromises()
      expect(api.previewKnowledgeDocument).toHaveBeenCalledWith('kb-1', 'doc-1')
      expect(window.document.body.textContent).toContain('VPN 密码每 90 天更换一次')
      await brief!.trigger('click')
      expect(wrapper.emitted('open-brief')).toHaveLength(1)

      api.previewKnowledgeDocument.mockRejectedValueOnce(new Error('没有权限'))
      await document!.trigger('click')
      await flushPromises()
      expect(notifyActionFailure).toHaveBeenCalledWith('打开', 'IT 服务手册', expect.any(Error), expect.any(String))
      expect(api.downloadKnowledgeDocument).not.toHaveBeenCalled()

      // PDF、Word 等不能预览：直接下载原文件。
      const file = new Blob(['pdf'])
      vi.mocked(notifyActionFailure).mockClear()
      api.previewKnowledgeDocument.mockRejectedValueOnce(new (WorkbenchApiError as unknown as new (code: string) => Error)('preview_unsupported'))
      api.downloadKnowledgeDocument.mockResolvedValueOnce(file)
      await document!.trigger('click')
      await flushPromises()
      expect(api.downloadKnowledgeDocument).toHaveBeenCalledWith('kb-1', 'doc-1')
      expect(saveBlobAsFile).toHaveBeenCalledWith(file, 'it.pdf')
      expect(notifyActionFailure).not.toHaveBeenCalled()
    })

    it('请协助：只提交一次，原处变成谁请了谁；失败时按钮保留', async () => {
      show(autoReply({ helper: { userId: 'U4', name: '周宁' } }))
      const wrapper = await mountTimeline()
      const ask = () => entry(wrapper).findAll('button').find(button => button.text().endsWith('请 周宁 协助'))
      api.askAutoReplyHelper.mockRejectedValueOnce(new Error('现在没有可以协助的同事'))
      await ask()!.trigger('click')
      await flushPromises()
      expect(notifyActionFailure).toHaveBeenCalledWith('请同事协助', '周宁', expect.any(Error), expect.any(String))
      expect(ask()).toBeDefined()

      let finish: (value: unknown) => void = () => {}
      api.askAutoReplyHelper.mockReset().mockReturnValue(new Promise(resolve => { finish = resolve }))
      await ask()!.trigger('click')
      await ask()!.trigger('click')
      expect(api.askAutoReplyHelper).toHaveBeenCalledExactlyOnceWith('ws-1', 'auto-1')
      finish({ asked: true })
      await flushPromises()
      expect(entry(wrapper).text()).toContain('林岚 已请 周宁 协助')
      expect(ask()).toBeUndefined()
    })

    it('请过之后全体都看得到；归档后没有按钮', async () => {
      show(autoReply({ asked: { askerName: '赵越', helperName: '周宁' } }))
      expect(entry(await mountTimeline()).text()).toContain('赵越 已请 周宁 协助')
      show(autoReply({ helper: { userId: 'U4', name: '周宁' } }))
      expect(entry(await mountTimeline({ canWrite: false, archived: true })).text()).not.toContain('协助')
    })

    it('输入区上方的提示：没有活动流时取最近读到的，有推送时以推送为准', async () => {
      show(autoReply(), { text: '群助手正在查找解答…', searching: true })
      const wrapper = await mountTimeline()
      expect(prompt(wrapper).text()).toBe('群助手正在查找解答…')
      expect(prompt(wrapper).attributes('role')).toBe('status')
      expect(prompt(wrapper).find('.run-progress-step__spinner').exists()).toBe(true)

      const store = useTaskStore()
      store.autoReplyPrompts = { 'ws-1': { text: '暂时没有结果，可以稍后再问或 @ 同事', searching: false } }
      await flushPromises()
      expect(prompt(wrapper).text()).toBe('暂时没有结果，可以稍后再问或 @ 同事')
      expect(prompt(wrapper).find('.run-progress-step__spinner').exists()).toBe(false)
      store.autoReplyPrompts = { 'ws-1': null }
      await flushPromises()
      expect(prompt(wrapper).exists()).toBe(false)
    })

    it('活动流断开后不再显示“正在查找”；最近读到的其他提示照常显示', async () => {
      show(autoReply(), { text: '群助手正在查找解答…', searching: true })
      const wrapper = await mountTimeline()
      const store = useTaskStore()
      store.closedWorkspaceStreams = new Set(['ws-1'])
      await flushPromises()
      expect(prompt(wrapper).exists()).toBe(false)
      show(autoReply(), { text: '暂时没有结果，可以稍后再问或 @ 同事', searching: false })
      await wrapper.setProps({ refreshRequest: 1 })
      await flushPromises()
      expect(prompt(wrapper).text()).toBe('暂时没有结果，可以稍后再问或 @ 同事')
    })
  })

  describe('Agent 的提问（GC-S3）', () => {
    const questions = [
      { id: 'supplier', question: '按哪家供应商下单？', options: [{ label: '华东精工' }, { label: '恒达' }] },
      { id: 'scope', question: '包括哪些物料？', options: [{ label: '轴承' }, { label: '电机' }, { label: '外壳' }], multiSelect: true },
    ]
    const card = (overrides: Partial<GroupQuestion> = {}): GroupQuestion =>
      ({ id: 'q-1', runId: 'run-q', questions, askedUserId: 'U2', askedUserName: '周航', answer: null, ...overrides })
    const answered = (overrides: Partial<NonNullable<GroupQuestion['answer']>> = {}): GroupQuestion['answer'] =>
      ({ userId: 'U3', userName: '赵敏', responses: [], text: null, ...overrides })
    const reply = (userQuestion: GroupQuestion): WorkspaceTimelineItem => ({
      kind: 'message', id: 'm:q', at: '2026-12-26T02:00:00Z', sessionId: 's1', sessionTitle: '备料', role: 'assistant', content: '下单前要确认两件事。',
      senderId: null, senderName: null, agentName: '库存助手', agentMemberId: 'wam-1', runId: 'run-q', runRequesterName: '周航', userQuestion,
    })
    const show = (...items: WorkspaceTimelineItem[]) => api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items, nextCursor: null })
    const button = (wrapper: Awaited<ReturnType<typeof mountTimeline>>, text: string) =>
      wrapper.get('[data-testid="group-question"]').findAll('button').find(item => item.text().startsWith(text))

    it('lets the original asker answer directly, then shows the answer returned by the server', async () => {
      show(reply(card({ askedUserId: 'U1', askedUserName: '林岚' })))
      const wrapper = await mountTimeline()
      const section = wrapper.get('[data-testid="group-question"]')
      expect(section.get('h3').text()).toBe('需要你确认')
      expect(button(wrapper, '我来回答')).toBeUndefined()
      expect(button(wrapper, '发送回答')!.attributes('disabled')).toBeDefined()

      await button(wrapper, '恒达')!.trigger('click')
      await button(wrapper, '外壳')!.trigger('click')
      await button(wrapper, '轴承')!.trigger('click')
      await section.findAll('input')[0]!.setValue('  月底前到货 ')
      const responses = [{ id: 'supplier', selected: ['恒达'], note: '月底前到货' }, { id: 'scope', selected: ['外壳', '轴承'], note: '' }]
      const result = card({ askedUserId: 'U1', askedUserName: '林岚', answer: answered({ userId: 'U1', userName: '林岚', responses }) })
      api.answerAgentQuestion.mockResolvedValue({ accepted: true, question: result })
      show(reply(result))
      await button(wrapper, '发送回答')!.trigger('click')
      await flushPromises()

      expect(api.answerAgentQuestion).toHaveBeenCalledExactlyOnceWith('ws-1', 'q-1', responses, [])
      const done = wrapper.get('[data-testid="group-question"]')
      expect(done.find('h3').exists()).toBe(false)
      expect(done.findAll('.user-question__option').every(option => option.attributes('disabled') !== undefined)).toBe(true)
      // 作答的人写在选中的选项上，多选只写在第一个上。
      expect(done.findAll('.has-answerer').map(option => option.text())).toEqual(['恒达林林岚', '轴承林林岚'])
      expect(done.findAll('.user-question__note').map(note => note.text())).toEqual(['月底前到货'])
      expect(done.findAll('input')).toHaveLength(0)
    })

    it('asks others to choose “我来回答” first, keeps the draft across refreshes and says who answered first', async () => {
      show(reply(card()))
      const wrapper = await mountTimeline()
      expect(wrapper.get('[data-testid="group-question"] h3').text()).toBe('等周航确认')
      expect(wrapper.findAll('.user-question__option')).toHaveLength(0)
      expect(wrapper.get('[data-testid="group-question"]').text()).toContain('按哪家供应商下单？')
      await button(wrapper, '我来回答')!.trigger('click')
      await flushPromises()
      expect(document.activeElement?.textContent).toContain('华东精工')

      await button(wrapper, '恒达')!.trigger('click')
      show({ ...reply(card()), content: '下单前要确认两件事，请选择。' } as WorkspaceTimelineItem)
      await wrapper.setProps({ refreshRequest: 1 } as never)
      await flushPromises()
      expect(button(wrapper, '恒达')!.attributes('aria-checked')).toBe('true')

      const info = vi.spyOn(ElMessage, 'info')
      api.answerAgentQuestion.mockResolvedValue({
        accepted: false, question: card({ answer: answered({ responses: [{ id: 'supplier', selected: ['华东精工'], note: '' }] }) }),
      })
      await button(wrapper, '替周航确认')!.trigger('click')
      await flushPromises()
      expect(info).toHaveBeenCalledWith('赵敏已经回答了')
      expect(wrapper.findAll('.has-answerer').map(option => option.text())).toEqual(['华东精工赵赵敏'])
      info.mockRestore()
    })

    it('keeps the selection when the answer could not be sent', async () => {
      show(reply(card({ askedUserId: 'U1' })))
      const wrapper = await mountTimeline()
      await button(wrapper, '恒达')!.trigger('click')
      api.answerAgentQuestion.mockRejectedValue(new Error('执行服务不可用'))
      await button(wrapper, '发送回答')!.trigger('click')
      await flushPromises()
      expect(notifyActionFailure).toHaveBeenCalled()
      expect(button(wrapper, '恒达')!.attributes('aria-checked')).toBe('true')
      expect(button(wrapper, '发送回答')!.attributes('disabled')).toBeUndefined()
    })

    it('does not send while an input method is composing, and sends on a plain Enter', async () => {
      show(reply(card({ askedUserId: 'U1' })))
      const wrapper = await mountTimeline()
      await button(wrapper, '恒达')!.trigger('click')
      api.answerAgentQuestion.mockResolvedValue({ accepted: true, question: card({ askedUserId: 'U1' }) })
      const input = wrapper.get('[data-testid="group-question"] input')
      await input.trigger('keydown', { key: 'Enter', isComposing: true })
      await input.trigger('keydown', { key: 'Enter', keyCode: 229 })
      expect(api.answerAgentQuestion).not.toHaveBeenCalled()
      await input.trigger('keydown', { key: 'Enter' })
      expect(api.answerAgentQuestion).toHaveBeenCalledTimes(1)
      await flushPromises()
    })

    it('reminds colleagues mentioned in a note, and asks for the missing space first', async () => {
      show(reply(card({ askedUserId: 'U1' })))
      const wrapper = await mountTimeline({ colleagueOptions: [{ id: 'user:U2', name: '周航', kind: 'member' }] })
      const input = wrapper.get('[data-testid="group-question"] input')
      const warning = vi.spyOn(ElMessage, 'warning')
      api.answerAgentQuestion.mockResolvedValue({ accepted: true, question: card({ askedUserId: 'U1' }) })
      await input.setValue('@周航帮忙核对')
      await button(wrapper, '发送回答')!.trigger('click')
      expect(warning).toHaveBeenCalledWith('在“@周航”后加一个空格')
      expect(api.answerAgentQuestion).not.toHaveBeenCalled()
      await input.setValue('@周航 帮忙核对')
      await button(wrapper, '发送回答')!.trigger('click')
      await flushPromises()
      expect(api.answerAgentQuestion).toHaveBeenCalledExactlyOnceWith('ws-1', 'q-1', [{ id: 'supplier', selected: [], note: '@周航 帮忙核对' }], ['U2'])
      warning.mockRestore()
    })

    it('sends another card while one is still being sent', async () => {
      const second = { ...reply(card({ id: 'q-2', runId: 'run-q2', askedUserId: 'U1' })), id: 'm:q2', runId: 'run-q2' } as WorkspaceTimelineItem
      show(second, reply(card({ askedUserId: 'U1' })))
      const wrapper = await mountTimeline()
      api.answerAgentQuestion.mockReturnValue(new Promise(() => undefined))
      for (const section of wrapper.findAll('[data-testid="group-question"]')) {
        await section.findAll('button').find(item => item.text().startsWith('恒达'))!.trigger('click')
        const send = section.findAll('button').find(item => item.text() === '发送回答')!
        await send.trigger('click')
        await send.trigger('click')
      }
      expect(api.answerAgentQuestion.mock.calls.map(call => call[1])).toEqual(['q-1', 'q-2'])
    })

    it('only shows the question when the viewer cannot use the Agent or cannot write', async () => {
      show(reply(card()))
      for (const overrides of [{ mentionOptions: [] }, { canWrite: false }]) {
        const section = (await mountTimeline(overrides)).get('[data-testid="group-question"]')
        expect(section.text()).toBe('等周航确认按哪家供应商下单？包括哪些物料？')
        expect(section.findAll('button')).toHaveLength(0)
      }
    })

    it('shows a direct reply without the @, and a note without options after the name', async () => {
      show(reply(card({ answer: answered({ userId: 'U2', userName: '周航', text: '@库存助手 恒达，只要轴承' }) })))
      expect((await mountTimeline()).get('.group-question__text').text()).toBe('周航：恒达，只要轴承')
      show(reply(card({ answer: answered({ responses: [{ id: 'supplier', selected: [], note: '都不合适' }] }) })))
      expect((await mountTimeline()).findAll('.user-question__note').map(note => note.text())).toEqual(['赵敏：都不合适'])
    })

    it('puts the card in the run entry when the Agent asked without writing a reply', async () => {
      show({
        kind: 'run', id: 'r:run-q', at: '2026-12-26T02:00:00Z', sessionId: 's1', sessionTitle: '备料', runId: 'run-q', status: 'succeeded',
        requesterName: '周航', agentName: '库存助手', stoppedByName: null, userQuestion: card(), agentMemberId: 'wam-1',
      })
      const entry = (await mountTimeline()).get('[data-testid="group-run-entry"]')
      expect(entry.text()).not.toContain('没有生成回复')
      expect(entry.get('[data-testid="group-question"]').text()).toContain('我来回答')
    })
  })

  describe('执行并入 Agent 回复（D36）', () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 9, 28, 12, 2, seconds)).toISOString()
    const ask = { kind: 'message', id: 'm:ask', at: at(0), sessionId: 's-plan', sessionTitle: '排产计划', role: 'user', content: '@计划排产 目前有什么排产计划吗？', senderId: 'U9', senderName: '管理员', agentName: null, runId: 'run-p', runRequesterName: null } as const
    const run = (status: string, stoppedByName: string | null = null) =>
      ({ kind: 'run', id: 'r:run-p', at: at(1), sessionId: 's-plan', sessionTitle: '排产计划', runId: 'run-p', status, requesterName: '管理员', agentName: '计划排产', stoppedByName }) as const
    const reply = { kind: 'message', id: 'm:reply', at: at(40), sessionId: 's-plan', sessionTitle: '排产计划', role: 'assistant', content: '目前没有可用的排产计划。', senderId: 'U9', senderName: '管理员', agentName: '计划排产', runId: 'run-p', runRequesterName: '管理员' } as const
    const timeline = (...entries: WorkspaceTimelineItem[]) =>
      api.getWorkspaceTimeline.mockResolvedValue({ workspaceId: 'ws-1', items: [...entries].reverse(), nextCursor: null })

    it('lets a finished reply stand for its run: no separate run record, details from the reply', async () => {
      timeline(ask, run('succeeded'), reply)
      const wrapper = await mountTimeline()
      expect(wrapper.find('[data-testid="group-run-entry"]').exists()).toBe(false)
      const answer = wrapper.findAll('.conversation-message--assistant')
      expect(answer).toHaveLength(1)
      expect(answer[0]!.text()).not.toContain('发起')
      expect(answer[0]!.text()).not.toContain('已完成')
      await answer[0]!.findAll('button').find(button => button.text() === '查看执行详情')!.trigger('click')
      expect(router.push).toHaveBeenLastCalledWith('/c/chats/group/ws-1/conversations/run-p')
    })

    it('shows a running run in the reply slot with its live steps and lets a member stop it', async () => {
      timeline(ask, run('running'))
      api.getRun.mockResolvedValue({
        id: 'run-p', sessionId: 's-plan', status: 'running', title: '排产计划', messages: [], attachments: [],
        steps: [
          { id: 'e1', title: '执行服务开始运行', detail: '', status: 'succeeded', event: 'run.started', at: at(1) },
          { id: 'c1', title: '正在调用工具', detail: '', status: 'running', tool: 'project_tasks_list', callId: 'c1', event: 'tool.started', at: at(5), startedAt: at(5) },
        ],
      } as unknown as TaskRun)
      api.cancelRun.mockResolvedValue({ id: 'run-p', sessionId: 's-plan', status: 'cancelled', messages: [], steps: [], attachments: [] } as unknown as TaskRun)
      const wrapper = await mountTimeline()
      await flushPromises()

      expect(api.getRun).toHaveBeenCalledWith('run-p')
      const entry = wrapper.get('[data-testid="group-run-entry"]')
      expect(entry.attributes('data-status')).toBe('running')
      expect(entry.text()).not.toContain('发起')
      // 有步骤时只用转圈与步骤计时表示执行中，不再重复状态标签，也不套卡片。
      expect(entry.text()).not.toMatch(/执行中 · 已用/)
      expect(entry.find('.assistant-answer').exists()).toBe(false)
      expect(entry.findAll('[data-testid="run-progress-step"]').length).toBeGreaterThan(0)

      timeline(ask, run('cancelled', '管理员'))
      await entry.findAll('button').find(button => button.text() === '停止')!.trigger('click')
      await flushPromises()
      expect(api.cancelRun).toHaveBeenCalledWith('run-p')
      const stopped = wrapper.get('[data-testid="group-run-entry"]')
      expect(stopped.text()).toContain('管理员 停止')
      expect(stopped.text()).toContain('执行已被 管理员 停止，没有生成回复')
      expect(stopped.findAll('button').map(button => button.text())).toEqual(['查看执行详情'])
    })

    describe('输入框的停止按钮', () => {
      const detail = (requestedBy: string, status = 'running') =>
        ({ id: 'run-p', sessionId: 's-plan', status, requestedBy, messages: [], steps: [], attachments: [] }) as unknown as TaskRun
      const stopButton = '.composer [aria-label="停止本轮执行"]'

      it('stops the own run after confirming, and gives way to sending once there is text', async () => {
        timeline(ask, run('running'))
        api.getRun.mockResolvedValue(detail('U1'))
        api.cancelRun.mockResolvedValue(detail('U1', 'cancelled'))
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
        const wrapper = await mountTimeline()
        await flushPromises()

        await wrapper.get(stopButton).trigger('click')
        await flushPromises()
        expect(confirm.mock.calls[0]![1]).toBe('停止 计划排产 的执行？')
        expect(api.cancelRun).not.toHaveBeenCalled()

        await wrapper.get('.composer textarea').setValue('大家先看看')
        expect(wrapper.find(stopButton).exists()).toBe(false)
        expect(wrapper.get('.composer [aria-label="发送消息"]').attributes('disabled')).toBeUndefined()
        await wrapper.get('.composer textarea').setValue('')

        confirm.mockResolvedValueOnce('confirm' as never)
        timeline(ask, run('cancelled', '林岚'))
        await wrapper.get(stopButton).trigger('click')
        await flushPromises()
        expect(api.cancelRun).toHaveBeenCalledWith('run-p')
        expect(wrapper.find(stopButton).exists()).toBe(false)
        expect(wrapper.get('[data-testid="group-run-entry"]').text()).toContain('林岚 停止')
      })

      it('stops the running one first while a later question waits behind it', async () => {
        const later = { ...run('queued'), id: 'r-later', runId: 'run-later', at: at(9) }
        timeline(ask, run('running'), later)
        api.getRun.mockImplementation(async (id: string) => ({ ...detail('U1', id === 'run-later' ? 'queued' : 'running'), id }))
        api.cancelRun.mockResolvedValue(detail('U1', 'cancelled'))
        vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
        const wrapper = await mountTimeline()
        await flushPromises()
        await wrapper.get(stopButton).trigger('click')
        await flushPromises()
        expect(api.cancelRun).toHaveBeenCalledWith('run-p')
      })

      it.each([
        ['a colleague started it', detail('U9'), 'running'],
        ['the run detail has already ended', detail('U1', 'succeeded'), 'running'],
        ['the run detail is already waiting for confirmation', detail('U1', 'awaiting_approval'), 'running'],
        ['it is waiting for confirmation', detail('U1', 'awaiting_approval'), 'awaiting_approval'],
      ])('keeps the send button when %s', async (_name, task, status) => {
        timeline(ask, run(status))
        api.getRun.mockResolvedValue(task)
        const wrapper = await mountTimeline()
        await flushPromises()
        expect(wrapper.find(stopButton).exists()).toBe(false)
        expect(wrapper.find('.composer [aria-label="发送消息"]').exists()).toBe(true)
      })

      it('does not stop a run that began waiting for confirmation while the dialog was open', async () => {
        timeline(ask, run('running'))
        api.getRun.mockResolvedValue(detail('U1'))
        vi.spyOn(ElMessageBox, 'confirm').mockImplementationOnce(async () => {
          useTaskStore().upsert(detail('U1', 'awaiting_approval'))
          return 'confirm' as never
        })
        const info = vi.spyOn(ElMessage, 'info')
        const wrapper = await mountTimeline()
        await flushPromises()
        await wrapper.get(stopButton).trigger('click')
        await flushPromises()
        expect(api.cancelRun).not.toHaveBeenCalled()
        expect(info).toHaveBeenCalledWith('这次执行已结束或正在等待确认')
      })

      it('reads the run again when it was retried elsewhere after ending here', async () => {
        useTaskStore().upsert(detail('U1', 'failed'))
        timeline(ask, run('running'))
        api.getRun.mockResolvedValue(detail('U1'))
        const wrapper = await mountTimeline()
        await flushPromises()
        expect(api.getRun).toHaveBeenCalledWith('run-p')
        expect(wrapper.find(stopButton).exists()).toBe(true)
      })
    })

    it('folds finished steps into counts that keep failures apart and announces them', async () => {
      timeline(ask, run('running'))
      api.getRun.mockResolvedValue({
        id: 'run-p', sessionId: 's-plan', status: 'running', title: '排产计划', messages: [], attachments: [],
        steps: [
          { id: 'e1', title: '执行服务开始运行', detail: '', status: 'succeeded', event: 'run.started', at: at(1) },
          { id: 'c1', title: '工具完成', detail: '', status: 'succeeded', tool: 'project_tasks_list', callId: 'c1', event: 'tool.completed', at: at(2), startedAt: at(1) },
          { id: 'c2', title: '工具失败', detail: '', status: 'failed', tool: 'project_tasks_list', callId: 'c2', event: 'tool.completed', at: at(3), startedAt: at(2) },
          { id: 'c3', title: '正在调用工具', detail: '', status: 'running', tool: 'project_tasks_list', callId: 'c3', event: 'tool.started', at: at(3), startedAt: at(3) },
          { id: 'c4', title: '正在调用工具', detail: '', status: 'running', tool: 'project_tasks_list', callId: 'c4', event: 'tool.started', at: at(3), startedAt: at(3) },
        ],
      } as unknown as TaskRun)
      const wrapper = await mountTimeline()
      await flushPromises()

      const entry = wrapper.get('[data-testid="group-run-entry"]')
      // 同时进行的步骤都显示，已结束的只留计数；失败的不算“已完成”。
      expect(entry.findAll('[data-testid="run-progress-step"]')).toHaveLength(2)
      expect(entry.get('.collab-run-entry__done').text()).toBe('已完成 1 步 · 1 步失败')
      expect(entry.get('[role="status"]').text()).toContain('已完成 1 步 · 1 步失败')
    })

    it('falls back to the status tag and notice when the run detail has no step in progress', async () => {
      // 群聊状态仍是执行中，但缓存的执行详情已没有进行中的步骤：不能把已完成的步骤当作进度。
      timeline(ask, run('running'))
      api.getRun.mockResolvedValue({
        id: 'run-p', sessionId: 's-plan', status: 'succeeded', title: '排产计划', messages: [], attachments: [],
        steps: [
          { id: 'e1', title: '执行服务开始运行', detail: '', status: 'succeeded', event: 'run.started', at: at(1) },
          { id: 'c1', title: '工具完成', detail: '', status: 'succeeded', tool: 'project_tasks_list', callId: 'c1', event: 'tool.completed', at: at(2), startedAt: at(1) },
          { id: 'e2', title: '执行完成', detail: '', status: 'succeeded', event: 'run.completed', at: at(3) },
        ],
      } as unknown as TaskRun)
      const wrapper = await mountTimeline()
      await flushPromises()

      const entry = wrapper.get('[data-testid="group-run-entry"]')
      expect(entry.findAll('[data-testid="run-progress-step"]')).toHaveLength(0)
      expect(entry.find('.assistant-answer').exists()).toBe(true)
      expect(entry.text()).toMatch(/执行中/)
      expect(entry.text()).toContain('正在执行…')
      expect(entry.get('[role="status"]').text()).toBe('正在执行…')
      expect(entry.findAll('button').map(button => button.text())).toEqual(['查看执行详情', '停止'])
    })

    it('explains a failed run without a reply and offers no stop to read-only members', async () => {
      timeline(ask, run('failed'))
      const failed = await mountTimeline()
      const entry = failed.get('[data-testid="group-run-entry"]')
      expect(entry.text()).toContain('失败')
      expect(entry.text()).toContain('这次执行没有完成，可在执行详情中查看原因')

      timeline(ask, run('running'))
      api.getRun.mockRejectedValue(new Error('读取失败'))
      const viewer = await mountTimeline({ canWrite: false })
      const running = viewer.get('[data-testid="group-run-entry"]')
      expect(running.text()).toContain('正在执行…')
      expect(running.findAll('button').map(button => button.text())).toEqual(['查看执行详情'])
    })

    it('marks a partial reply whose run was stopped', async () => {
      timeline(ask, run('cancelled', '周航'), reply)
      const wrapper = await mountTimeline()
      expect(wrapper.find('[data-testid="group-run-entry"]').exists()).toBe(false)
      expect(wrapper.get('.conversation-message--assistant [data-testid="task-conversation-tag"]').text()).toBe('周航 停止')
    })
  })
})
