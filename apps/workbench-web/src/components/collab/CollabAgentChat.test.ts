import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { APP_DEVELOPER_AGENT_ID, useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import { useTaskStore } from '@/stores/tasks'
import type { AgentConversation, AgentConversationSegment, TaskResult, TaskRun } from '@/types/domain'
import TaskComposer from '@/components/TaskComposer.vue'
import { notifyActionFailure } from '@/utils/feedback'
import CollabAgentChat from './CollabAgentChat.vue'
import RunMessageList from '@/components/conversation/RunMessageList.vue'
import DeleteMoreMenu from '@/components/conversation/DeleteMoreMenu.vue'
import MyFilesPicker from '@/components/MyFilesPicker.vue'

const api = vi.hoisted(() => ({
  getAgentConversation: vi.fn(),
  listConversationTargets: vi.fn(),
  getRun: vi.fn(),
  getSession: vi.fn(),
  getSkills: vi.fn(),
  resolveConversation: vi.fn(),
  getKnowledgeStatus: vi.fn(),
  getSessionKnowledgeBases: vi.fn(),
  listAppShortcuts: vi.fn(),
  deleteSession: vi.fn(),
  removeConversationRound: vi.fn(),
}))
const messageBox = vi.hoisted(() => ({ confirm: vi.fn() }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: messageBox.confirm } }
})
vi.mock('@/api/client', () => ({ workbenchApi: api }))
vi.mock('@/utils/feedback', () => ({ notifyActionFailure: vi.fn(), downloadArtifactFile: vi.fn() }))

enableAutoUnmount(afterEach)

function result(): TaskResult {
  return {
    version: 'task-result/v1', runId: 'r', attemptId: 'a', execution: 'succeeded', outcome: 'achieved',
    summary: '', primaryOutput: null, receipts: [], pendingItems: [], sources: [], artifacts: [], error: null,
    evidence: {
      stopReason: null, toolCalls: null, toolResults: null, artifactsClaimed: null, artifactsRegistered: 0,
      inputTokens: null, outputTokens: null, elapsedMs: null, outputTruncated: false, interrupted: null,
    },
    completedAt: null,
  }
}

function run(id: string, sessionId: string, text: string): TaskRun {
  return {
    id, title: text, prompt: text, status: 'succeeded', attemptId: 'a', workspaceId: 'ws-me', workspaceName: '个人',
    workspaceType: 'personal', sessionId, agentVersion: 'inventory@2.0.0', createdAt: '', updatedAt: '', owner: '林岚',
    requestedBy: 'U1', steps: [], attachments: [], result: result(),
    messages: [
      { id: `${id}-q`, role: 'user', content: text, createdAt: '10:00', runId: id },
      { id: `${id}-a`, role: 'assistant', content: `回答：${text}`, createdAt: '10:01', runId: id, agentName: '库存助手' },
    ],
  } as TaskRun
}

function segment(sessionId: string, runId: string | null, title: string, at: string): AgentConversationSegment {
  return { sessionId, title, createdAt: at, lastActiveAt: at, agentVersion: '2.0.0', runCount: runId ? 1 : 0, latestRun: runId ? { id: runId, status: 'succeeded' } : null }
}

function conversation(overrides: Partial<AgentConversation> = {}): AgentConversation {
  return {
    agent: { id: 'agent-x', name: '库存助手', description: '库存分析', version: '2.0.0', available: true },
    items: [segment('s-new', 'r-new', '本周库存', '2026-10-22T09:00:00.000Z'), segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')],
    nextCursor: null,
    continueSessionId: 's-new',
    ...overrides,
  }
}

async function mountChat(props: { agentId?: string; focusSessionId?: string; skillId?: string } = {}) {
  const wrapper = mount(CollabAgentChat, { props: { agentId: 'agent-x', ...props }, global: { plugins: [ElementPlus] }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function submit(wrapper: Awaited<ReturnType<typeof mountChat>>, prompt: string) {
  const confirm = vi.fn()
  wrapper.findComponent(TaskComposer).vm.$emit('submit', { prompt, files: [], workspaceId: '', mentions: [], confirm })
  await flushPromises()
  return confirm
}

describe('CollabAgentChat (S5c 单聊)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    Object.values(api).forEach(fn => fn.mockReset())
    messageBox.confirm.mockReset().mockResolvedValue('confirm')
    vi.mocked(notifyActionFailure).mockReset()
    api.listConversationTargets.mockResolvedValue({ items: [], nextCursor: null })
    api.getRun.mockImplementation(async (id: string) => run(id, id === 'r-new' ? 's-new' : 's-old', id === 'r-new' ? '本周' : '上周'))
    const auth = useAuthStore()
    vi.spyOn(auth, 'user', 'get').mockReturnValue({ id: 'U1', name: '林岚', title: '', department: '', avatarText: '林', role: 'employee'})
    Element.prototype.scrollIntoView = vi.fn()
    Element.prototype.scrollTo = vi.fn()
  })

  it('UA-S1c: only the newest segment offers to authorize unused apps', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    api.getRun.mockImplementation(async (id: string) => ({
      ...run(id, id === 'r-new' ? 's-new' : 's-old', id),
      mcpSkips: [{
        runId: id, connectorId: 'jira', name: 'Jira', reason: 'not_authorized', skippedAt: '2026-10-22T09:00:00.000Z',
        authorized: false, authorizable: true, scheduled: false,
      }],
    }))
    const wrapper = await mountChat()
    const buttons = (id: string) => wrapper.get(`[data-session-id="${id}"]`).findAll('[data-testid="mcp-skips"] button').length
    expect(wrapper.findAll('[data-testid="mcp-skips"]')).toHaveLength(2)
    expect([buttons('s-old'), buttons('s-new')]).toEqual([0, 1])
  })

  it('shows the sessions oldest first with “话题 · 时间” dividers', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    const sections = wrapper.findAll('.collab-segment')
    expect(sections.map(item => item.attributes('data-session-id'))).toEqual(['s-old', 's-new'])
    expect(sections[0]!.find('.collab-segment__divider').text()).toContain('上周库存 ·')
    expect(sections[1]!.text()).toContain('回答：本周')
    expect(wrapper.get('h1').text()).toBe('库存助手')
  })

  it('reads the runs of a full page at most four at a time, newest first', async () => {
    const items = Array.from({ length: 20 }, (_, index) =>
      segment(`s-${index}`, `r-${index}`, `第 ${index} 段`, `2026-10-${String(22 - index).padStart(2, '0')}T09:00:00.000Z`))
    api.getAgentConversation.mockResolvedValue(conversation({ items, continueSessionId: 's-0' }))
    let inFlight = 0
    let peak = 0
    const order: string[] = []
    api.getRun.mockImplementation(async (id: string) => {
      order.push(id)
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 1))
      inFlight -= 1
      return run(id, id.replace('r-', 's-'), id)
    })
    const wrapper = await mountChat()
    await vi.waitFor(() => expect(wrapper.findAll('.collab-segment')).toHaveLength(20))
    await vi.waitFor(() => expect(order).toHaveLength(20))
    expect(peak).toBeLessThanOrEqual(4)
    expect(order.slice(0, 4)).toEqual(['r-0', 'r-1', 'r-2', 'r-3'])
  })

  it('reads run details even when the recent-run list already cached them, so cards from earlier rounds show', async () => {
    // 启动时的最近执行列表不带推荐等卡片：缓存里已有终态执行也要按详情再读一次。
    useTaskStore().upsert(run('r-new', 's-new', '列表中的本周'))
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    expect(api.getRun).toHaveBeenCalledWith('r-new')
    expect(wrapper.text()).toContain('回答：本周')
  })

  it('continues the latest session through the existing run entry', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    const store = useTaskStore()
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue(run('r-next', 's-new', '继续'))
    const create = vi.spyOn(store, 'createTask')
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    const confirm = await submit(wrapper, '再看看华东')
    expect(start).toHaveBeenCalledWith('s-new', { prompt: '再看看华东', attachments: [], referencedFileIds: [] })
    expect(create).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalled()
    expect(api.getAgentConversation).toHaveBeenCalledTimes(2)
  })

  it('sends once while the attachment upload is pending, and allows resending after it fails', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    let fail!: (cause: Error) => void
    const start = vi.spyOn(useTaskStore(), 'startRunWithSessionFiles').mockImplementation(() => new Promise((_resolve, reject) => { fail = reject }))
    await wrapper.get('textarea').setValue('分析这份表格')
    const send = wrapper.get('[aria-label="发送消息"]')
    // 同一刻连点（界面还没更新）与更新后再点，都只提交一次。
    void send.trigger('click')
    void send.trigger('click')
    await flushPromises()
    await send.trigger('click')
    await wrapper.get('textarea').trigger('keydown', { key: 'Enter' })
    expect(start).toHaveBeenCalledTimes(1)
    expect(send.attributes('disabled')).toBeDefined()

    fail(new Error('文件内容过大'))
    await flushPromises()
    expect(wrapper.get('textarea').element.value).toBe('分析这份表格')
    expect(send.attributes('disabled')).toBeUndefined()
    await send.trigger('click')
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('stays locked after leaving and coming back, covers question answers, and reloads when sending ends', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const first = await mountChat()
    let done!: () => void
    const start = vi.spyOn(useTaskStore(), 'startRunWithSessionFiles')
      .mockImplementation(() => new Promise((resolve) => { done = () => resolve(run('r-next', 's-new', '继续')) }))
    vi.spyOn(useTaskStore(), 'subscribe').mockImplementation(() => undefined)
    await submit(first, '分析这份表格')
    first.unmount()

    const back = await mountChat()
    expect(back.findComponent(TaskComposer).props('submitting')).toBe(true)
    expect(back.findAllComponents(RunMessageList).at(-1)!.props('answeringQuestions')).toBe(true)
    await submit(back, '分析这份表格')
    back.findAllComponents(RunMessageList).at(-1)!.vm.$emit('answer-questions', '本月')
    await flushPromises()
    expect(start).toHaveBeenCalledTimes(1)

    api.getAgentConversation.mockResolvedValue(conversation({ items: [segment('s-new', 'r-next', '分析这份表格', '2026-10-23T09:00:00.000Z')] }))
    done()
    await flushPromises()
    expect(back.findComponent(TaskComposer).props('submitting')).toBe(false)
    expect(api.getRun).toHaveBeenCalledWith('r-next')
  })

  it('sends files picked from 我的文件 as references, within the 5-file limit together with uploads', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    const store = useTaskStore()
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue(run('r-next', 's-new', '继续'))
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)

    const composer = wrapper.findComponent(TaskComposer)
    composer.vm.$emit('pick-my-files', 2)
    await flushPromises()
    const picker = wrapper.findComponent(MyFilesPicker)
    expect(picker.props()).toMatchObject({ open: true, remaining: 3, referencedIds: [] })
    picker.vm.$emit('confirm', [{ fileId: 'f-1', name: '差旅制度.pdf', version: null }])
    await flushPromises()
    expect(wrapper.get('[data-testid="referenced-artifacts"]').text()).toContain('差旅制度.pdf')
    expect(composer.props('reservedFileCount')).toBe(1)

    await submit(wrapper, '按制度检查')
    expect(start).toHaveBeenCalledWith('s-new', { prompt: '按制度检查', attachments: [], referencedFileIds: ['f-1'] })
    expect(wrapper.find('[data-testid="referenced-artifacts"]').exists()).toBe(false)
  })

  function list(wrapper: Awaited<ReturnType<typeof mountChat>>, sessionId: string) {
    const index = wrapper.findAll('.collab-segment').findIndex(item => item.attributes('data-session-id') === sessionId)
    return wrapper.findAllComponents(RunMessageList)[index]!
  }

  async function removeRound(wrapper: Awaited<ReturnType<typeof mountChat>>, sessionId: string, messageId: string) {
    const messages = list(wrapper, sessionId)
    const message = (messages.props('task') as TaskRun).messages.find(item => item.id === messageId)!
    messages.vm.$emit('remove-round', message)
    await flushPromises()
  }

  it('offers “⋯ → 删除” under questions and answers instead of a remove icon on the divider', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const wrapper = await mountChat()
    expect(wrapper.find('.collab-segment__remove').exists()).toBe(false)
    expect(wrapper.findAll('[aria-label="更多：提问"]')).toHaveLength(2)
    expect(wrapper.findAll('[aria-label="更多：回答"]')).toHaveLength(2)
  })

  it('deletes one round after confirmation and rereads the rest of that session', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    api.removeConversationRound.mockResolvedValue({ sessionId: 's-old', runId: 'r-old', removedMessageIds: ['r-old-q', 'r-old-a'], title: '上周库存', sessionArchived: false })
    const wrapper = await mountChat()
    api.getRun.mockClear()
    await removeRound(wrapper, 's-old', 'r-old-a')
    expect(messageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('提问和回答会一起删除'), '删除这轮对话？', expect.objectContaining({ confirmButtonText: '删除' }))
    expect(api.removeConversationRound).toHaveBeenCalledWith('s-old', 'r-old-a')
    expect(api.listConversationTargets).toHaveBeenCalled()
    expect(wrapper.emitted('session-removed')).toBeUndefined()
    expect(wrapper.findAll('.collab-segment')).toHaveLength(2)
  })

  it('shows the previous round when the newest round of a session is deleted', async () => {
    api.getAgentConversation.mockResolvedValue(conversation({ items: [segment('s-new', 'r-new', '本周库存', '2026-10-22T09:00:00.000Z')] }))
    api.getRun.mockImplementation(async (id: string) => ({
      ...run(id, 's-new', id),
      threadRuns: [{ runId: 'r-earlier', status: 'succeeded', stoppedBy: null }, { runId: 'r-new', status: 'failed', stoppedBy: null }],
    }))
    api.removeConversationRound.mockResolvedValue({ sessionId: 's-new', runId: 'r-new', removedMessageIds: ['r-new-q'], title: '本周库存', sessionArchived: false })
    const wrapper = await mountChat()
    await removeRound(wrapper, 's-new', 'r-new-q')
    expect(api.getRun).toHaveBeenLastCalledWith('r-earlier')
    expect((list(wrapper, 's-new').props('task') as TaskRun).id).toBe('r-earlier')
  })

  it('rereads the conversation when the newest round goes and no earlier round is listed', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    api.removeConversationRound.mockResolvedValue({ sessionId: 's-new', runId: 'r-new', removedMessageIds: ['r-new-q'], title: '本周库存', sessionArchived: false })
    const wrapper = await mountChat()
    api.getAgentConversation.mockClear()
    await removeRound(wrapper, 's-new', 'r-new-q')
    expect(api.getAgentConversation).toHaveBeenCalledTimes(1)
  })

  it('removes the session once its last round is deleted and stops continuing it', async () => {
    api.getAgentConversation
      .mockResolvedValueOnce(conversation())
      .mockResolvedValueOnce(conversation({ items: [segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')], continueSessionId: null }))
    api.removeConversationRound.mockResolvedValue({ sessionId: 's-new', runId: 'r-new', removedMessageIds: ['r-new-q', 'r-new-a'], title: '本周库存', sessionArchived: true })
    const wrapper = await mountChat()
    await removeRound(wrapper, 's-new', 'r-new-q')
    expect(wrapper.findAll('.collab-segment').map(item => item.attributes('data-session-id'))).toEqual(['s-old'])
    expect(wrapper.emitted('session-removed')).toEqual([['s-new']])
    const store = useTaskStore()
    const create = vi.spyOn(store, 'createTask').mockResolvedValue(run('r-first', 's-first', '你好'))
    const start = vi.spyOn(store, 'startRunWithSessionFiles')
    await submit(wrapper, '你好')
    expect(create).toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('stops continuing an emptied session even when the refresh afterwards fails', async () => {
    api.getAgentConversation.mockResolvedValueOnce(conversation()).mockRejectedValueOnce(new Error('网络失败'))
    api.removeConversationRound.mockResolvedValue({ sessionId: 's-new', runId: 'r-new', removedMessageIds: ['r-new-q'], title: '', sessionArchived: true })
    const wrapper = await mountChat()
    await removeRound(wrapper, 's-new', 'r-new-q')
    expect(notifyActionFailure).toHaveBeenCalledWith('刷新对话', expect.any(String), expect.any(Error), expect.any(String))
    const store = useTaskStore()
    const create = vi.spyOn(store, 'createTask').mockResolvedValue(run('r-first', 's-first', '你好'))
    const start = vi.spyOn(store, 'startRunWithSessionFiles')
    api.getAgentConversation.mockResolvedValue(conversation({ items: [segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')], continueSessionId: null }))
    await submit(wrapper, '你好')
    expect(create).toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('does not bring an emptied session back when an earlier refresh arrives late', async () => {
    let resolveStale: (value: AgentConversation) => void = () => undefined
    api.getAgentConversation
      .mockResolvedValueOnce(conversation())
      .mockReturnValueOnce(new Promise<AgentConversation>(resolve => { resolveStale = resolve }))
      .mockResolvedValueOnce(conversation({ items: [], continueSessionId: null }))
    api.removeConversationRound.mockImplementation(async (sessionId: string) => ({ sessionId, runId: null, removedMessageIds: ['x'], title: '', sessionArchived: true }))
    const wrapper = await mountChat()
    void removeRound(wrapper, 's-new', 'r-new-q')
    await flushPromises()
    await removeRound(wrapper, 's-old', 'r-old-q')
    resolveStale(conversation({ items: [segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')], continueSessionId: 's-old' }))
    await flushPromises()
    expect(wrapper.findAll('.collab-segment')).toHaveLength(0)
  })

  it('greys out deleting while a message is being sent', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    const store = useTaskStore()
    let finish: (task: TaskRun) => void = () => undefined
    vi.spyOn(store, 'startRunWithSessionFiles').mockReturnValue(new Promise<TaskRun>(resolve => { finish = resolve }))
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    const wrapper = await mountChat()
    wrapper.findComponent(TaskComposer).vm.$emit('submit', { prompt: '再看看', files: [], workspaceId: '', mentions: [], confirm: vi.fn() })
    await flushPromises()
    expect(list(wrapper, 's-old').props('removing')).toBe(true)
    finish(run('r-next', 's-new', '再看看'))
    await flushPromises()
    expect(list(wrapper, 's-old').props('removing')).toBe(false)
  })

  it('keeps the round when the deletion is not confirmed', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    messageBox.confirm.mockRejectedValue('cancel')
    const wrapper = await mountChat()
    await removeRound(wrapper, 's-old', 'r-old-q')
    expect(api.removeConversationRound).not.toHaveBeenCalled()
  })

  it('reports a failed deletion and keeps the session', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    api.removeConversationRound.mockRejectedValue(new Error('这一轮还在运行，请先停止'))
    const wrapper = await mountChat()
    await removeRound(wrapper, 's-old', 'r-old-q')
    expect(notifyActionFailure).toHaveBeenCalledWith('删除', '这轮对话', expect.any(Error))
    expect(wrapper.findAll('.collab-segment')).toHaveLength(2)
  })

  it('greys out only the running round, with the reason', async () => {
    api.getAgentConversation.mockResolvedValue(conversation())
    api.getRun.mockImplementation(async (id: string) => ({
      ...run(id, id === 'r-new' ? 's-new' : 's-old', id), status: id === 'r-new' ? 'running' : 'succeeded',
    }))
    const wrapper = await mountChat()
    const menus = (sessionId: string) => list(wrapper, sessionId).findAllComponents(DeleteMoreMenu)
    expect(menus('s-new').every(menu => menu.props('disabled') && menu.props('disabledReason') === '运行中')).toBe(true)
    expect(menus('s-old').every(menu => !menu.props('disabled'))).toBe(true)
  })

  it('opens a new session when nothing can be continued', async () => {
    api.getAgentConversation.mockResolvedValue(conversation({ continueSessionId: null }))
    const wrapper = await mountChat()
    expect(wrapper.get('[data-testid="new-session-notice"]').text()).toContain('发送后将开始新的对话')
    const store = useTaskStore()
    const create = vi.spyOn(store, 'createTask').mockResolvedValue(run('r-first', 's-first', '你好'))
    const start = vi.spyOn(store, 'startRunWithSessionFiles')
    await submit(wrapper, '你好')
    expect(create).toHaveBeenCalledWith('你好', [], undefined, undefined, 'agent-x', [])
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps history readable but blocks sending when the AI colleague is unavailable', async () => {
    api.getAgentConversation.mockResolvedValue(conversation({
      agent: { id: 'agent-x', name: '库存助手', description: '', version: '1.0.0', available: false },
      continueSessionId: null,
    }))
    const wrapper = await mountChat()
    expect(wrapper.findComponent(TaskComposer).exists()).toBe(false)
    expect(wrapper.get('[data-testid="agent-unavailable-notice"]').text()).toContain('当前不可用')
    expect(wrapper.text()).toContain('回答：上周')
  })

  it('welcomes a first conversation and loads earlier sessions on demand', async () => {
    api.getAgentConversation.mockResolvedValueOnce(conversation({ items: [], continueSessionId: null }))
    const empty = await mountChat()
    expect(empty.text()).toContain('开始与 库存助手 对话')
    empty.unmount()

    api.getAgentConversation
      .mockResolvedValueOnce(conversation({ items: [segment('s-new', 'r-new', '本周库存', '2026-10-22T09:00:00.000Z')], nextCursor: 'c1' }))
      .mockResolvedValueOnce(conversation({ items: [segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')], nextCursor: null }))
    const wrapper = await mountChat()
    expect(wrapper.findAll('.collab-segment')).toHaveLength(1)
    await wrapper.get('.thread-earlier').trigger('click')
    await flushPromises()
    expect(api.getAgentConversation).toHaveBeenLastCalledWith('agent-x', 'c1')
    expect(wrapper.findAll('.collab-segment').map(item => item.attributes('data-session-id'))).toEqual(['s-old', 's-new'])
    expect(wrapper.find('.thread-earlier').exists()).toBe(false)
  })

  it('pages back to a linked session and scrolls to it', async () => {
    api.getAgentConversation
      .mockResolvedValueOnce(conversation({ items: [segment('s-new', 'r-new', '本周库存', '2026-10-22T09:00:00.000Z')], nextCursor: 'c1' }))
      .mockResolvedValueOnce(conversation({ items: [segment('s-old', 'r-old', '上周库存', '2026-10-15T09:00:00.000Z')], nextCursor: null }))
    await mountChat({ focusSessionId: 's-old' })
    expect(api.getAgentConversation).toHaveBeenCalledTimes(2)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })
})

describe('CollabAgentChat: 选用 Skill 开始新会话（MODE-E2E-18）', () => {
  const skill = { id: 'skill-report', name: '区域汇总', version: '1.0.0', category: '文件', description: '', owner: '', testPrompt: '', updatedAt: '' }
  beforeEach(() => {
    setActivePinia(createPinia())
    Object.values(api).forEach(fn => fn.mockReset())
    api.listConversationTargets.mockResolvedValue({ items: [], nextCursor: null })
    api.getRun.mockImplementation(async (id: string) => run(id, id === 'r-new' ? 's-new' : 's-old', id === 'r-new' ? '本周' : '上周'))
    api.getAgentConversation.mockResolvedValue(conversation())
    api.getSkills.mockResolvedValue([skill])
    const auth = useAuthStore()
    vi.spyOn(auth, 'user', 'get').mockReturnValue({ id: 'U1', name: '林岚', title: '', department: '', avatarText: '林', role: 'employee'})
    Element.prototype.scrollIntoView = vi.fn()
    Element.prototype.scrollTo = vi.fn()
  })

  it('shows the Skill chip and starts a new session with it, letting the server pick the AI colleague', async () => {
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    expect(wrapper.get('[aria-label="已选择 Skill"]').text()).toContain('@区域汇总')
    expect(wrapper.get('[data-testid="skill-session-notice"]').text()).toContain('发送后将开始新的对话')
    expect(wrapper.find('[data-testid="new-session-notice"]').exists()).toBe(false)
    const store = useTaskStore()
    const create = vi.spyOn(store, 'createTask').mockResolvedValue(run('r-skill', 's-skill', '汇总'))
    const start = vi.spyOn(store, 'startRunWithSessionFiles')
    api.resolveConversation.mockResolvedValue({ type: 'agent', agentId: 'agent-x', sessionId: 's-skill' })
    const confirm = await submit(wrapper, '按区域汇总')
    // 与工作模式“新对话”相同：不指定 AI 同事（第 5 个参数），由服务端选出能提供该 Skill 工具的一位。
    expect(create).toHaveBeenCalledWith('按区域汇总', [], undefined, undefined, undefined, [], 'skill-report@1.0.0', undefined, [], [])
    expect(start).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalled()
    expect(api.resolveConversation).toHaveBeenCalledWith('r-skill')
    expect(wrapper.emitted('skill-cleared')).toHaveLength(1)
    expect(wrapper.emitted('open-agent')).toBeUndefined()
  })

  it('moves to the AI colleague the server picked when it is not this chat', async () => {
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    const store = useTaskStore()
    vi.spyOn(store, 'createTask').mockResolvedValue(run('r-skill', 's-skill', '汇总'))
    api.resolveConversation.mockResolvedValue({ type: 'agent', agentId: 'agent-search', sessionId: 's-skill' })
    await submit(wrapper, '按区域汇总')
    expect(wrapper.emitted('open-agent')).toEqual([['agent-search', 's-skill']])
    expect(wrapper.emitted('skill-cleared')).toBeUndefined()
  })

  it('keeps the knowledge-base choice for the new session instead of the one it would have continued', async () => {
    api.getKnowledgeStatus.mockResolvedValue({ enabled: true, level: 'bases' })
    api.getSessionKnowledgeBases.mockResolvedValue([{ id: 'kb-old', name: '旧选择', available: true }])
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    expect(api.getSessionKnowledgeBases).not.toHaveBeenCalled()
    await wrapper.setProps({ skillId: undefined })
    await flushPromises()
    expect(api.getSessionKnowledgeBases).toHaveBeenCalledWith('s-new')
  })

  it('continues the latest session again once the Skill is removed', async () => {
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    await wrapper.setProps({ skillId: undefined })
    await flushPromises()
    expect(wrapper.find('[aria-label="已选择 Skill"]').exists()).toBe(false)
    const store = useTaskStore()
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue(run('r-next', 's-new', '继续'))
    const create = vi.spyOn(store, 'createTask')
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    await submit(wrapper, '继续')
    expect(start).toHaveBeenCalledWith('s-new', { prompt: '继续', attachments: [], referencedFileIds: [] })
    expect(create).not.toHaveBeenCalled()
  })

  it('prefills the Skill’s suggested question only when it has one', async () => {
    api.getSkills.mockResolvedValue([{ ...skill, testPrompt: '按区域汇总本月金额' }])
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('按区域汇总本月金额')
    expect(wrapper.find('[data-testid="recommendation-prefill-notice"]').exists()).toBe(false)
  })

  it('asks the page to drop the Skill when its chip is removed', async () => {
    const wrapper = await mountChat({ skillId: 'skill-report@1.0.0' })
    await wrapper.get('[aria-label="移除已选择 Skill"]').trigger('click')
    expect(wrapper.emitted('skill-cleared')).toHaveLength(1)
  })

  it('ignores a Skill the employee cannot see and continues as usual', async () => {
    const wrapper = await mountChat({ skillId: 'skill-hidden' })
    expect(wrapper.find('[aria-label="已选择 Skill"]').exists()).toBe(false)
    const store = useTaskStore()
    const start = vi.spyOn(store, 'startRunWithSessionFiles').mockResolvedValue(run('r-next', 's-new', '继续'))
    vi.spyOn(store, 'subscribe').mockImplementation(() => undefined)
    await submit(wrapper, '继续')
    expect(start).toHaveBeenCalled()
    expect(useContentStore().skills.map(item => item.id)).toEqual(['skill-report'])
  })

  it('refreshes app shortcuts when an app-developer run finishes, and skips for other agents', async () => {
    const runningTask = { ...run('r-new', 's-new', '做个报名表'), status: 'running' as const }
    api.getAgentConversation.mockResolvedValue(conversation({
      agent: { id: APP_DEVELOPER_AGENT_ID, name: '应用开发专家', description: '制作应用', version: '1.0.0', available: true },
    }))
    api.getRun.mockImplementation(async (id: string) => id === 'r-new' ? runningTask : run(id, 's-old', '上周'))
    api.listAppShortcuts.mockResolvedValue({
      items: [{
        id: 's1', appKey: 'team-signup', name: '团建报名', url: 'https://ferry.example.com/apps/team-signup',
        description: '', sourceSessionId: 's-new', sourceRunId: 'r-new', createdAt: '', updatedAt: '',
      }],
    })

    await mountChat({ agentId: APP_DEVELOPER_AGENT_ID })
    const taskStore = useTaskStore()
    const appShortcuts = useAppShortcutsStore()
    expect(api.listAppShortcuts).not.toHaveBeenCalled()

    taskStore.getTask('r-new')!.status = 'succeeded'
    await flushPromises()
    expect(api.listAppShortcuts).toHaveBeenCalledTimes(1)
    expect(appShortcuts.hasItems).toBe(true)

    // 普通 AI 同事完成时不刷新个人应用目录。
    api.listAppShortcuts.mockClear()
    const otherRunning = { ...run('r-other', 's-other', '查库存'), status: 'running' as const }
    api.getAgentConversation.mockResolvedValue(conversation({
      items: [segment('s-other', 'r-other', '查库存', '2026-10-22T09:00:00.000Z')],
      continueSessionId: 's-other',
    }))
    api.getRun.mockResolvedValue(otherRunning)
    await mountChat({ agentId: 'agent-x' })
    taskStore.getTask('r-other')!.status = 'succeeded'
    await flushPromises()
    expect(api.listAppShortcuts).not.toHaveBeenCalled()
  })
})
