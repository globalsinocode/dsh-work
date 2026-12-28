import ElementPlus, { ElDialog, ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import type { Component } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type {
  Artifact,
  ProjectTask,
  ProjectTaskPage,
  Workspace,
  WorkspaceActivityItem,
  WorkspaceActivityPage,
  WorkspaceAgentMember,
  WorkspaceFile,
  WorkspaceFileVersion,
  WorkspaceFileVersionPage,
  WorkspaceNotificationState,
  WorkspaceNotificationView,
  WorkspaceUsage,
} from '@/types/domain'
import WorkspaceMemberDialog from '@/components/WorkspaceMemberDialog.vue'
import WorkspaceAgentMemberDialog from '@/components/WorkspaceAgentMemberDialog.vue'
import AddGroupMembersDialog from '@/components/AddGroupMembersDialog.vue'
import WorkspaceSettingsDialog from '@/components/WorkspaceSettingsDialog.vue'
import CollabGroupInfo from '@/components/collab/CollabGroupInfo.vue'
import WorkspaceDetailView from './WorkspaceDetailView.vue'

function page(items: ProjectTask[], nextCursor: string | null = null): ProjectTaskPage {
  return { items, nextCursor, total: items.length }
}

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
const route = vi.hoisted(() => ({
  name: undefined as string | undefined,
  query: {} as Record<string, unknown>,
  params: {} as Record<string, string>,
}))

vi.mock('vue-router', () => ({
  useRouter: () => router,
  useRoute: () => route,
  RouterView: { template: '<div data-testid="router-view" />' },
  RouterLink: { props: ['to'], template: '<a :href="String(to)"><slot /></a>' },
}))

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws-team',
    name: '供应链团队',
    description: '团队共享的协作空间。',
    type: 'team',
    memberCount: 2,
    sessionCount: 1,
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

function activityItem(overrides: Partial<WorkspaceActivityItem> = {}): WorkspaceActivityItem {
  return {
    id: 'wact-1',
    kind: 'file_uploaded',
    actorUserId: 'u-1',
    actorDisplayName: '林岚',
    objectType: 'file',
    objectId: 'wfile-secret-id',
    safeMetadata: {},
    occurredAt: '2026-09-10T08:00:00.000Z',
    ...overrides,
  }
}

function activityPage(items: WorkspaceActivityItem[], nextCursor: string | null = null): WorkspaceActivityPage {
  return { workspaceId: 'ws-team', items, nextCursor }
}

function notificationView(overrides: Partial<WorkspaceNotificationView> = {}): WorkspaceNotificationView {
  return {
    workspaceId: 'ws-team',
    items: [],
    nextCursor: null,
    muted: false,
    mutedAt: null,
    lastReadAt: null,
    unreadCount: 0,
    ...overrides,
  }
}

function notificationState(overrides: Partial<WorkspaceNotificationState> = {}): WorkspaceNotificationState {
  return { workspaceId: 'ws-team', muted: false, mutedAt: null, lastReadAt: null, unreadCount: 0, ...overrides }
}

function agentMember(overrides: Partial<WorkspaceAgentMember> = {}): WorkspaceAgentMember {
  return {
    id: 'wam-1',
    agentId: 'agent-1',
    name: '订单分析助手',
    description: '分析订单数据',
    status: 'available',
    version: '1.0.0',
    addedBy: 'user-a',
    createdAt: '2026-09-09T10:00:00.000Z',
    allowedActions: ['start_conversation'],
    ...overrides,
  }
}

/** 空间用量摘要（4-T2）：宿主只在团队 + 负责人/管理员时请求，这里给出默认成功响应。 */
function usageFixture(workspaceId = 'ws-team'): WorkspaceUsage {
  return {
    workspaceId,
    range: '7d',
    rangeDays: 7,
    totals: {
      callCount: 12,
      successCount: 10,
      failedCount: 2,
      estimatedCount: 0,
      inputTokens: 12345,
      outputTokens: 6789,
      totalTokens: 19134,
    },
    daily: [],
  }
}

async function mountView(
  item: Workspace,
  options: { ownerName?: string; artifacts?: Artifact[]; stubs?: Record<string, boolean | Component>; props?: Record<string, unknown> } = {},
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const contentStore = useContentStore(pinia)
  contentStore.workspaces.splice(0, contentStore.workspaces.length, item)
  contentStore.artifacts.splice(0, contentStore.artifacts.length, ...(options.artifacts ?? []))
  // 组件 onMounted 会 refresh；测试固定注入的空间对象。
  // 页面挂载走 sync()：转到被替身的 refresh()，保持原有请求计数口径。
  vi.spyOn(contentStore, 'sync').mockImplementation(() => contentStore.refresh())
  vi.spyOn(contentStore, 'refresh').mockResolvedValue(undefined)
  const authStore = useAuthStore(pinia)
  vi.spyOn(authStore, 'user', 'get').mockReturnValue({
    id: 'u-current',
    name: options.ownerName ?? '周航',
    title: '计划经理',
    department: '计划部',
    avatarText: '周',
    role: 'employee',
  })
  // 群组页的信息栏默认收起，由宿主的“群信息”按钮打开；这里默认打开以覆盖右栏内容。
  const wrapper = mount(WorkspaceDetailView, {
    props: { infoOpen: true, ...options.props },
    global: {
      plugins: [pinia, ElementPlus],
      stubs: options.stubs ?? {},
    },
    slots: {
      // 宿主（群组页）经插槽提供头部与群聊：这里把作用域原样渲染出来供断言。
      header: `<template #header="scope"><div data-testid="header-scope" :data-active="scope.activeTab" :data-member-count="scope.workspace.memberCount">{{ scope.tabs.map(tab => tab.label).join('/') }}</div></template>`,
      chat: `<template #chat="scope"><div data-testid="chat-slot" :data-can-write="String(scope.canWrite)" :data-refresh-request="String(scope.refreshRequest)">{{ scope.mentionOptions.map(option => option.id).join(',') }}</div></template>`,
    },
  })
  await flushPromises()
  return { wrapper, contentStore }
}


/**
 * 成员、Agent、空间设置与用量四个管理弹窗的打开状态（按挂载顺序）。项目空间 S1 的
 * 简报与任务编辑弹窗由各自组件单测覆盖，这里排除，避免位置断言随页签内容漂移。
 */
function managementDialogStates(wrapper: { findAllComponents: (component: typeof ElDialog) => Array<{ props: (name: string) => unknown }> }) {
  const projectDialogTitles = /项目简报|新建任务|编辑任务|完成任务|^添加成员$/
  return wrapper.findAllComponents(ElDialog)
    .filter(dialog => !projectDialogTitles.test(String(dialog.props('title') ?? '')))
    .map(dialog => dialog.props('modelValue'))
}

describe('WorkspaceDetailView 团队分支与个人空间红线', () => {
  beforeEach(() => {
    route.name = undefined
    route.params = { id: 'ws-team' }
    route.query = {}
    vi.spyOn(workbenchApi, 'listWorkspaceAgentMembers').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'listWorkspaceMembers').mockResolvedValue({ items: [], currentUserRole: null })
    vi.spyOn(workbenchApi, 'listMemberCandidates').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceAgentCandidates').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceSessions').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceActivity').mockResolvedValue(activityPage([]))
    vi.spyOn(workbenchApi, 'getWorkspaceNotifications').mockResolvedValue(notificationView())
    vi.spyOn(workbenchApi, 'listWorkspaceUsage').mockResolvedValue(usageFixture())
    vi.spyOn(workbenchApi, 'getProjectBrief').mockResolvedValue(null)
    vi.spyOn(workbenchApi, 'getKnowledgeStatus').mockResolvedValue({ enabled: false, level: 'none' })
    vi.spyOn(workbenchApi, 'getWorkspaceKnowledgeBases').mockResolvedValue({ items: [], hiddenCount: 0 })
    vi.spyOn(workbenchApi, 'listProjectTasks').mockResolvedValue(page([]))
  })

  it('renders 群信息 for a team space and loads members via the T4 API', async () => {
    const { wrapper } = await mountView(workspace())

    expect(workbenchApi.listWorkspaceAgentMembers).toHaveBeenCalledWith('ws-team')
    expect(workbenchApi.listWorkspaceMembers).toHaveBeenCalledWith('ws-team')
    expect(wrapper.find('[data-testid="collab-group-info"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="panel-employee-section"]').exists()).toBe(true)
  })

  it('uses the server roster and server-resolved role instead of inferring ownership from the creator name', async () => {
    // 当前登录用户是空间原创建者（owner 字段），但服务端说其身份是 member：
    // 创建人已转交给别人，原创建者不再有归档入口，其余成员入口照常。
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({
      items: [
        { userId: 'u-new-owner', displayName: '周航', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z' },
        { userId: 'u-current', displayName: '林岚', role: 'member', joinedAt: '2026-09-01T00:00:00.000Z' },
      ],
      currentUserRole: 'member',
    })
    const { wrapper } = await mountView(workspace(), { ownerName: '林岚' })

    expect(wrapper.findAll('[data-testid="group-info-member"]').map(node => node.text())).toEqual(['周周航创建人', '林林岚'])
    expect(wrapper.find('[data-testid="group-info-settings"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="group-info-archive"]').exists()).toBe(false)
  })

  it('treats the server-declared owner as owner even when they are not the workspace creator', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({
      items: [{ userId: 'u-current', displayName: '周航', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z' }],
      currentUserRole: 'owner',
    })
    // 创建者是「林岚」，当前用户是转交后的新负责人「周航」。
    const { wrapper } = await mountView(workspace(), { ownerName: '周航' })

    expect(wrapper.find('[data-testid="group-info-archive"]').exists()).toBe(true)
    // 成员、Agent、空间设置，以及项目简报与任务的编辑弹窗均默认关闭。
    const states = wrapper.findAllComponents(ElDialog).map(dialog => dialog.props('modelValue'))
    expect(states.length).toBeGreaterThanOrEqual(3)
    expect(states.every(open => open === false)).toBe(true)
  })

  it('群信息的“添加”与“群设置”打开对应弹窗', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({ items: [], currentUserRole: 'owner' })
    const { wrapper } = await mountView(workspace(), { ownerName: '林岚' })
    const info = wrapper.findComponent(CollabGroupInfo)
    expect(managementDialogStates(wrapper)).toEqual([false, false, false])

    info.vm.$emit('add-members')
    await flushPromises()
    expect(managementDialogStates(wrapper)).toEqual([true, false, false])
    expect(wrapper.find('.member-dialog__body').exists()).toBe(true)

    await wrapper.get('[data-testid="group-info-settings"]').trigger('click')
    await flushPromises()
    expect(managementDialogStates(wrapper)).toEqual([true, false, true])
    expect(wrapper.find('.settings-dialog__body').exists()).toBe(true)

    info.vm.$emit('add-agents')
    await flushPromises()
    expect(managementDialogStates(wrapper)).toEqual([true, true, true])
    expect(wrapper.find('[data-testid="member-section-agent"]').exists()).toBe(true)
  })

  it('群组头部“新建任务”打开新建任务弹窗，任务页签不再重复提供', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({ items: [], currentUserRole: 'owner' })
    route.query = { tab: 'tasks' }
    const { wrapper } = await mountView(workspace(), { ownerName: '林岚' })
    const openCreateDialogs = () => wrapper.findAllComponents(ElDialog)
      .filter(dialog => dialog.props('title') === '新建任务' && dialog.props('modelValue')).length
    expect(wrapper.find('[data-testid="project-task-create"]').exists()).toBe(false)
    expect(openCreateDialogs()).toBe(0)
    await wrapper.setProps({ createTaskRequest: 1 })
    await flushPromises()
    expect(openCreateDialogs()).toBe(1)
  })

  it('opens a group on the 对话 tab with tabs 对话／任务／文件 and the brief in the side panel', async () => {
    const { wrapper } = await mountView(workspace())

    const header = wrapper.get('[data-testid="header-scope"]')
    expect(header.text()).toBe('对话/任务/文件')
    expect(header.attributes('data-active')).toBe('chat')
    expect(wrapper.find('[data-testid="chat-slot"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="project-brief"]').exists()).toBe(true)
    expect(workbenchApi.getProjectBrief).toHaveBeenCalledWith('ws-team')
  })

  it('opens the 任务 tab from ?tab=tasks and falls back to 对话 for the retired ?tab=archive link', async () => {
    route.query = { tab: 'tasks' }
    const tasks = await mountView(workspace())
    expect(tasks.wrapper.get('[data-testid="header-scope"]').attributes('data-active')).toBe('tasks')
    expect(tasks.wrapper.find('#workspace-panel-tasks').exists()).toBe(true)
    expect(workbenchApi.listProjectTasks).toHaveBeenCalledWith('ws-team', { limit: 100 })
    tasks.wrapper.unmount()

    route.query = { tab: 'archive' }
    const { wrapper } = await mountView(workspace())
    expect(wrapper.get('[data-testid="header-scope"]').attributes('data-active')).toBe('chat')
  })

  it('keeps the 对话 tab for an embedded run detail even with ?tab=tasks (PS-E2E-03)', async () => {
    route.name = 'collab-group-conversation'
    route.params = { id: 'ws-team', conversationId: 'run-001' }
    route.query = { tab: 'tasks' }
    const { wrapper } = await mountView(workspace())

    expect(wrapper.get('[data-testid="header-scope"]').attributes('data-active')).toBe('chat')
    expect(wrapper.find('[data-testid="router-view"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="chat-slot"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="project-task-row"]').exists()).toBe(false)
  })

  it('把可发起 Agent 成员交给群聊输入区，并随成员刷新同步', async () => {
    vi.mocked(workbenchApi.listWorkspaceAgentMembers).mockResolvedValue([agentMember()])
    const { wrapper } = await mountView(workspace())
    await flushPromises()
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toBe('wam-1')
    expect(wrapper.find('[data-testid="panel-agent-start"]').exists()).toBe(false)

    vi.mocked(workbenchApi.listWorkspaceAgentMembers).mockResolvedValue([
      agentMember(),
      agentMember({ id: 'wam-2', agentId: 'agent-2', name: '库存助手' }),
    ])
    wrapper.findComponent(WorkspaceMemberDialog).vm.$emit('refresh')
    await flushPromises()
    expect(wrapper.get('[data-testid="chat-slot"]').text()).toBe('wam-1,wam-2')
  })

  it('添加或移除成员与 Agent、转交创建人、归档与恢复之后，请群聊重取最新一页', async () => {
    const { wrapper } = await mountView(workspace())
    const refreshRequest = () => wrapper.get('[data-testid="chat-slot"]').attributes('data-refresh-request')
    const rosterLoads = () => vi.mocked(workbenchApi.listWorkspaceMembers).mock.calls.length
    expect(refreshRequest()).toBe('0')
    const loaded = rosterLoads()

    wrapper.findComponent(AddGroupMembersDialog).vm.$emit('added')
    await flushPromises()
    expect(refreshRequest()).toBe('1')
    expect(rosterLoads()).toBe(loaded + 1)

    wrapper.findComponent(WorkspaceMemberDialog).vm.$emit('refresh')
    wrapper.findComponent(WorkspaceAgentMemberDialog).vm.$emit('refresh')
    wrapper.findComponent(WorkspaceSettingsDialog).vm.$emit('transferred')
    await flushPromises()
    expect(refreshRequest()).toBe('4')
    expect(rosterLoads()).toBe(loaded + 4)

    wrapper.findComponent(WorkspaceSettingsDialog).vm.$emit('archive-changed')
    await flushPromises()
    expect(refreshRequest()).toBe('5')
  })

  it('添加或移除成员之后，头部人数随重取的名册更新，不全量刷新空间列表', async () => {
    const directory = (...names: string[]) => ({
      items: names.map((displayName, index) => ({
        userId: `u-${index + 1}`,
        displayName,
        role: index === 0 ? 'owner' as const : 'member' as const,
        joinedAt: '2026-09-01T00:00:00.000Z',
      })),
      currentUserRole: 'member' as const,
    })
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue(directory('林岚', '周航'))
    const { wrapper, contentStore } = await mountView(workspace())
    const memberCount = () => wrapper.get('[data-testid="header-scope"]').attributes('data-member-count')
    const fullRefreshes = vi.mocked(contentStore.refresh).mock.calls.length
    expect(memberCount()).toBe('2')

    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue(directory('林岚', '周航', '王越'))
    wrapper.findComponent(AddGroupMembersDialog).vm.$emit('added')
    await flushPromises()
    expect(memberCount()).toBe('3')

    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue(directory('林岚', '王越'))
    wrapper.findComponent(WorkspaceMemberDialog).vm.$emit('refresh')
    await flushPromises()
    expect(memberCount()).toBe('2')

    // 头部只数员工：加入 Agent 不改变人数。
    vi.mocked(workbenchApi.listWorkspaceAgentMembers).mockResolvedValue([agentMember()])
    wrapper.findComponent(WorkspaceAgentMemberDialog).vm.$emit('refresh')
    await flushPromises()
    expect(memberCount()).toBe('2')
    expect(contentStore.refresh).toHaveBeenCalledTimes(fullRefreshes)
  })

  it('renders no team UI and issues no member query for a personal space (AC-23)', async () => {
    route.params = { id: 'ws-personal' }
    const { wrapper } = await mountView(workspace({
      id: 'ws-personal',
      type: 'personal',
      owner: '周航',
      members: ['周航'],
      memberCount: 1,
    }), { ownerName: '周航' })

    // AC-23 红线：个人空间不新增任何成员相关请求，也不渲染团队 UI。
    expect(workbenchApi.listWorkspaceAgentMembers).not.toHaveBeenCalled()
    expect(workbenchApi.listWorkspaceMembers).not.toHaveBeenCalled()
    expect(workbenchApi.listMemberCandidates).not.toHaveBeenCalled()
    expect(workbenchApi.listWorkspaceSessions).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="panel-agent-section"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="panel-employee-section"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="panel-manage-members"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="panel-workspace-settings"]').exists()).toBe(false)
    expect(wrapper.find('.member-dialog__body').exists()).toBe(false)
    expect(wrapper.find('.settings-dialog__body').exists()).toBe(false)
    // 个人空间右栏文案保持现状。
    expect(wrapper.text()).toContain('系统已为你创建唯一的默认个人空间')
    // 项目空间 S1：个人空间没有任务页签与简报，也不发相关请求。
    expect(wrapper.get('[data-testid="header-scope"]').text()).not.toContain('任务')
    expect(wrapper.find('[data-testid="project-brief"]').exists()).toBe(false)
    expect(workbenchApi.listProjectTasks).not.toHaveBeenCalled()
    expect(workbenchApi.getProjectBrief).not.toHaveBeenCalled()
  })
})

describe('WorkspaceDetailView 归档只读态（design §2.7 / AC-14 / AC-23）', () => {
  beforeEach(() => {
    route.params = { id: 'ws-team' }
    route.query = {}
    vi.spyOn(workbenchApi, 'listWorkspaceAgentMembers').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'listWorkspaceMembers').mockResolvedValue({ items: [], currentUserRole: null })
    vi.spyOn(workbenchApi, 'listWorkspaceSessions').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceActivity').mockResolvedValue(activityPage([]))
    vi.spyOn(workbenchApi, 'getWorkspaceNotifications').mockResolvedValue(notificationView())
    vi.spyOn(workbenchApi, 'listWorkspaceUsage').mockResolvedValue(usageFixture())
  })

  const archivedFile = {
    id: 'file-1',
    name: '库存明细.xlsx',
    type: 'XLSX',
    size: '12 KB',
    uploadedBy: '林岚',
    uploadedAt: '2026-09-09 10:00',
  }
  const artifact: Artifact = {
    id: 'artifact-1',
    name: '季度报告.xlsx',
    type: 'xlsx',
    version: 1,
    size: '20 KB',
    createdAt: '2026-09-10 09:00',
    runId: 'run-1',
    workspaceId: 'ws-team',
    summary: '季度经营分析。',
  }

  function archivedWorkspace(overrides: Partial<Workspace> = {}) {
    return workspace({ status: 'archived', archivedAt: '2026-09-11T00:00:00.000Z', ...overrides })
  }

  it('shows the read-only alert and gives the group chat no write access', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({ items: [], currentUserRole: 'owner' })
    const { wrapper } = await mountView(archivedWorkspace())

    const alert = wrapper.find('[data-testid="workspace-archived-alert"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('该空间已归档，仅保留有权限的只读查看与下载')
    expect(wrapper.get('[data-testid="chat-slot"]').attributes('data-can-write')).toBe('false')
  })

  it('hides upload entries but keeps shared files visible and readable when archived', async () => {
    route.query = { tab: 'files' }
    const { wrapper } = await mountView(archivedWorkspace({ files: [archivedFile] }))

    expect(wrapper.find('[data-testid="workspace-upload"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-upload-empty"]').exists()).toBe(false)
    // 文件内容与下载/查看入口不受影响；只隐藏指向新对话的引用入口。
    expect(wrapper.text()).toContain('库存明细.xlsx')
    expect(wrapper.text()).not.toContain('引用到对话')
  })

  it('keeps artifacts visible in an archived workspace', async () => {
    route.query = { tab: 'artifacts' }
    const { wrapper } = await mountView(archivedWorkspace(), { artifacts: [artifact] })

    expect(wrapper.text()).toContain('季度报告.xlsx')
  })

  it('labels project space artifacts with their task, Agent version and initiator (项目空间方案第 6 节)', async () => {
    route.query = { tab: 'artifacts' }
    const { wrapper } = await mountView(workspace(), {
      artifacts: [
        { ...artifact, id: 'artifact-task', name: '缺货分析.md', origin: { projectTask: { id: 'ptask-1', title: '分析缺货原因' }, agent: { name: '缺货分析助手', version: '1.2.0' }, initiatedBy: '周衡' } },
        { ...artifact, id: 'artifact-chat', name: '临时汇总.md', origin: { projectTask: null, agent: { name: '缺货分析助手', version: '1.2.0' }, initiatedBy: '林岚' } },
        { ...artifact, id: 'artifact-plain', name: '无来源.md', origin: null },
      ],
    })
    const origins = wrapper.findAll('[data-testid="artifact-card-origin"]').map(node => node.text())
    expect(origins).toEqual(['任务「分析缺货原因」 · 缺货分析助手 1.2.0 · 周衡 发起', '缺货分析助手 1.2.0 · 林岚 发起'])
  })

  it('lists uploads and artifacts in one 文件 tab, filtered by 全部／上传／成果 (2026-12)', async () => {
    route.query = { tab: 'files' }
    const file: WorkspaceFile = { id: 'file-1', name: '库存明细.xlsx', type: 'XLSX', size: '12 KB', uploadedBy: '周航', uploadedAt: '2026-09-09 10:00', canReference: true }
    const { wrapper } = await mountView(workspace({ files: [file] }), { artifacts: [artifact] })

    const names = () => wrapper.findAll('.workspace-file-row__name-text').map(node => node.text())
    expect(wrapper.get('[data-testid="header-scope"]').attributes('data-active')).toBe('files')
    expect(names()).toEqual(['库存明细.xlsx', '季度报告.xlsx'])
    expect(wrapper.get('[data-testid="workspace-files-filter-all"]').text()).toBe('全部2')

    await wrapper.get('[data-testid="workspace-files-filter-uploads"]').trigger('click')
    expect(names()).toEqual(['库存明细.xlsx'])
    await wrapper.get('[data-testid="workspace-files-filter-artifacts"]').trigger('click')
    expect(names()).toEqual(['季度报告.xlsx'])
  })

  it('opens the 成果 filter of the 文件 tab from the retired ?tab=artifacts link', async () => {
    route.query = { tab: 'artifacts' }
    const file: WorkspaceFile = { id: 'file-1', name: '库存明细.xlsx', type: 'XLSX', size: '12 KB', uploadedBy: '周航', uploadedAt: '2026-09-09 10:00' }
    const { wrapper } = await mountView(workspace({ files: [file] }), { artifacts: [artifact] })

    expect(wrapper.get('[data-testid="header-scope"]').attributes('data-active')).toBe('files')
    expect(wrapper.get('[data-testid="workspace-files-filter-artifacts"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.text()).not.toContain('库存明细.xlsx')
  })

  it('references an artifact to the group chat by its version file, only when the server allows it', async () => {
    route.query = { tab: 'files' }
    const { wrapper } = await mountView(workspace(), {
      artifacts: [
        { ...artifact, id: 'artifact-ok', name: '可引用.md', fileId: 'file-artifact-ok', canReference: true },
        { ...artifact, id: 'artifact-no', name: '不可引用.md', fileId: 'file-artifact-no', canReference: false },
      ],
    })

    const buttons = wrapper.findAll('[data-testid="workspace-artifact-reference"]')
    expect(buttons).toHaveLength(1)
    await buttons[0]!.trigger('click')
    const referenced = (wrapper.emitted('use-file') ?? []).map(([file]) => file as WorkspaceFile)
    expect(referenced.map(file => [file.id, file.name])).toEqual([['file-artifact-ok', '可引用.md']])
  })

  it('does not offer artifact references in an archived workspace', async () => {
    route.query = { tab: 'files' }
    const { wrapper } = await mountView(archivedWorkspace(), { artifacts: [{ ...artifact, fileId: 'file-a', canReference: true }] })

    expect(wrapper.text()).toContain('季度报告.xlsx')
    expect(wrapper.find('[data-testid="workspace-artifact-reference"]').exists()).toBe(false)
  })

  it('offers 恢复空间 only to the owner and restores after confirmation', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({
      items: [{ userId: 'u-current', displayName: '周航', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z' }],
      currentUserRole: 'owner',
    })
    const restore = vi.spyOn(workbenchApi, 'restoreWorkspace').mockResolvedValue({
      id: 'ws-team',
      status: 'active',
      archivedAt: null,
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper } = await mountView(archivedWorkspace(), { ownerName: '周航' })
    const activityLoads = vi.mocked(workbenchApi.listWorkspaceActivity).mock.calls.length

    const button = wrapper.find('[data-testid="workspace-restore"]')
    expect(button.exists()).toBe(true)
    await button.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(restore).toHaveBeenCalledWith('ws-team')
    expect(wrapper.get('[data-testid="chat-slot"]').attributes('data-refresh-request')).toBe('1')
    expect(workbenchApi.listWorkspaceActivity).toHaveBeenCalledTimes(activityLoads + 1)
  })

  it('keeps the read-only alert but hides 恢复空间 from a non-owner member', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({
      items: [{ userId: 'u-owner', displayName: '林岚', role: 'owner', joinedAt: '2026-09-01T00:00:00.000Z' }],
      currentUserRole: 'member',
    })
    const { wrapper } = await mountView(archivedWorkspace())

    expect(wrapper.find('[data-testid="workspace-archived-alert"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workspace-restore"]').exists()).toBe(false)
  })

  it('renders no archived alert on an active team space', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({ items: [], currentUserRole: 'owner' })
    const { wrapper } = await mountView(workspace())

    expect(wrapper.find('[data-testid="workspace-archived-alert"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-restore"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="chat-slot"]').attributes('data-can-write')).toBe('true')
  })

  it('shows no archived alert or restore entry on a personal space even if it carried the status (AC-23)', async () => {
    route.params = { id: 'ws-personal' }
    const { wrapper } = await mountView(workspace({
      id: 'ws-personal',
      type: 'personal',
      owner: '周航',
      members: ['周航'],
      memberCount: 1,
      status: 'archived',
    }), { ownerName: '周航' })

    expect(wrapper.find('[data-testid="workspace-archived-alert"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-restore"]').exists()).toBe(false)
  })
})

describe('WorkspaceDetailView 群信息最近动态（TW-08 / 3-T8）', () => {
  beforeEach(() => {
    route.params = { id: 'ws-team' }
    route.query = {}
    vi.spyOn(workbenchApi, 'listWorkspaceAgentMembers').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'listWorkspaceMembers').mockResolvedValue({ items: [], currentUserRole: 'owner' })
    vi.spyOn(workbenchApi, 'listWorkspaceSessions').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceActivity').mockResolvedValue(activityPage([]))
    vi.spyOn(workbenchApi, 'getWorkspaceNotifications').mockResolvedValue(notificationView())
    vi.spyOn(workbenchApi, 'listWorkspaceUsage').mockResolvedValue(usageFixture())
    vi.spyOn(workbenchApi, 'markWorkspaceNotificationsRead').mockResolvedValue(notificationState())
    vi.spyOn(workbenchApi, 'muteWorkspaceNotifications').mockResolvedValue(notificationState({ muted: true, mutedAt: '2026-09-10T08:00:00.000Z' }))
    vi.spyOn(workbenchApi, 'unmuteWorkspaceNotifications').mockResolvedValue(notificationState())
  })

  it('群信息只取最新 3 条动态，不再请求未读与静音状态', async () => {
    vi.mocked(workbenchApi.listWorkspaceActivity).mockResolvedValue(activityPage([
      activityItem({ id: 'a-1' }),
      activityItem({ id: 'a-2' }),
      activityItem({ id: 'a-3' }),
      activityItem({ id: 'a-4' }),
    ]))
    const { wrapper } = await mountView(workspace())

    expect(workbenchApi.listWorkspaceActivity).toHaveBeenCalledWith('ws-team', { limit: 3 })
    expect(wrapper.findAll('[data-testid="group-info-activity"]')).toHaveLength(3)
    expect(workbenchApi.getWorkspaceNotifications).not.toHaveBeenCalled()
  })

  it('最近动态：名字只写一次；群助手开着自动回复加入的那条以群助手开头（GC-S5）', async () => {
    vi.mocked(workbenchApi.listWorkspaceActivity).mockResolvedValue(activityPage([
      memberAdded(),
      activityItem({ id: 'a-3', kind: 'agent_member_added', objectType: 'agent_member', objectId: 'm-1', actorDisplayName: '林岚', subjectDisplayName: '群助手', safeMetadata: { autoReplyMode: 'idle' } }),
    ]))
    const { wrapper } = await mountView(workspace())
    const rows = wrapper.findAll('[data-testid="group-info-activity"] p')
    expect(rows[0]!.get('b').text()).toBe(memberAdded().actorDisplayName)
    expect(rows[1]!.get('b').text()).toBe('群助手')
    expect(rows[1]!.text()).toBe('群助手 加入了群组，没人回应的提问由它回复')
  })

  const memberAdded = () => activityItem({
    id: 'a-2',
    kind: 'member_added',
    objectType: 'member',
    objectId: 'u-3',
    subjectDisplayName: '王越',
    safeMetadata: { role: 'member', userId: 'u-3' },
    occurredAt: '2026-09-10T09:00:00.000Z',
  })

  it('成员、Agent、创建人与归档状态变动之后重取最近动态', async () => {
    vi.mocked(workbenchApi.listWorkspaceActivity).mockResolvedValue(activityPage([activityItem({ id: 'a-1' })]))
    const { wrapper } = await mountView(workspace())
    const activityLoads = () => vi.mocked(workbenchApi.listWorkspaceActivity).mock.calls.length
    const shown = () => wrapper.findAll('[data-testid="group-info-activity"]').map(node => node.text())
    expect(shown()).toHaveLength(1)
    const loaded = activityLoads()

    vi.mocked(workbenchApi.listWorkspaceActivity).mockResolvedValue(activityPage([memberAdded(), activityItem({ id: 'a-1' })]))
    wrapper.findComponent(AddGroupMembersDialog).vm.$emit('added')
    await flushPromises()
    expect(activityLoads()).toBe(loaded + 1)
    expect(workbenchApi.listWorkspaceActivity).toHaveBeenLastCalledWith('ws-team', { limit: 3 })
    expect(shown()).toHaveLength(2)
    expect(shown()[0]).toContain('添加了 王越')

    wrapper.findComponent(WorkspaceMemberDialog).vm.$emit('refresh')
    wrapper.findComponent(WorkspaceAgentMemberDialog).vm.$emit('refresh')
    wrapper.findComponent(WorkspaceSettingsDialog).vm.$emit('transferred')
    wrapper.findComponent(WorkspaceSettingsDialog).vm.$emit('archive-changed')
    await flushPromises()
    expect(activityLoads()).toBe(loaded + 5)
  })

  it('变动之后的重取先返回时，进入页面时较早发出的请求不会覆盖它', async () => {
    let answerFirst!: (page: WorkspaceActivityPage) => void
    vi.mocked(workbenchApi.listWorkspaceActivity)
      .mockReturnValueOnce(new Promise(resolve => { answerFirst = resolve }))
      .mockResolvedValueOnce(activityPage([memberAdded(), activityItem({ id: 'a-1' })]))
    const { wrapper } = await mountView(workspace())
    expect(wrapper.find('[data-testid="group-info-activity"]').exists()).toBe(false)

    wrapper.findComponent(AddGroupMembersDialog).vm.$emit('added')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="group-info-activity"]')).toHaveLength(2)

    answerFirst(activityPage([activityItem({ id: 'a-1' })]))
    await flushPromises()
    expect(wrapper.findAll('[data-testid="group-info-activity"]')).toHaveLength(2)
  })

  it('个人空间不发出任何动态／通知请求（AC-23）', async () => {
    route.params = { id: 'ws-personal' }
    const { wrapper } = await mountView(workspace({
      id: 'ws-personal',
      type: 'personal',
      owner: '周航',
      members: ['周航'],
      memberCount: 1,
    }), { ownerName: '周航' })

    expect(workbenchApi.listWorkspaceActivity).not.toHaveBeenCalled()
    expect(workbenchApi.getWorkspaceNotifications).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="collab-group-info"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('最近动态')
  })
})

describe('WorkspaceDetailView 文件版本 UI（TW-07 / 3-T9）', () => {
  beforeEach(() => {
    route.params = { id: 'ws-team' }
    route.query = { tab: 'files' }
    vi.spyOn(workbenchApi, 'listWorkspaceAgentMembers').mockResolvedValue([])
    vi.spyOn(workbenchApi, 'listWorkspaceMembers').mockResolvedValue({ items: [], currentUserRole: 'owner' })
    vi.spyOn(workbenchApi, 'listWorkspaceSessions').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(workbenchApi, 'listWorkspaceActivity').mockResolvedValue(activityPage([]))
    vi.spyOn(workbenchApi, 'getWorkspaceNotifications').mockResolvedValue(notificationView())
    vi.spyOn(workbenchApi, 'listWorkspaceUsage').mockResolvedValue(usageFixture())
    vi.spyOn(workbenchApi, 'listWorkspaceFileVersions').mockResolvedValue(versionPage([versionItem()]))
    vi.spyOn(workbenchApi, 'uploadWorkspaceFileVersion').mockResolvedValue({
      id: 'file-4',
      logicalFileId: 'wfile-1',
      versionNo: 4,
      name: '库存明细.xlsx',
      type: 'XLSX',
      size: '13 KB',
      uploadedBy: '林岚',
      uploadedAt: '刚刚',
      extractionStatus: 'succeeded',
    })
    vi.spyOn(workbenchApi, 'downloadWorkspaceFileVersion').mockResolvedValue(new Blob(['x']))
  })

  function teamFile(overrides: Partial<WorkspaceFile> = {}): WorkspaceFile {
    // 与 listTeamWorkspaceFileSummaries 的真实投影一致（评审低1）：团队摘要
    // 必带服务端判定的状态与能力字段，缺省的夹具不再代表真实响应。
    return {
      id: 'file-3',
      name: '库存明细.xlsx',
      type: 'XLSX',
      size: '12 KB',
      uploadedBy: '林岚',
      uploadedAt: '2026-09-12 09:00',
      logicalFileId: 'wfile-1',
      versionNo: 3,
      versionCount: 3,
      scanStatus: 'clean',
      parseStatus: 'succeeded',
      canDownload: true,
      canReference: true,
      ...overrides,
    }
  }

  function versionItem(overrides: Partial<WorkspaceFileVersion> = {}): WorkspaceFileVersion {
    return {
      versionNo: 3,
      fileId: 'file-3',
      logicalFileId: 'wfile-1',
      name: '库存明细.xlsx',
      type: 'XLSX',
      size: '12 KB',
      note: '补充 9 月数据',
      uploadedBy: '林岚',
      uploadedAt: '2026-09-12 09:00',
      scanStatus: 'clean',
      parseStatus: 'succeeded',
      current: true,
      canDownload: true,
      ...overrides,
    }
  }

  function versionPage(items: WorkspaceFileVersion[]): WorkspaceFileVersionPage {
    return {
      logicalFileId: 'wfile-1',
      name: '库存明细.xlsx',
      status: 'active',
      latestVersionNo: 2,
      versionCount: items.length,
      items,
    }
  }

  it('关闭一个文件再打开另一个文件时不得残留上一个文件的版本（评审 P1）', async () => {
    // 宿主关闭对话框时仍保留逻辑文件 id，组件实例因此被复用：不清空上一份结果就会
    // 把 A 的版本历史渲染在 B 的文件名之下，行内「下载」还会用 A 的版本号请求 B。
    vi.mocked(workbenchApi.listWorkspaceFileVersions).mockImplementation(async (_ws: string, logicalFileId: string) =>
      versionPage(logicalFileId === 'wfile-a'
        ? [versionItem({ logicalFileId: 'wfile-a', versionNo: 7, fileId: 'file-a7', name: 'A.xlsx' })]
        : [versionItem({ logicalFileId: 'wfile-b', versionNo: 2, fileId: 'file-b2', name: 'B.xlsx' })]))
    const { wrapper } = await mountView(workspace({
      files: [
        teamFile({ id: 'file-a', name: 'A.xlsx', logicalFileId: 'wfile-a', versionNo: 7, versionCount: 7 }),
        teamFile({ id: 'file-b', name: 'B.xlsx', logicalFileId: 'wfile-b', versionNo: 2, versionCount: 2 }),
      ],
    }))

    const entries = wrapper.findAll('[data-testid="workspace-file-versions"]')
    expect(entries).toHaveLength(2)
    await entries[0]!.trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="file-versions-dialog"]').text()).toContain('V7')

    await wrapper.find('[data-testid="file-versions-close"]').trigger('click')
    await flushPromises()

    await entries[1]!.trigger('click')
    await flushPromises()

    const body = wrapper.find('[data-testid="file-versions-dialog"]').text()
    expect(body).toContain('V2')
    expect(body, '不得在 B 的标题下渲染 A 的版本历史').not.toContain('V7')

    const downloads = wrapper.findAll('[data-testid="file-versions-download"]')
    expect(downloads).toHaveLength(1)
    await downloads[0]!.trigger('click')
    await flushPromises()
    expect(workbenchApi.downloadWorkspaceFileVersion).toHaveBeenLastCalledWith('ws-team', 'wfile-b', 2)
  })

  it('名册未就绪（角色未知）时不渲染上传入口，避免注定 403 的假入口（评审 P2）', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockRejectedValue(new Error('名册失败'))
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    expect(wrapper.find('[data-testid="workspace-file-upload-version"]').exists()).toBe(false)
    // 读取轨不受影响：版本入口仍在。
    expect(wrapper.find('[data-testid="workspace-file-versions"]').exists()).toBe(true)
  })

  it('只有 logicalFileId 而没有版本号时不渲染空白徽标（评审 nit）', async () => {
    const { wrapper } = await mountView(workspace({
      files: [teamFile({ versionNo: undefined, versionCount: undefined })],
    }))

    expect(wrapper.find('[data-testid="workspace-file-versions"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workspace-file-version"]').exists()).toBe(false)
  })

  async function selectVersionFile(wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'], file: File) {
    const input = wrapper.find('[data-testid="workspace-file-upload-input"]')
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
  }

  it('文件行显示版本号，且只在多于一个版本时补版本总数', async () => {
    const { wrapper } = await mountView(workspace({
      files: [
        teamFile({ versionNo: 2, versionCount: 2 }),
        teamFile({ id: 'file-a', name: '供应商清单.docx', logicalFileId: 'wfile-2', versionNo: 1, versionCount: 1 }),
      ],
    }))

    const labels = wrapper.findAll('[data-testid="workspace-file-version"]')
    expect(labels).toHaveLength(2)
    expect(labels[0]!.text()).toBe('V2 · 共 2 个版本')
    expect(labels[1]!.text()).toBe('V1')
    // 既有名称/大小/类型/上传人布局保持不变。
    expect(wrapper.text()).toContain('库存明细.xlsx')
    expect(wrapper.text()).toContain('12 KB · 林岚上传 · 2026-09-12 09:00')
    expect(wrapper.text()).toContain('XLSX')
  })

  it('「版本」入口打开对话框，并按逻辑文件 id 请求版本列表', async () => {
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    // 未打开对话框前不发版本请求。
    expect(workbenchApi.listWorkspaceFileVersions).not.toHaveBeenCalled()
    await wrapper.find('[data-testid="workspace-file-versions"]').trigger('click')
    await flushPromises()

    expect(workbenchApi.listWorkspaceFileVersions).toHaveBeenCalledWith('ws-team', 'wfile-1')
    expect(wrapper.find('[data-testid="file-versions-dialog"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="file-versions-row"]').exists()).toBe(true)
  })

  it('归档空间隐藏上传入口，但保留版本列表与历史下载（引用入口随执行轨隐藏）', async () => {
    const { wrapper } = await mountView(workspace({
      status: 'archived',
      archivedAt: '2026-09-13T00:00:00.000Z',
      files: [teamFile()],
    }))

    expect(wrapper.find('[data-testid="workspace-file-upload-version"]').exists()).toBe(false)
    await wrapper.find('[data-testid="workspace-file-versions"]').trigger('click')
    await flushPromises()

    expect(workbenchApi.listWorkspaceFileVersions).toHaveBeenCalledWith('ws-team', 'wfile-1')
    expect(wrapper.find('[data-testid="file-versions-download"]').exists()).toBe(true)
    // 归档执行轨：与「引用到对话」同口径，不提供「引用此版本」。
    expect(wrapper.find('[data-testid="file-versions-reference"]').exists()).toBe(false)
  })

  it('身份未知时没有上传入口，但保留可读的版本入口', async () => {
    vi.mocked(workbenchApi.listWorkspaceMembers).mockResolvedValue({ items: [], currentUserRole: null })
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    expect(wrapper.find('[data-testid="workspace-file-upload-version"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-file-versions"]').exists()).toBe(true)
  })

  it('活跃团队空间的成员可见上传新版本入口', async () => {
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    expect(wrapper.find('[data-testid="workspace-file-upload-version"]').exists()).toBe(true)
  })

  it('评审低1：解析失败的团队文件显示状态且没有引用入口（canReference 必须显式为真）', async () => {
    const { wrapper } = await mountView(workspace({
      files: [teamFile({ parseStatus: 'failed', canReference: false })],
    }))

    const status = wrapper.find('[data-testid="workspace-file-parse-status"]')
    expect(status.exists()).toBe(true)
    expect(status.text()).toContain('解析失败')
    expect(wrapper.find('[data-testid="workspace-file-reference"]').exists()).toBe(false)
    // 版本与上传入口不受引用门控影响（失败版本仍可追溯、可上传新版本修复）。
    expect(wrapper.find('[data-testid="workspace-file-versions"]').exists()).toBe(true)
  })

  it('评审低1：团队摘要缺省 canReference 字段时同样不提供引用入口', async () => {
    const { wrapper } = await mountView(workspace({
      files: [teamFile({ canReference: undefined })],
    }))

    expect(wrapper.find('[data-testid="workspace-file-reference"]').exists()).toBe(false)
  })

  it('评审低1：个人空间文件没有解析管线字段，引用入口保持原样（AC-23）', async () => {
    const personal = workspace({ type: 'personal', files: [{
      id: 'p-file-1', name: '个人材料.pdf', type: 'PDF', size: '8 KB',
      uploadedBy: '林岚', uploadedAt: '2026-09-12 09:00',
    }] })
    const { wrapper } = await mountView(personal)

    expect(wrapper.find('[data-testid="workspace-file-reference"]').exists()).toBe(true)
  })

  it('上传新版本先询问可选更新说明，成功后刷新文件列表使新版本成为当前', async () => {
    vi.spyOn(ElMessageBox, 'prompt').mockResolvedValue({ value: '补充 10 月数据' } as never)
    const { wrapper, contentStore } = await mountView(workspace({ files: [teamFile({ versionNo: 2, versionCount: 2 })] }))
    const refreshCallsBefore = vi.mocked(contentStore.refresh).mock.calls.length
    // 模拟服务端刷新：新版本成为文件列表展示的当前版本。
    vi.mocked(contentStore.refresh).mockImplementation(async () => {
      contentStore.workspaces.splice(
        0,
        contentStore.workspaces.length,
        workspace({ files: [teamFile({ id: 'file-4', versionNo: 4, versionCount: 4 })] }),
      )
    })
    const file = new File(['库存'], '库存明细 10月.xlsx', { type: 'application/vnd.ms-excel' })

    await wrapper.find('[data-testid="workspace-file-upload-version"]').trigger('click')
    await selectVersionFile(wrapper, file)

    expect(ElMessageBox.prompt).toHaveBeenCalled()
    expect(workbenchApi.uploadWorkspaceFileVersion).toHaveBeenCalledWith('ws-team', 'wfile-1', file, '补充 10 月数据')
    expect(vi.mocked(contentStore.refresh).mock.calls.length).toBeGreaterThan(refreshCallsBefore)
    expect(wrapper.find('[data-testid="workspace-file-version"]').text()).toBe('V4 · 共 4 个版本')
  })

  it('解析失败时行内说明「原版本未受影响」，不刷新列表、当前版本标记不变', async () => {
    vi.spyOn(ElMessageBox, 'prompt').mockResolvedValue({ value: '' } as never)
    vi.mocked(workbenchApi.uploadWorkspaceFileVersion).mockRejectedValue(
      new Error('文件解析失败（m4-basic-v1）：无法读取工作表'),
    )
    const { wrapper, contentStore } = await mountView(workspace({ files: [teamFile({ versionNo: 2, versionCount: 2 })] }))
    const refreshCallsBefore = vi.mocked(contentStore.refresh).mock.calls.length

    await wrapper.find('[data-testid="workspace-file-upload-version"]').trigger('click')
    await selectVersionFile(wrapper, new File(['坏数据'], '库存明细.xlsx', { type: 'application/vnd.ms-excel' }))

    // 空更新说明原样传给客户端，由客户端决定不发送 X-File-Note。
    expect(workbenchApi.uploadWorkspaceFileVersion).toHaveBeenCalledWith('ws-team', 'wfile-1', expect.any(File), '')
    const error = wrapper.find('[data-testid="workspace-file-upload-error"]')
    expect(error.exists()).toBe(true)
    expect(error.text()).toContain('文件解析失败')
    expect(error.text()).toContain('原版本未受影响')
    // 失败不刷新文件列表，行内仍显示原版本。
    expect(vi.mocked(contentStore.refresh).mock.calls.length).toBe(refreshCallsBefore)
    expect(wrapper.find('[data-testid="workspace-file-version"]').text()).toBe('V2 · 共 2 个版本')
  })

  it('取消更新说明弹窗时不发起上传', async () => {
    vi.spyOn(ElMessageBox, 'prompt').mockRejectedValue(new Error('cancel'))
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    await wrapper.find('[data-testid="workspace-file-upload-version"]').trigger('click')
    await selectVersionFile(wrapper, new File(['库存'], '库存明细.xlsx', { type: 'application/vnd.ms-excel' }))

    expect(workbenchApi.uploadWorkspaceFileVersion).not.toHaveBeenCalled()
  })

  it('「引用此版本」把该版本的不可变对象 id 作为引用 id 交给群聊', async () => {
    vi.mocked(workbenchApi.listWorkspaceFileVersions).mockResolvedValue(versionPage([
      versionItem({ versionNo: 3, fileId: 'file-object-3', current: true, note: null }),
      versionItem({ versionNo: 1, fileId: 'file-object-1', current: false }),
    ]))
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))

    await wrapper.find('[data-testid="workspace-file-versions"]').trigger('click')
    await flushPromises()
    const rows = wrapper.findAll('[data-testid="file-versions-row"]')
    await rows[1]!.find('[data-testid="file-versions-reference"]').trigger('click')
    await flushPromises()

    const referenced = (wrapper.emitted('use-file') ?? []).map(([file]) => file as WorkspaceFile)
    expect(referenced).toHaveLength(1)
    // 引用的是所选版本的对象 id，而不是逻辑文件 id 或文件列表当前版本。
    expect(referenced[0]!.id).toBe('file-object-1')
    expect(referenced[0]!.logicalFileId).toBe('wfile-1')
  })

  it('个人空间不渲染任何版本 UI，也不发出版本请求（AC-23）', async () => {
    route.params = { id: 'ws-personal' }
    const { wrapper } = await mountView(workspace({
      id: 'ws-personal',
      type: 'personal',
      owner: '周航',
      members: ['周航'],
      memberCount: 1,
      // 即便夹具带上了版本字段，个人空间也不得渲染或请求版本 UI。
      files: [teamFile()],
    }), { ownerName: '周航' })

    expect(workbenchApi.listWorkspaceFileVersions).not.toHaveBeenCalled()
    expect(workbenchApi.uploadWorkspaceFileVersion).not.toHaveBeenCalled()
    expect(workbenchApi.downloadWorkspaceFileVersion).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="workspace-file-versions"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-file-upload-version"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-file-version"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="workspace-file-upload-input"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('V3')
  })

  it('版本对话框关闭按钮有 aria-label，关闭后焦点回到「版本」触发按钮', async () => {
    const { wrapper } = await mountView(workspace({ files: [teamFile()] }))
    // happy-dom 只对已挂到 document 的元素维护 activeElement。
    document.body.appendChild(wrapper.element)
    const trigger = wrapper.find('[data-testid="workspace-file-versions"]')
    ;(trigger.element as HTMLElement).focus()
    await trigger.trigger('click')
    await flushPromises()

    const close = wrapper.find('[data-testid="file-versions-close"]')
    expect(close.attributes('aria-label')).toBe('关闭文件版本')
    // 先把焦点移进弹窗再关闭，否则断言可能空转（关闭前 activeElement 一直是触发按钮，
    // 恢复焦点与「从未移动」无法区分——规格评审 F4）。
    ;(close.element as HTMLElement).focus()
    expect(document.activeElement).toBe(close.element)
    await close.trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
  })
})

