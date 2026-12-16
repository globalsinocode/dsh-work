import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { useTaskStore } from '@/stores/tasks'
import type { TaskRun, WorkspaceFile, WorkspaceTimelineItem } from '@/types/domain'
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
  listConversationTargets: vi.fn(),
  workspaceSessionEventsUrl: vi.fn((id: string) => `/events/${id}`),
}))
vi.mock('vue-router', () => ({ useRouter: () => router }))
vi.mock('@/api/client', () => ({ workbenchApi: api }))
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
  roleKnown: true,
  mentionOptions: [{ id: 'wam-1', name: '库存助手' }],
  colleagueOptions: [] as Array<{ id: string; name: string; kind: 'member' }>,
  hasAgentMembers: true,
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
    expect(entry.text()).toContain('由 周航 发起')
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
      system('a:agent-1', 'agent_member_added', '规划助手', 1),
      system('a:member-2', 'member_added', '林夕', 0),
      system('a:member-1', 'member_added', '周航', 0),
      system('w:ws', 'workspace_created', null, 0),
    ] })
    const wrapper = await mountTimeline()

    const records = wrapper.findAll('[data-testid="group-system-record"]')
    expect(records).toHaveLength(2)
    const toggle = records[0]!.get('button')
    expect(toggle.text()).toContain('林岚 创建了群组，添加了 周航、林夕 和 规划助手 等 2 个 Agent ·')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(records[0]!.find('li').exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const entries = records[0]!.findAll('li').map(item => item.text())
    expect(entries).toHaveLength(5)
    expect(entries[0]).toContain('林岚 创建了群组')
    expect(entries[1]).toContain('林岚 添加了 周航')
    expect(entries[3]).toContain('林岚 添加了 Agent 规划助手')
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
      kind: 'task', id: `tc:${id}`, at: at(minute), event: 'created', actorName: '林岚', viaAgentName: '规划助手', viaRunId: 'run-plan',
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
        systemRecord('a:agent', 'agent_member_added', '规划助手', at(8)),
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

  it('输入区在提示与输入框之间切换时，停在底部的再贴底，上翻阅读时不动', async () => {
    const wrapper = await mountTimeline({ hasAgentMembers: false, mentionOptions: [] })
    expect(wrapper.find('[data-testid="group-no-agent-notice"]').exists()).toBe(true)
    const scroller = wrapper.get('.collab-group-timeline__scroll').element
    const scrollTo = vi.mocked(Element.prototype.scrollTo)

    // 加入第一个 Agent：提示换成输入框与预选行。
    scrollTo.mockClear()
    await wrapper.setProps({ hasAgentMembers: true, mentionOptions: [{ id: 'wam-1', name: '库存助手' }] })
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
      kind: 'task' as const, id: `tc:${id}`, at, event: 'created' as const, actorName: '周衡', viaAgentName: '规划助手', viaRunId: 'run-plan',
      task: task(id, title), run: null, note: null,
    })
    api.getWorkspaceTimeline.mockResolvedValue({
      workspaceId: 'ws-1',
      items: [
        { kind: 'message', id: 'm:r', at: '2026-10-09T00:02:00Z', sessionId: 's1', sessionTitle: '拆解', role: 'assistant', content: '已新建 2 个任务', senderId: null, senderName: null, agentName: '规划助手', runId: 'run-plan', runRequesterName: '周衡' },
        created('p2', '整理渠道数据', '2026-10-09T00:01:00Z'),
        created('p1', '访谈三家经销商', '2026-10-09T00:00:00Z'),
      ],
      nextCursor: null,
    })
    const wrapper = await mountTimeline()
    expect(wrapper.findAll('[data-testid="group-task-card"]')).toHaveLength(0)
    const card = wrapper.get('[data-testid="group-task-batch-card"]')
    expect(card.text()).toContain('周衡 新建了 2 个任务')
    expect(card.get('.collab-task-card__via').text()).toBe('经 规划助手')
    const rows = card.findAll('.collab-task-card__batch-row')
    expect(rows.map(row => row.text())).toEqual([expect.stringContaining('访谈三家经销商'), expect.stringContaining('整理渠道数据')])
    await rows[1]!.trigger('click')
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/tasks/p2'))
  })

  it('规划助手不算作“只有一个 Agent 时预选”的对象：仍预选唯一的工作 Agent', async () => {
    const wrapper = await mountTimeline({
      mentionOptions: [{ id: 'wam-1', name: '库存助手' }, { id: 'wam-plan', name: '规划助手' }],
      plannerMemberId: 'wam-plan',
    } as never)
    expect(wrapper.get('[data-testid="group-preset"]').text()).toBe('@库存助手')
    expect(wrapper.find('[aria-label="改为讨论"]').exists()).toBe(true)
  })

  it('“拆解项目”的草稿填进输入框，并通知宿主已填入', async () => {
    const wrapper = await mountTimeline()
    await wrapper.setProps({ draftRequest: { seq: 1, text: '@规划助手 按项目目标拆解任务，直接加到任务列表' } })
    await flushPromises()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('@规划助手 按项目目标拆解任务，直接加到任务列表')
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
    expect(post).toHaveBeenCalledWith('s-new', '大家怎么看', [])
    expect(start).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalled()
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
    expect(post).toHaveBeenLastCalledWith('s-new', '@周航 看下排期', ['U2'])
    expect(start).not.toHaveBeenCalled()

    await submit(wrapper, '@排产助手 @周航 排一下', ['wam-2', 'user:U2'])
    expect(start).toHaveBeenLastCalledWith('s-new', expect.objectContaining({ workspaceAgentMemberId: 'wam-2', mentionedUserIds: ['U2'] }))
  })

  it('sends a colleague-only mention as discussion instead of handing it to the preselected Agent (D38)', async () => {
    const wrapper = await mountTimeline({ colleagueOptions: [{ id: 'user:U2', name: '周航', kind: 'member' }] })
    const store = useTaskStore()
    const post = vi.spyOn(store, 'postSessionMessage').mockResolvedValue(undefined as never)
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue({ id: 'run-z' } as TaskRun)
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    await submit(wrapper, '@周航 一起看看', ['user:U2'])
    expect(post).toHaveBeenCalledWith('s-new', '@周航 一起看看', ['U2'])
    expect(start).not.toHaveBeenCalled()

    // 没有 @ 任何人时仍交给预选的 Agent。
    await submit(wrapper, '分析一下')
    expect(start).toHaveBeenCalledWith('s-new', expect.objectContaining({ workspaceAgentMemberId: 'wam-1', mentionedUserIds: [] }))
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
    expect(post).toHaveBeenCalledWith('s-first', '开个头', [])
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

  it('shows no input for unknown identities, archived groups and groups without agents', async () => {
    const unknown = await mountTimeline({ canWrite: false, roleKnown: false })
    expect(unknown.findComponent(TaskComposer).exists()).toBe(false)
    const archived = await mountTimeline({ canWrite: false, archived: true })
    expect(archived.get('[data-testid="group-archived-notice"]').text()).toContain('已归档')
    const noAgent = await mountTimeline({ hasAgentMembers: false, mentionOptions: [] })
    expect(noAgent.findComponent(TaskComposer).exists()).toBe(false)
    await noAgent.get('[data-testid="group-no-agent-notice"] .el-button').trigger('click')
    expect(noAgent.emitted('open-info')).toHaveLength(1)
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
      expect(answer[0]!.text()).toContain('由 管理员 发起')
      expect(answer[0]!.text()).not.toContain('已完成')
      await answer[0]!.get('.collab-group-timeline__run-link').trigger('click')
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
      expect(entry.text()).toContain('由 管理员 发起')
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
