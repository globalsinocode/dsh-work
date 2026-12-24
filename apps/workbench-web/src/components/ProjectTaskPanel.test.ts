import ElementPlus, { ElMessageBox } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { WorkbenchApiError, workbenchApi } from '@/api/client'
import type { ProjectTask, ProjectTaskPage, WorkspaceAgentMember, WorkspaceMember } from '@/types/domain'
import ProjectTaskEditorDialog from './ProjectTaskEditorDialog.vue'
import ProjectTaskPanel from './ProjectTaskPanel.vue'

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
const route = vi.hoisted(() => ({ name: 'workspace-detail' as string, params: {} as Record<string, string> }))
vi.mock('vue-router', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    useRouter: () => router,
    useRoute: () => route,
    RouterLink: defineComponent({
      props: { to: { type: [String, Object], required: true } },
      setup(props, { slots, attrs }) {
        return () => h('a', { ...attrs, href: String(props.to) }, slots.default?.())
      },
    }),
    RouterView: defineComponent({
      setup() {
        return () => h('div', { 'data-testid': 'router-view-stub' })
      },
    }),
  }
})

const members: WorkspaceMember[] = [
  { userId: 'u-owner', displayName: '林岚', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z' },
  { userId: 'u-member', displayName: '苏晚', role: 'member', joinedAt: '2026-09-02T00:00:00.000Z' },
]
const agents: WorkspaceAgentMember[] = [{
  id: 'wam-1', agentId: 'agent-1', name: '缺货分析助手', description: '', status: 'available',
  version: 'v1', addedBy: '林岚', createdAt: '2026-09-05T00:00:00.000Z', allowedActions: ['start_conversation'],
}]

function task(overrides: Partial<ProjectTask> = {}): ProjectTask {
  return {
    id: 'ptask-1',
    title: '分析缺货原因',
    description: '列出前三个原因',
    createdBy: { userId: 'u-owner', displayName: '林岚' },
    follower: { userId: 'u-owner', displayName: '林岚' },
    assignee: { type: 'agent', agentMemberId: 'wam-1', name: '缺货分析助手' },
    status: 'todo',
    sessionId: null,
    latestRunId: null,
    latestRunStatus: null,
    latestRunAt: null,
    schedule: { kind: 'daily', timezone: 'Asia/Shanghai', timeOfDay: '09:00' },
    scheduleState: 'active',
    scheduleReason: null,
    nextRunAt: null,
    inputFiles: [],
    deliverableFiles: [],
    completionNote: null,
    completedAt: null,
    progress: null,
    progressUpdatedAt: null,
    dueDate: null,
    createdAt: '2026-09-10T00:00:00.000Z',
    updatedAt: '2026-09-10T00:00:00.000Z',
    allowedActions: ['edit', 'remove', 'start'],
    ...overrides,
  }
}

function page(items: ProjectTask[], nextCursor: string | null = null): ProjectTaskPage {
  return { items, nextCursor, total: items.length }
}

/** 新建任务弹窗：入口在群组标题行（宿主调用 openCreate）。 */
function mountEditor() {
  return mount(ProjectTaskEditorDialog, {
    props: { workspaceId: 'ws-team', workspaceName: '供应链项目', members, agentMembers: agents, files: [] },
    global: { plugins: [ElementPlus] },
    attachTo: document.body,
  })
}

function mountPanel(props: Record<string, unknown> = {}) {
  return mount(ProjectTaskPanel, {
    props: {
      workspaceId: 'ws-team',
      workspaceName: '供应链项目',
      canWrite: true,
      members,
      agentMembers: agents,
      files: [],
      ...props,
    },
    global: { plugins: [ElementPlus] },
  })
}

describe('ProjectTaskPanel（项目空间 S1）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    router.push.mockReset()
    router.replace.mockReset()
    route.name = 'workspace-detail'
    route.params = {}
    vi.spyOn(workbenchApi, 'listProjectTaskEvents').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'listProjectTasks').mockResolvedValue(page([]))
  })

  it('shows an empty state and reports the count; 新建任务固定在群组标题行，面板内不重复', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('还没有任务')
    expect(wrapper.find('[data-testid="project-task-create"]').exists()).toBe(false)
    expect(wrapper.emitted('count')?.at(-1)).toEqual([0])
  })

  it('hides every write entry for read-only members', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({ allowedActions: [] })]))
    const wrapper = mountPanel({ canWrite: false })
    await flushPromises()
    expect(wrapper.find('[data-testid="project-task-create"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid="project-task-row"] button')).toHaveLength(0)
    // 只读时状态圈只是标记，行仍可点开。
    expect(wrapper.get('[data-testid="project-task-mark"]').element.tagName).toBe('SPAN')
    expect(wrapper.find('[data-testid="project-task-open"]').exists()).toBe(true)
  })

  it('hides task write actions as soon as the space becomes read-only and reloads the list', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({ allowedActions: ['edit', 'remove', 'start', 'complete'] })]))
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.find('[data-testid="project-task-primary"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="project-task-row-more"]').exists()).toBe(true)

    // 归档后服务端不再给写动作；重新拉取前写入口也不能留在页面上。
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({ allowedActions: [] })]))
    await wrapper.setProps({ canWrite: false })
    expect(wrapper.findAll('[data-testid="project-task-row"] button')).toHaveLength(0)
    await flushPromises()
    expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-testid="project-task-row"] button')).toHaveLength(0)
  })

  it('TK-S1：按 进行中 / 未开始 / 已完成 分组，已完成默认收起，组内需要处理的排在最前', async ({ onTestFinished }) => {
    // 夹具的 12 月 20 日截止任务尚未逾期，固定日期以免分组测试随日历变化。
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T04:00:00Z') })
    onTestFinished(() => { vi.useRealTimers() })
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([
      task({ id: 't1', title: '每日缺货汇总', status: 'in_progress', sessionId: 's1', latestRunId: 'r1', latestRunStatus: 'succeeded', latestRunAt: '2026-09-10T01:00:00.000Z', allowedActions: [] }),
      task({
        id: 't2', title: '每周竞品价格', status: 'in_progress', sessionId: 's2', latestRunId: 'r2', latestRunStatus: 'failed',
        schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', timeOfDay: '09:00', weekdays: [1] },
        scheduleState: 'paused', scheduleReason: 'consecutive_failures', allowedActions: [],
      }),
      task({ id: 't4', title: '确认预算模板', assignee: { type: 'employee', userId: 'u-member', displayName: '苏晚' }, schedule: null, scheduleState: null, dueDate: '2026-12-20', allowedActions: [] }),
      task({
        id: 't3', title: '整理供应商名单', status: 'done', completionNote: '已分组', completedAt: '2026-12-09T08:00:00.000Z',
        assignee: { type: 'employee', userId: 'u-owner', displayName: '林岚' }, schedule: null, scheduleState: null, allowedActions: [],
      }),
    ]))
    const wrapper = mountPanel()
    await flushPromises()
    const groups = wrapper.findAll('[data-testid="project-task-group"]')
    expect(groups.map(group => group.attributes('data-status'))).toEqual(['in_progress', 'todo', 'done'])
    expect(groups.map(group => group.get('[data-testid="project-task-group-toggle"]').text().replace(/\s+/g, ' '))).toEqual(['进行中 2', '未开始 1', '已完成 1'])
    // 定时暂停的排在组首，副信息说明原因；时间写成“每周一 09:00 执行”。
    const inProgress = groups[0]!.findAll('[data-testid="project-task-row"]')
    expect(inProgress.map(row => row.get('[data-testid="project-task-open"]').text())).toEqual(['每周竞品价格', '每日缺货汇总'])
    expect(inProgress[0]!.get('[data-testid="project-task-secondary"]').text()).toBe('连续失败 3 次，定时已暂停')
    expect(inProgress[0]!.get('[data-testid="project-task-time"]').text()).toBe('每周一 09:00 执行')
    expect(inProgress[1]!.get('[data-testid="project-task-time"]').text()).toBe('每天 09:00 执行')
    // 负责人不加“Agent ·”前缀，靠头像区分。
    expect(wrapper.text()).not.toContain('Agent ·')
    expect(groups[1]!.get('[data-testid="project-task-time"]').text()).toMatch(/12月20日 截止$/)
    // 已完成组默认收起，展开后显示完成日期与完成说明。
    expect(groups[2]!.findAll('[data-testid="project-task-row"]')).toHaveLength(0)
    await groups[2]!.get('[data-testid="project-task-group-toggle"]').trigger('click')
    const done = wrapper.findAll('[data-testid="project-task-group"]')[2]!
    expect(done.get('[data-testid="project-task-time"]').text()).toMatch(/12月9日 完成$/)
    expect(done.get('[data-testid="project-task-secondary"]').text()).toBe('已分组')
    expect(wrapper.emitted('count')?.at(-1)).toEqual([4])
  })

  it('TK-S1：“我负责的”只留本人负责的员工任务', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([
      task({ id: 't1', title: 'Agent 任务' }),
      task({ id: 't2', title: '我的任务', assignee: { type: 'employee', userId: 'u-owner', displayName: '林岚' }, schedule: null, scheduleState: null }),
      task({ id: 't3', title: '同事的任务', assignee: { type: 'employee', userId: 'u-member', displayName: '苏晚' }, schedule: null, scheduleState: null }),
    ]))
    const wrapper = mountPanel({ currentUserId: 'u-owner' })
    await flushPromises()
    expect(wrapper.findAll('[data-testid="project-task-row"]')).toHaveLength(3)
    await wrapper.get('[data-testid="project-task-filter-mine"]').trigger('click')
    expect(wrapper.findAll('[data-testid="project-task-open"]').map(link => link.text())).toEqual(['我的任务'])
    // 没有当前用户时不显示筛选。
    const anonymous = mountPanel()
    await flushPromises()
    expect(anonymous.find('[data-testid="project-task-filter-mine"]').exists()).toBe(false)
  })

  it('TK-S1：行内只有一个情境主操作，没有“开始处理”；编辑、标记完成、移除收进 ⋯', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([
      task({ id: 't1', status: 'in_progress', latestRunId: 'r1', latestRunStatus: 'failed', latestRunAt: '2026-09-10T01:00:00.000Z', allowedActions: ['edit', 'remove', 'start', 'complete'] }),
      task({ id: 't2', assignee: { type: 'employee', userId: 'u-owner', displayName: '林岚' }, schedule: null, scheduleState: null, allowedActions: ['edit', 'remove', 'set_status', 'complete'] }),
    ]))
    const wrapper = mountPanel()
    await flushPromises()
    const rows = wrapper.findAll('[data-testid="project-task-row"]')
    expect(rows[0]!.get('[data-testid="project-task-primary"]').text()).toBe('重试')
    expect(rows[1]!.find('[data-testid="project-task-primary"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('开始处理')
    const menu = rows[1]!.findComponent({ name: 'ElDropdown' })
    expect(menu.findAllComponents({ name: 'ElDropdownItem' }).map(item => item.text())).toEqual(['编辑任务', '标记完成', '移除任务'])
  })
  it('creates a task for a colleague and offers all employees and available Agents', async () => {
    const create = vi.spyOn(workbenchApi, 'createProjectTask').mockResolvedValue(task())
    const wrapper = mountEditor()
    ;(wrapper.vm as unknown as { openCreate: () => void }).openCreate()
    await flushPromises()

    const vm = wrapper.vm as unknown as {
      editor: { assignee: string }
      employeeOptions: Array<{ label: string }>
      agentOptions: Array<{ label: string }>
    }
    expect(vm.employeeOptions.map(option => option.label)).toEqual(['林岚', '苏晚'])
    expect(vm.agentOptions.map(option => option.label)).toEqual(['缺货分析助手'])

    await wrapper.get('input[data-testid="project-task-title"]').setValue('  整理供应商名单  ')
    vm.editor.assignee = 'employee:u-owner'
    await wrapper.get('[data-testid="project-task-save"]').trigger('click')
    await flushPromises()

    expect(create).toHaveBeenCalledWith('ws-team', {
      title: '整理供应商名单',
      description: '',
      assignee: { type: 'employee', id: 'u-owner' },
      inputFileIds: [],
      dueDate: null,
    })
    expect(wrapper.emitted('saved')?.at(-1)).toEqual([task(), false])
  })

  it('S4：新建 Agent 任务带执行规则，可“保存并立即执行”', async () => {
    const create = vi.spyOn(workbenchApi, 'createProjectTask')
      .mockResolvedValue(task({ status: 'in_progress', sessionId: 'session-3', latestRunId: 'run-3' }))
    const wrapper = mountEditor()
    ;(wrapper.vm as unknown as { openCreate: () => void }).openCreate()
    await flushPromises()
    const vm = wrapper.vm as unknown as { editor: { assignee: string; schedule: { mode: string; timeOfDay: string; weekdays: number[] } } }
    await wrapper.get('input[data-testid="project-task-title"]').setValue('每日缺货汇总')
    vm.editor.assignee = 'agent:wam-1'
    await flushPromises()
    expect(wrapper.find('[data-testid="project-task-schedule-editor"]').exists()).toBe(true)
    // 新建 Agent 任务默认手动执行。
    expect(vm.editor.schedule).toEqual({ mode: 'manual', timeOfDay: '09:00', weekdays: [1] })
    vm.editor.schedule.mode = 'weekdays'
    vm.editor.schedule.timeOfDay = '18:00'
    await flushPromises()
    await wrapper.get('[data-testid="project-task-save-run"]').trigger('click')
    await flushPromises()
    expect(create).toHaveBeenCalledWith('ws-team', expect.objectContaining({
      assignee: { type: 'agent', id: 'wam-1' },
      schedule: { kind: 'weekly', timeOfDay: '18:00', weekdays: [1, 2, 3, 4, 5] },
      startNow: true,
    }))
    expect(wrapper.emitted('saved')?.at(-1)?.[1]).toBe(true)
  })

  it('定时暂停的 Agent 任务：主操作是“恢复定时”，⋯ 里仍可重试（列表与详情）', async () => {
    const paused = task({
      status: 'in_progress', sessionId: 'session-9', latestRunId: 'run-9', latestRunStatus: 'failed',
      scheduleState: 'paused', scheduleReason: 'consecutive_failures', allowedActions: ['edit', 'remove', 'start', 'complete', 'resume'],
    })
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([paused]))
    const start = vi.spyOn(workbenchApi, 'startProjectTask').mockResolvedValue(task({ status: 'in_progress', sessionId: 'session-9' }))
    const list = mountPanel()
    await flushPromises()
    expect(list.get('[data-testid="project-task-primary"]').text()).toBe('恢复定时')
    const rowMenu = list.findComponent({ name: 'ElDropdown' })
    expect(rowMenu.findAllComponents({ name: 'ElDropdownItem' }).map(item => item.text())).toEqual(['重试', '编辑任务', '标记完成', '移除任务'])
    rowMenu.vm.$emit('command', 'run')
    await flushPromises()
    expect(start).toHaveBeenCalledWith('ws-team', 'ptask-1', expect.any(String), undefined)
    list.unmount()

    route.name = 'collab-group-task-thread'
    route.params = { id: 'ws-team', taskId: 'ptask-1', conversationId: 'session-9' }
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(paused)
    const detail = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(detail.get('[data-testid="project-task-primary-resume"]').text()).toBe('恢复定时')
    expect(detail.findComponent({ name: 'ElDropdown' }).findAllComponents({ name: 'ElDropdownItem' }).map(item => item.text()))
      .toEqual(['重试', '编辑任务', '标记完成', '移除任务'])
  })

  it('“停止”按任务的可用操作判断；停止被拒绝时刷新并通知宿主', async () => {
    route.name = 'collab-group-task-thread'
    route.params = { id: 'ws-team', taskId: 'ptask-1', conversationId: 'session-9' }
    const running = task({ status: 'in_progress', sessionId: 'session-9', latestRunId: 'run-9', latestRunStatus: 'running' })
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue({ ...running, allowedActions: [] })
    const readonly = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(readonly.find('[data-testid="project-task-primary-stop"]').exists()).toBe(false)
    readonly.unmount()

    vi.mocked(workbenchApi.getProjectTask).mockResolvedValue(running)
    vi.spyOn(workbenchApi, 'cancelRun').mockRejectedValue(new WorkbenchApiError({ code: 'authorization_denied', message: '工作空间已归档' }, 403, ''))
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    vi.mocked(workbenchApi.listProjectTasks).mockClear()
    await wrapper.get('[data-testid="project-task-primary-stop"]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('stale')).toHaveLength(1)
    expect(workbenchApi.listProjectTasks).toHaveBeenCalled()
  })

  it('S4：暂停的定时执行可恢复（行内常驻“恢复定时”）', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([
      task({ scheduleState: 'paused', scheduleReason: 'consecutive_failures', allowedActions: ['resume'] }),
    ]))
    const resume = vi.spyOn(workbenchApi, 'resumeProjectTaskSchedule').mockResolvedValue(task())
    const wrapper = mountPanel()
    await flushPromises()
    const button = wrapper.get('[data-testid="project-task-primary"]')
    expect(button.text()).toBe('恢复定时')
    expect(button.classes()).toContain('is-sticky')
    await button.trigger('click')
    await flushPromises()
    expect(resume).toHaveBeenCalledWith('ws-team', 'ptask-1')
  })

  it('starts an Agent task and opens its task thread', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task()]))
    const start = vi.spyOn(workbenchApi, 'startProjectTask')
      .mockResolvedValue(task({ status: 'in_progress', sessionId: 'session-9', latestRunId: 'run-9', allowedActions: [] }))
    const wrapper = mountPanel()
    await flushPromises()
    const startButton = wrapper.findAll('button').find(button => button.text() === '立即执行')
    expect(startButton).toBeTruthy()
    await startButton!.trigger('click')
    await flushPromises()
    // 从表格启动不带补充要求（第 4 个参数只在任务对话里“交给 Agent”时传入）。
    expect(start).toHaveBeenCalledWith('ws-team', 'ptask-1', expect.stringMatching(/^project-task-start-ptask-1-/), undefined)
    expect(router.push).toHaveBeenCalledWith('/c/chats/group/ws-team/tasks/ptask-1/thread/session-9')
  })

  it('links each task title to its detail inside the 任务 tab', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task()]))
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.get('[data-testid="project-task-open"]').attributes('href')).toBe('/c/chats/group/ws-team/tasks/ptask-1')
  })

  it('任务详情：两类任务都直接打开任务对话；标题下是状态标签与任务说明，任务信息就地显示', async () => {
    route.name = 'collab-group-task'
    route.params = { id: 'ws-team', taskId: 'ptask-1' }
    const get = vi.spyOn(workbenchApi, 'getProjectTask')
      .mockResolvedValue(task({ status: 'in_progress', sessionId: 'session-9', latestRunId: 'run-9', allowedActions: ['start', 'edit'] }))
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(get).toHaveBeenCalledWith('ws-team', 'ptask-1')
    expect(workbenchApi.listProjectTaskEvents).toHaveBeenCalledWith('ws-team', 'ptask-1')
    expect(wrapper.find('[data-testid="project-task-row"]').exists()).toBe(false)
    const detail = wrapper.get('[data-testid="project-task-detail"]')
    expect(detail.text()).toContain('分析缺货原因')
    expect(wrapper.get('[data-testid="project-task-back"]').attributes('href')).toBe('/c/chats/group/ws-team?tab=tasks')
    expect(wrapper.get('[data-testid="project-task-detail-status"]').text()).toBe('进行中')
    expect(wrapper.get('[data-testid="project-task-description"]').text()).toBe('列出前三个原因')
    expect(wrapper.get('[data-testid="project-task-primary-start"]').text()).toBe('立即执行')
    // 右栏不可见（未传传送目标）时任务信息就地显示，不再有摘要切换。
    expect(wrapper.find('[data-testid="project-task-summary-toggle"]').exists()).toBe(false)
    const info = wrapper.get('[data-testid="project-task-info"]')
    expect(info.get('[data-testid="project-task-fact-assignee"]').text()).toBe('缺货分析助手 负责')
    expect(info.get('[data-testid="project-task-fact-schedule"]').text().replace(/\s+/g, '')).toBe('每天09:00执行·修改')
    expect(info.get('[data-testid="project-task-fact-created"]').text()).toMatch(/由 林岚 创建$/)
    expect(router.replace).toHaveBeenCalledWith('/c/chats/group/ws-team/tasks/ptask-1/thread/session-9')

    vi.mocked(workbenchApi.getProjectTask).mockResolvedValue(task({
      id: 'ptask-2', assignee: { type: 'employee', userId: 'u-owner', displayName: '林岚' }, schedule: null, scheduleState: null,
      sessionId: 'session-2', allowedActions: ['complete', 'edit'], dueDate: '2000-01-01',
    }))
    await wrapper.setProps({ detailTaskId: 'ptask-2' })
    await flushPromises()
    expect(router.replace).toHaveBeenLastCalledWith('/c/chats/group/ws-team/tasks/ptask-2/thread/session-2')
    // 员工任务的主操作是“标记完成”；逾期在截止信息里标红。
    expect(wrapper.get('[data-testid="project-task-primary-complete"]').text()).toBe('标记完成')
    expect(wrapper.get('[data-testid="project-task-fact-due"]').classes()).toContain('is-danger')
    expect(wrapper.get('[data-testid="project-task-fact-due"]').text()).toMatch(/逾期 \d+ 天$/)
    expect(wrapper.find('[data-testid="project-task-fact-schedule"]').exists()).toBe(false)
  })

  it('TK-S1：详情不能单独改写当前进展，进展只作为状态旁的副信息', async () => {
    route.name = 'collab-group-task'
    route.params = { id: 'ws-team', taskId: 'ptask-1' }
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({
      status: 'in_progress', progress: '已汇总 3 个渠道', progressUpdatedAt: '2026-09-10T01:00:00.000Z', allowedActions: ['edit', 'update_progress'],
    }))
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(wrapper.get('[data-testid="project-task-detail-secondary"]').text()).toBe('已汇总 3 个渠道')
    expect(wrapper.find('[data-testid="project-task-detail-progress"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="project-task-detail-status"]').element.tagName).toBe('SPAN')
  })

  it('任务详情：执行中的 Agent 任务主操作为“停止”', async () => {
    route.name = 'collab-group-task-thread'
    route.params = { id: 'ws-team', taskId: 'ptask-1', conversationId: 'session-9' }
    vi.spyOn(workbenchApi, 'getProjectTask')
      .mockResolvedValue(task({ status: 'in_progress', sessionId: 'session-9', latestRunId: 'run-9', latestRunStatus: 'running' }))
    const cancel = vi.spyOn(workbenchApi, 'cancelRun').mockResolvedValue({} as never)
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(wrapper.find('[data-testid="router-view-stub"]').exists()).toBe(true)
    expect(router.replace).not.toHaveBeenCalled()
    expect(wrapper.get('[data-testid="project-task-detail-secondary"]').text()).toBe('正在执行')
    await wrapper.get('[data-testid="project-task-primary-stop"]').trigger('click')
    await flushPromises()
    expect(cancel).toHaveBeenCalledWith('run-9')
  })

  it('任务详情：定时暂停时信息里标红并可恢复，菜单含立即执行、编辑、标记完成、移除', async () => {
    route.name = 'collab-group-task-thread'
    route.params = { id: 'ws-team', taskId: 'ptask-1', conversationId: 'session-9' }
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({
      status: 'in_progress', sessionId: 'session-9', scheduleState: 'paused', scheduleReason: 'consecutive_failures',
      allowedActions: ['edit', 'remove', 'start', 'complete', 'resume'],
    }))
    const resume = vi.spyOn(workbenchApi, 'resumeProjectTaskSchedule').mockResolvedValue(task())
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(wrapper.get('[data-testid="project-task-primary-resume"]').text()).toBe('恢复定时')
    const halted = wrapper.get('[data-testid="project-task-fact-halted"]')
    expect(halted.text()).toContain('定时已暂停：连续失败 3 次')
    expect(wrapper.findComponent({ name: 'ElDropdown' }).findAllComponents({ name: 'ElDropdownItem' }).map(item => item.text()))
      .toEqual(['立即执行', '编辑任务', '标记完成', '移除任务'])
    await wrapper.get('[data-testid="project-task-schedule-resume"]').trigger('click')
    await flushPromises()
    expect(resume).toHaveBeenCalledWith('ws-team', 'ptask-1')
  })

  it('TK-S2：任务信息显示跟进人，可更改为空间成员；没有跟进人时可设置，只读时不可改', async () => {
    route.name = 'collab-group-task'
    route.params = { id: 'ws-team', taskId: 'ptask-1' }
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({ sessionId: null, allowedActions: ['edit'] }))
    const save = vi.spyOn(workbenchApi, 'setProjectTaskFollower').mockResolvedValue(task())
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    const fact = wrapper.get('[data-testid="project-task-fact-follower"]')
    expect(fact.text().replace(/\s+/g, '')).toBe('林岚跟进·更改')
    await fact.get('[data-testid="project-task-follower-change"]').trigger('click')
    await flushPromises()
    const options = document.querySelectorAll<HTMLButtonElement>('[data-testid="project-task-follower-option"]')
    expect([...options].map(option => option.textContent?.trim())).toEqual(['林林岚', '苏苏晚'])
    expect(options[0]!.getAttribute('aria-pressed')).toBe('true')
    options[1]!.click()
    await flushPromises()
    expect(save).toHaveBeenCalledWith('ws-team', 'ptask-1', 'u-member')
    wrapper.unmount()

    vi.mocked(workbenchApi.getProjectTask).mockResolvedValue(task({ sessionId: null, follower: null, allowedActions: ['edit'] }))
    const orphaned = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(orphaned.get('[data-testid="project-task-fact-follower"]').text().replace(/\s+/g, '')).toBe('未设置跟进人·设置')
    orphaned.unmount()

    vi.mocked(workbenchApi.getProjectTask).mockResolvedValue(task({ sessionId: null, allowedActions: [] }))
    const readonly = mountPanel({ detailTaskId: 'ptask-1', canWrite: false })
    await flushPromises()
    expect(readonly.find('[data-testid="project-task-follower-change"]').exists()).toBe(false)
    expect(readonly.get('[data-testid="project-task-fact-follower"]').text()).toBe('林岚 跟进')
  })

  it('TK-S2：更改跟进人被拒绝后关闭选择器并刷新；变为只读时选择器收起、选项不可点', async () => {
    route.name = 'collab-group-task'
    route.params = { id: 'ws-team', taskId: 'ptask-1' }
    const get = vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({ sessionId: null, allowedActions: ['edit'] }))
    vi.spyOn(workbenchApi, 'setProjectTaskFollower')
      .mockRejectedValue(new WorkbenchApiError({ code: 'invalid_request', message: '跟进人必须是本空间的成员' }, 422, ''))
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    const dialogOpen = () => (wrapper.vm as unknown as { followerDialogOpen: boolean }).followerDialogOpen
    await wrapper.get('[data-testid="project-task-follower-change"]').trigger('click')
    await flushPromises()
    expect(dialogOpen()).toBe(true)
    get.mockClear()
    document.querySelectorAll<HTMLButtonElement>('[data-testid="project-task-follower-option"]')[1]!.click()
    await flushPromises()
    expect(dialogOpen()).toBe(false)
    expect(get).toHaveBeenCalled()
    expect(wrapper.emitted('stale')).toHaveLength(1)

    // 打开期间空间变为只读：选择器收起；即使选项被点到也不发请求。
    await wrapper.get('[data-testid="project-task-follower-change"]').trigger('click')
    await flushPromises()
    expect(dialogOpen()).toBe(true)
    vi.mocked(workbenchApi.setProjectTaskFollower).mockClear()
    await wrapper.setProps({ canWrite: false })
    await flushPromises()
    expect(dialogOpen()).toBe(false)
    ;(wrapper.vm as unknown as { chooseFollower: (userId: string) => Promise<void> }).chooseFollower('u-member')
    await flushPromises()
    expect(workbenchApi.setProjectTaskFollower).not.toHaveBeenCalled()
  })

  it('任务详情：没有任务对话的旧任务给出说明', async () => {
    route.name = 'collab-group-task'
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({ sessionId: null }))
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    expect(wrapper.text()).toContain('这个任务还没有任务对话')
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('任务详情：任务不存在时提示并可重试', async () => {
    route.name = 'collab-group-task'
    const get = vi.spyOn(workbenchApi, 'getProjectTask')
      .mockRejectedValue(new WorkbenchApiError({ code: 'project_task_not_found', message: '任务不存在或已移除' }, 404, ''))
    const wrapper = mountPanel({ detailTaskId: 'missing' })
    await flushPromises()
    expect(wrapper.text()).toContain('任务不存在或已被移除')
    await wrapper.findAll('button').find(button => button.text() === '重试')!.trigger('click')
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('任务详情：移除任务后回到任务表格', async () => {
    route.name = 'collab-group-task'
    vi.spyOn(workbenchApi, 'getProjectTask').mockResolvedValue(task({ sessionId: null }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const remove = vi.spyOn(workbenchApi, 'removeProjectTask').mockResolvedValue({ removed: true })
    const wrapper = mountPanel({ detailTaskId: 'ptask-1' })
    await flushPromises()
    wrapper.findComponent({ name: 'ElDropdown' }).vm.$emit('command', 'remove')
    await flushPromises()
    expect(remove).toHaveBeenCalledWith('ws-team', 'ptask-1')
    expect(router.push).toHaveBeenCalledWith('/c/chats/group/ws-team?tab=tasks')
  })

  it('点状态圈标记完成，填写完成说明', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({
      assignee: { type: 'employee', userId: 'u-owner', displayName: '林岚' },
      status: 'in_progress',
      allowedActions: ['edit', 'remove', 'set_status', 'complete'],
    })]))
    const setStatus = vi.spyOn(workbenchApi, 'setProjectTaskStatus').mockResolvedValue(task({ status: 'done' }))
    const wrapper = mountPanel()
    await flushPromises()
    const mark = wrapper.get('[data-testid="project-task-mark"]')
    expect(mark.attributes('aria-label')).toBe('标记完成')
    await mark.trigger('click')
    await flushPromises()
    await wrapper.get('textarea[data-testid="project-task-completion-note"]').setValue('已按区域分组')
    await wrapper.get('[data-testid="project-task-complete-confirm"]').trigger('click')
    await flushPromises()
    expect(setStatus).toHaveBeenCalledWith('ws-team', 'ptask-1', {
      status: 'done', completionNote: '已按区域分组', deliverableFileIds: [],
    })
  })

  it('已完成任务点状态圈重新打开（回到进行中）', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({ status: 'done', allowedActions: ['set_status'] })]))
    const setStatus = vi.spyOn(workbenchApi, 'setProjectTaskStatus').mockResolvedValue(task({ status: 'in_progress' }))
    const wrapper = mountPanel()
    await flushPromises()
    await wrapper.get('[data-testid="project-task-group-toggle"]').trigger('click')
    const mark = wrapper.get('[data-testid="project-task-mark"]')
    expect(mark.attributes('aria-label')).toBe('重新打开')
    await mark.trigger('click')
    await flushPromises()
    expect(setStatus).toHaveBeenCalledWith('ws-team', 'ptask-1', { status: 'in_progress' })
  })

  it('confirms before removing a task', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task()]))
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const remove = vi.spyOn(workbenchApi, 'removeProjectTask')
    const wrapper = mountPanel()
    await flushPromises()
    wrapper.findComponent({ name: 'ElDropdown' }).vm.$emit('command', 'remove')
    await flushPromises()
    expect(confirm).toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('reloads and asks the host to refresh when a write is denied on a stale page (人工验收 7.2)', async () => {
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task()]))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
    vi.spyOn(workbenchApi, 'removeProjectTask')
      .mockRejectedValueOnce(new WorkbenchApiError({ code: 'authorization_denied', message: '工作空间不存在、已归档或当前用户不是成员' }, 403, ''))
    const wrapper = mountPanel()
    await flushPromises()
    vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task({ allowedActions: [] })]))
    wrapper.findComponent({ name: 'ElDropdown' }).vm.$emit('command', 'remove')
    await flushPromises()
    expect(wrapper.emitted('stale')).toHaveLength(1)
    expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-testid="project-task-row"] button')).toHaveLength(0)
  })

  it('TK4：按游标连续翻页取完全部任务，每页 100 条', async () => {
    vi.mocked(workbenchApi.listProjectTasks)
      .mockResolvedValueOnce({ items: [task()], nextCursor: 'cursor-2', total: 3 })
      .mockResolvedValueOnce({
        items: [task({ id: 't2', title: '第二页任务' }), task({ id: 't3', title: '第三页任务' })],
        nextCursor: null,
        total: 3,
      })
    const wrapper = mountPanel()
    await flushPromises()
    expect(workbenchApi.listProjectTasks).toHaveBeenNthCalledWith(1, 'ws-team', { limit: 100 })
    expect(workbenchApi.listProjectTasks).toHaveBeenNthCalledWith(2, 'ws-team', { limit: 100, cursor: 'cursor-2' })
    expect(wrapper.emitted('count')?.at(-1)).toEqual([3])
    expect(wrapper.findAll('[data-testid="project-task-row"]')).toHaveLength(3)
    expect(wrapper.text()).not.toContain('加载更多')
  })

  it('翻页期间切换空间时丢弃旧空间的后续页', async () => {
    let resolveMore!: (value: ProjectTaskPage) => void
    vi.mocked(workbenchApi.listProjectTasks)
      .mockResolvedValueOnce(page([task()], 'cursor-2'))
      .mockImplementationOnce(() => new Promise(resolve => { resolveMore = resolve }))
      .mockResolvedValueOnce(page([task({ id: 'other', title: '另一个空间的任务' })]))
    const wrapper = mountPanel()
    await flushPromises()
    await wrapper.setProps({ workspaceId: 'ws-other' })
    await flushPromises()
    resolveMore(page([task({ id: 'stale', title: '旧空间第二页' })]))
    await flushPromises()
    expect(wrapper.text()).toContain('另一个空间的任务')
    expect(wrapper.text()).not.toContain('旧空间第二页')
    expect(wrapper.text()).not.toContain('分析缺货原因')
  })

  it('宿主触发的刷新合并 2 秒内的多次请求', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(workbenchApi.listProjectTasks).mockResolvedValue(page([task()]))
      const wrapper = mountPanel()
      await flushPromises()
      expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(1)
      const panel = wrapper.vm as unknown as { reload: () => void }
      panel.reload()
      panel.reload()
      panel.reload()
      await vi.advanceTimersByTimeAsync(0)
      expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(2)
      panel.reload()
      panel.reload()
      await vi.advanceTimersByTimeAsync(1000)
      expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000)
      expect(workbenchApi.listProjectTasks).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

})
