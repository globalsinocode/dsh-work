<script setup lang="ts">
import { computed, onBeforeUnmount, provide, ref, watch } from 'vue'
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router'
import { spaceRoutes, spaceView } from '@/composables/space-routes'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Cpu, MoreFilled } from '@element-plus/icons-vue'

import { WorkbenchApiError, workbenchApi } from '@/api/client'
import { projectTaskDetailKey } from '@/composables/project-task-detail'
import ProjectTaskCompleteDialog from '@/components/ProjectTaskCompleteDialog.vue'
import ProjectTaskEditorDialog from '@/components/ProjectTaskEditorDialog.vue'
import type {
  ProjectTask,
  ProjectTaskAction,
  ProjectTaskEvent,
  ProjectTaskStatus,
  WorkspaceAgentMember,
  WorkspaceFile,
  WorkspaceMember,
} from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { formatRunMoment, scheduleLabel, scheduleReasonLabel } from '@/utils/project-task-schedule'
import {
  assignedTo,
  daysUntil,
  formatTaskDate,
  groupTasks,
  hasRecurringSchedule,
  isRunning,
  lastRunFailed,
  scheduleHalted,
  taskSecondary,
  taskStatusLabels,
  taskTimePhrase,
  type TaskTone,
} from '@/utils/project-task-display'

/**
 * 项目空间任务页签（docs/design/project-space-plan.md 第 5、11 节）。
 * TK-S1（docs/development/feature-rules.md 3.9）：列表按 进行中 / 未开始 / 已完成 分组，
 * 每行一条副信息与一个时间短语，一个情境主操作，其余收进 ⋯；人只决定“完成”，未开始 → 进行中由平台自动推进。
 * 写入口按服务端返回的 allowedActions 渲染，服务端仍是最终裁决。
 *
 * 传入 detailTaskId 时展示任务详情（/workspaces/:id/tasks/:taskId）：主区是标题、状态、任务说明与
 * 任务对话（子路由 .../thread/:conversationId），任务信息传送到右栏顶部（右栏不可见时就地显示）。
 */
const props = defineProps<{
  workspaceId: string
  workspaceName: string
  /** 空间成员且空间未归档。 */
  canWrite: boolean
  members: WorkspaceMember[]
  agentMembers: WorkspaceAgentMember[]
  files: WorkspaceFile[]
  /** 当前用户（“我负责的”筛选）。 */
  currentUserId?: string | null
  /** 任务详情模式：当前查看的任务；为空时展示任务列表。 */
  detailTaskId?: string | null
  /** 任务信息的传送目标（右栏中已挂载的元素）；为空时在主区就地显示。 */
  taskInfoTarget?: HTMLElement | null
}>()

const emit = defineEmits<{
  count: [value: number]
  /** 写入被拒绝（如空间已在别处归档、角色变化）：宿主据此刷新空间状态与角色。 */
  stale: []
}>()

const route = useRoute()
const router = useRouter()
const tasks = ref<ProjectTask[]>([])
const loading = ref(false)
const loadError = ref(false)
const busyTaskId = ref('')
let requestSeq = 0

/** 单页上限（服务端 limit 最大 100）。 */
const PAGE_SIZE = 100

/** TK4：按游标连续翻页取完全部任务，再在前端分组与筛选；任何一页失败都保留上一次的列表。 */
async function load() {
  const workspaceId = props.workspaceId
  if (!workspaceId) return
  const seq = ++requestSeq
  loading.value = true
  loadError.value = false
  try {
    let page = await workbenchApi.listProjectTasks(workspaceId, { limit: PAGE_SIZE })
    const items = [...page.items]
    while (page.nextCursor) {
      page = await workbenchApi.listProjectTasks(workspaceId, { limit: PAGE_SIZE, cursor: page.nextCursor })
      if (seq !== requestSeq) return
      items.push(...page.items)
    }
    if (seq !== requestSeq) return
    tasks.value = items
    emit('count', page.total)
  } catch {
    if (seq !== requestSeq) return
    loadError.value = true
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

/** 宿主触发的刷新（如别处新建了任务）：合并 2 秒内的多次请求，避免每次都重新取完所有页。 */
const RELOAD_COALESCE_MS = 2000
let reloadTimer: ReturnType<typeof setTimeout> | null = null
let lastReloadAt = 0
function scheduleReload() {
  if (reloadTimer) return
  const wait = Math.max(0, lastReloadAt + RELOAD_COALESCE_MS - Date.now())
  reloadTimer = setTimeout(() => {
    reloadTimer = null
    lastReloadAt = Date.now()
    void load()
  }, wait)
}
onBeforeUnmount(() => {
  if (reloadTimer) clearTimeout(reloadTimer)
})

/**
 * 写入失败后的收敛：页面不实时推送空间状态，停留在旧页面时（如空间已被创建人归档）
 * 写入会被服务端拒绝；此时重新拉取列表并通知宿主刷新空间，写入口随之隐藏（人工验收 7.2）。
 */
function onWriteFailed(error: unknown) {
  if (!(error instanceof WorkbenchApiError) || (error.status !== 403 && error.status !== 409)) return
  void refresh()
  emit('stale')
}

// ---------------------------------------------------------------------------
// 列表：分组、筛选与折叠
// ---------------------------------------------------------------------------

/** 执行时长等相对时间每 30 秒刷新一次。 */
const now = ref(new Date())
const nowTimer = setInterval(() => { now.value = new Date() }, 30_000)
onBeforeUnmount(() => clearInterval(nowTimer))

type TaskFilter = 'all' | 'mine'
const filter = ref<TaskFilter>('all')
const collapsed = ref<Record<ProjectTaskStatus, boolean>>({ in_progress: false, todo: false, done: true })

const visibleTasks = computed(() =>
  filter.value === 'mine' ? tasks.value.filter(task => assignedTo(task, props.currentUserId)) : tasks.value)
const groups = computed(() => groupTasks(visibleTasks.value, now.value))

function toggleGroup(status: ProjectTaskStatus) {
  collapsed.value = { ...collapsed.value, [status]: !collapsed.value[status] }
}

// ---------------------------------------------------------------------------
// 任务详情
// ---------------------------------------------------------------------------

const detailTask = ref<ProjectTask | null>(null)
const detailEvents = ref<ProjectTaskEvent[]>([])
const detailLoading = ref(false)
const detailError = ref('')
const stopping = ref(false)
let detailSeq = 0

const listPath = computed(() => spaceRoutes.tasks(props.workspaceId))

function taskPath(taskId: string) {
  return spaceRoutes.task(props.workspaceId, taskId)
}

/** 任务对话（会话视图：全部发言、执行记录与系统记录）；没有任务对话的旧任务为 null。 */
function threadPath(task: ProjectTask) {
  // 任务对话必须用 Session ID：Run ID 会让 ConversationView 进入单次执行详情（“最近执行”用
  // latestRunPath）。此前线程页对 Session 目标也会先请求 /runs/<sessionId> 得到 404，再靠
  // /sessions/<id> 兜底；该噪声已在 loadConversationTarget 里按 Session 前缀直接跳过。
  return task.sessionId ? spaceRoutes.taskThread(props.workspaceId, task.id, task.sessionId) : null
}

/**
 * 读取详情；停在详情根路径的任务若已有任务对话，直接替换到对话子路由，
 * 使“打开任务”即看到对话。已在对话子路由上时只刷新任务信息。
 */
async function loadDetail() {
  const taskId = props.detailTaskId
  if (!taskId || !props.workspaceId) return
  const seq = ++detailSeq
  detailLoading.value = true
  detailError.value = ''
  try {
    const [task, events] = await Promise.all([
      workbenchApi.getProjectTask(props.workspaceId, taskId),
      workbenchApi.listProjectTaskEvents(props.workspaceId, taskId).catch(() => [] as ProjectTaskEvent[]),
    ])
    if (seq !== detailSeq) return
    detailTask.value = task
    detailEvents.value = events
    const path = threadPath(task)
    if (path && spaceView(route) === 'task' && props.detailTaskId === task.id) await router.replace(path)
  } catch (error) {
    if (seq !== detailSeq) return
    detailTask.value = null
    detailEvents.value = []
    // 只有服务端明确判定任务不存在时才这样提示；其他失败（含接口缺失）一律按加载失败处理。
    detailError.value = error instanceof WorkbenchApiError && error.code === 'project_task_not_found'
      ? '任务不存在或已被移除'
      : '任务加载失败'
  } finally {
    if (seq === detailSeq) detailLoading.value = false
  }
}

/** 写动作后的统一刷新：列表（页签计数）始终刷新，详情模式另刷新当前任务。 */
async function refresh() {
  await Promise.all([load(), props.detailTaskId ? loadDetail() : Promise.resolve()])
}

watch(() => props.detailTaskId, (taskId) => {
  detailTask.value = null
  detailEvents.value = []
  detailError.value = ''
  if (taskId) void loadDetail()
}, { immediate: true })

async function stopRun() {
  const task = detailTask.value
  if (!task?.latestRunId || stopping.value) return
  stopping.value = true
  try {
    await workbenchApi.cancelRun(task.latestRunId)
    ElMessage.success('已请求停止执行')
    await refresh()
  } catch (error) {
    notifyActionFailure('停止执行', `任务“${task.title}”`, error, '稍后重试。')
    onWriteFailed(error)
  } finally {
    stopping.value = false
  }
}

provide(projectTaskDetailKey, {
  task: detailTask,
  events: detailEvents,
  can: (action) => Boolean(detailTask.value && can(detailTask.value, action)),
  start: async (prompt) => {
    const task = detailTask.value
    if (!task) return false
    return startTask(task, prompt)
  },
  refresh: () => refresh(),
})

// 任务对话里续接、重试会切换到新的 Run：任务状态随之变化，重新读取。
watch(() => route.params.conversationId, (next, previous) => {
  if (props.detailTaskId && next && previous && next !== previous) void loadDetail()
}, { flush: 'post' })

watch(() => props.workspaceId, () => {
  tasks.value = []
  filter.value = 'all'
  void load()
}, { immediate: true })

// 空间归档或本人角色变化后，已加载任务的 allowedActions 已过期：先按 canWrite 收起写入口，再重新拉取。
watch(() => props.canWrite, (writable) => {
  if (!writable) {
    editorDialog.value?.close()
    completeDialog.value?.close()
  }
  void refresh()
})

/** 写动作同时要求服务端允许与当前仍可写（归档、降为只读后立即隐藏，不等重新加载）。 */
function can(task: ProjectTask, action: ProjectTaskAction) {
  return props.canWrite && task.allowedActions.includes(action)
}

// ---------------------------------------------------------------------------
// 新建 / 编辑、标记完成（对话框见 ProjectTaskEditorDialog / ProjectTaskCompleteDialog）
// ---------------------------------------------------------------------------

const editorDialog = ref<InstanceType<typeof ProjectTaskEditorDialog>>()
const completeDialog = ref<InstanceType<typeof ProjectTaskCompleteDialog>>()
const openEdit = (task: ProjectTask) => editorDialog.value?.openEdit(task)
const openComplete = (task: ProjectTask) => completeDialog.value?.open(task)

async function onTaskSaved(created: ProjectTask | null, startNow: boolean) {
  await refresh()
  if (created && startNow) openThread(created)
}

// ---------------------------------------------------------------------------
// 任务动作
// ---------------------------------------------------------------------------

async function startTask(task: ProjectTask, prompt?: string): Promise<boolean> {
  if (busyTaskId.value) return false
  busyTaskId.value = task.id
  try {
    const started = await workbenchApi.startProjectTask(props.workspaceId, task.id, `project-task-start-${task.id}-${crypto.randomUUID()}`, prompt)
    ElMessage.success(`已交给“${task.assignee.type === 'agent' ? task.assignee.name : ''}”执行`)
    await load()
    if (props.detailTaskId === started.id) {
      detailTask.value = started
      void loadDetail()
    } else {
      openThread(started)
    }
    return true
  } catch (error) {
    notifyActionFailure('启动任务', `任务“${task.title}”`, error, '确认负责的 Agent 仍可用后重试。')
    onWriteFailed(error)
    return false
  } finally {
    busyTaskId.value = ''
  }
}

/** 在任务详情内打开任务对话（不跳到“对话”页签）。 */
function openThread(task: ProjectTask) {
  const path = threadPath(task)
  if (!path) return
  if (props.detailTaskId === task.id) void router.replace(path)
  else void router.push(path)
}

/** 恢复因连续失败或规则设置人失效而暂停的定时执行。 */
async function resumeSchedule(task: ProjectTask) {
  if (busyTaskId.value) return
  busyTaskId.value = task.id
  try {
    await workbenchApi.resumeProjectTaskSchedule(props.workspaceId, task.id)
    ElMessage.success('已恢复定时执行')
    await refresh()
  } catch (error) {
    notifyActionFailure('恢复定时执行', `任务“${task.title}”`, error, '刷新后重试。')
    onWriteFailed(error)
  } finally {
    busyTaskId.value = ''
  }
}

/** 重新打开已完成的任务（回到进行中）；未开始 / 进行中之间不再手动切换（TK2）。 */
async function reopen(task: ProjectTask) {
  if (busyTaskId.value) return
  busyTaskId.value = task.id
  try {
    await workbenchApi.setProjectTaskStatus(props.workspaceId, task.id, { status: 'in_progress' })
    await refresh()
  } catch (error) {
    notifyActionFailure('重新打开任务', `任务“${task.title}”`, error, '刷新后重试。')
    onWriteFailed(error)
  } finally {
    busyTaskId.value = ''
  }
}

async function removeTask(task: ProjectTask) {
  try {
    await ElMessageBox.confirm(
      '移除后任务不再出现在列表中；已有的任务对话与成果保留，可在历史对话与成果中查看。',
      `移除任务“${task.title}”？`,
      { confirmButtonText: '移除任务', cancelButtonText: '取消', type: 'warning', confirmButtonClass: 'el-button--danger' },
    )
  } catch {
    return
  }
  try {
    await workbenchApi.removeProjectTask(props.workspaceId, task.id)
    ElMessage.success('任务已移除')
    if (props.detailTaskId === task.id) void router.push(listPath.value)
    await load()
  } catch (error) {
    notifyActionFailure('移除任务', `任务“${task.title}”`, error, 'Agent 正在执行时请等待完成或先停止。')
    onWriteFailed(error)
  }
}

// ---------------------------------------------------------------------------
// 操作收敛：一个情境主操作，其余收进 ⋯
// ---------------------------------------------------------------------------

type Primary = { kind: 'resume' | 'start' | 'stop' | 'complete'; label: string }

/** 情境主操作。行内不放“停止”与“标记完成”（状态圈即完成），详情里才有。 */
function primaryFor(task: ProjectTask, inDetail: boolean): Primary | null {
  if (task.status === 'done') return null
  if (inDetail && isRunning(task) && can(task, 'start')) return { kind: 'stop', label: '停止' }
  if (scheduleHalted(task) && can(task, 'resume')) return { kind: 'resume', label: '恢复定时' }
  if (task.assignee.type === 'agent' && can(task, 'start') && !isRunning(task)) {
    return { kind: 'start', label: lastRunFailed(task) ? '重试' : '立即执行' }
  }
  if (inDetail && task.assignee.type === 'employee' && can(task, 'complete')) return { kind: 'complete', label: '标记完成' }
  return null
}

function runPrimary(task: ProjectTask, primary: Primary) {
  if (primary.kind === 'resume') void resumeSchedule(task)
  else if (primary.kind === 'start') void startTask(task)
  else if (primary.kind === 'stop') void stopRun()
  else openComplete(task)
}

type MenuCommand = 'primary' | 'run' | 'edit' | 'complete' | 'reopen' | 'remove'

/** 手机宽度下行内不放主操作按钮，主操作作为 ⋯ 菜单的第一项。 */
const narrowQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 720px)') : null
const narrow = ref(narrowQuery?.matches ?? false)
const onNarrowChange = (event: MediaQueryListEvent) => { narrow.value = event.matches }
narrowQuery?.addEventListener?.('change', onNarrowChange)
onBeforeUnmount(() => narrowQuery?.removeEventListener?.('change', onNarrowChange))

function menuFor(task: ProjectTask, inDetail: boolean) {
  const items: Array<{ command: MenuCommand; label: string }> = []
  const primary = !inDetail && narrow.value ? primaryFor(task, false) : null
  if (primary) items.push({ command: 'primary', label: primary.label })
  // 定时暂停 / 停止时主操作是“恢复定时”，执行入口留在菜单里（连续失败暂停后正需要重试）。
  if (scheduleHalted(task) && primary?.kind !== 'start' && task.status !== 'done'
    && task.assignee.type === 'agent' && can(task, 'start') && !isRunning(task)) {
    items.push({ command: 'run', label: lastRunFailed(task) ? '重试' : '立即执行' })
  }
  if (can(task, 'edit')) items.push({ command: 'edit', label: '编辑任务' })
  if (task.status === 'done') {
    if (can(task, 'set_status')) items.push({ command: 'reopen', label: '重新打开' })
  } else if (can(task, 'complete') && !(inDetail && task.assignee.type === 'employee')) {
    items.push({ command: 'complete', label: '标记完成' })
  }
  if (can(task, 'remove')) items.push({ command: 'remove', label: '移除任务' })
  return items
}

function onMenuCommand(task: ProjectTask, command: MenuCommand) {
  const primary = command === 'primary' ? primaryFor(task, false) : null
  if (primary) runPrimary(task, primary)
  else if (command === 'run') void startTask(task)
  else if (command === 'edit') openEdit(task)
  else if (command === 'complete') openComplete(task)
  else if (command === 'reopen') void reopen(task)
  else if (command === 'remove') void removeTask(task)
}

/** 状态圈：未完成时点一下 = 标记完成，已完成时 = 重新打开；没有权限时只是标记。 */
function markAction(task: ProjectTask): { label: string; run: () => void } | null {
  if (task.status === 'done') return can(task, 'set_status') ? { label: '重新打开', run: () => void reopen(task) } : null
  return can(task, 'complete') ? { label: '标记完成', run: () => openComplete(task) } : null
}

function markKind(task: ProjectTask): 'todo' | 'progress' | 'running' | 'done' {
  if (task.status === 'done') return 'done'
  if (isRunning(task)) return 'running'
  return task.status === 'in_progress' ? 'progress' : 'todo'
}

function assigneeInitial(task: ProjectTask) {
  return task.assignee.type === 'agent' ? '' : (task.assignee.displayName.trim().charAt(0) || '?').toUpperCase()
}

function assigneeName(task: ProjectTask) {
  return task.assignee.type === 'agent' ? task.assignee.name : task.assignee.displayName
}

// ---------------------------------------------------------------------------
// 详情：主操作、状态与任务信息
// ---------------------------------------------------------------------------

const detailPrimary = computed(() => (detailTask.value ? primaryFor(detailTask.value, true) : null))
const detailMenu = computed(() => (detailTask.value ? menuFor(detailTask.value, true) : []))
const detailSecondary = computed(() =>
  detailTask.value && detailTask.value.status !== 'done' ? taskSecondary(detailTask.value, now.value) : null)

const ICONS = {
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20c0-3.3 3.6-6 8-6s8 2.7 8 6',
  repeat: 'M17 2l4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  calendar: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  check: 'M20 6L9 17l-5-5',
  pause: 'M10 4H6v16h4zM18 4h-4v16h4z',
  pen: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
} as const

interface Fact {
  key: string
  icon: keyof typeof ICONS
  text: string
  tone: TaskTone
  action?: { label: string; run: () => void; testid: string }
}

/** 任务信息：每行图标 + 自述短语（4.5），不用“字段：值”。 */
const detailFacts = computed<Fact[]>(() => {
  const task = detailTask.value
  if (!task) return []
  const facts: Fact[] = [{ key: 'assignee', icon: 'person', text: `${assigneeName(task)} 负责`, tone: 'muted' }]
  if (task.status === 'done' && task.completedAt) {
    facts.push({ key: 'done', icon: 'check', text: `${formatTaskDate(task.completedAt)} 完成`, tone: 'success' })
  }
  if (task.assignee.type === 'agent') {
    const recurring = hasRecurringSchedule(task)
    facts.push({
      key: 'schedule',
      icon: 'repeat',
      text: recurring ? `${scheduleLabel(task.schedule)} 执行` : '手动执行',
      tone: 'muted',
      action: can(task, 'edit') ? { label: '修改', run: () => openEdit(task), testid: 'project-task-schedule-edit' } : undefined,
    })
    if (scheduleHalted(task)) {
      const state = task.scheduleState === 'paused' ? '定时已暂停' : '定时已停止'
      const reason = scheduleReasonLabel(task.scheduleReason)
      facts.push({
        key: 'halted',
        icon: 'pause',
        text: reason ? `${state}：${reason}` : state,
        tone: 'danger',
        action: can(task, 'resume') ? { label: '恢复', run: () => void resumeSchedule(task), testid: 'project-task-schedule-resume' } : undefined,
      })
    } else if (recurring && task.status !== 'done' && task.nextRunAt) {
      facts.push({ key: 'next', icon: 'clock', text: `${formatRunMoment(task.nextRunAt)} 下次执行`, tone: 'muted' })
    }
  }
  if (task.dueDate) {
    const days = task.status === 'done' ? null : daysUntil(task.dueDate)
    const overdue = days !== null && days < 0
    facts.push({
      key: 'due',
      icon: 'calendar',
      text: `${formatTaskDate(task.dueDate)} 截止${overdue ? ` · 逾期 ${-days} 天` : ''}`,
      tone: overdue ? 'danger' : 'muted',
    })
  }
  facts.push({
    key: 'follower',
    icon: 'eye',
    text: task.follower ? `${task.follower.displayName} 跟进` : '未设置跟进人',
    tone: 'muted',
    action: can(task, 'edit')
      ? { label: task.follower ? '更改' : '设置', run: () => { followerDialogOpen.value = true }, testid: 'project-task-follower-change' }
      : undefined,
  })
  facts.push({ key: 'created', icon: 'pen', text: `${formatTaskDate(task.createdAt)} 由 ${task.createdBy.displayName} 创建`, tone: 'muted' })
  return facts
})

const detailFileGroups = computed(() => {
  const task = detailTask.value
  if (!task) return []
  return [
    { key: 'input', label: '引用文件', files: task.inputFiles.map(file => `${file.name}（V${file.versionNo}）`) },
    { key: 'deliverable', label: '交付文件', files: task.deliverableFiles.map(file => file.name) },
  ].filter(group => group.files.length)
})

// ---------------------------------------------------------------------------
// 跟进人（TK-S2）：默认创建人，任一成员可更改为本空间的员工成员
// ---------------------------------------------------------------------------

const followerDialogOpen = ref(false)
const followerSaving = ref(false)
const canChangeFollower = computed(() => Boolean(detailTask.value && can(detailTask.value, 'edit')))
watch(() => props.detailTaskId, () => { followerDialogOpen.value = false })
// 打开期间空间归档或变为只读：收起选择器。
watch(canChangeFollower, (allowed) => { if (!allowed) followerDialogOpen.value = false })

async function chooseFollower(userId: string) {
  const task = detailTask.value
  if (!task || followerSaving.value || !canChangeFollower.value) return
  if (task.follower?.userId === userId) {
    followerDialogOpen.value = false
    return
  }
  followerSaving.value = true
  try {
    await workbenchApi.setProjectTaskFollower(props.workspaceId, task.id, userId)
    followerDialogOpen.value = false
    await refresh()
  } catch (error) {
    notifyActionFailure('更改跟进人', `任务“${task.title}”`, error, '刷新后重试。')
    // 被拒绝（成员已离开或停用、权限变化、冲突）：关闭选择器，刷新任务并请宿主刷新成员名册，
    // 不让人继续点已不可选的成员。
    followerDialogOpen.value = false
    if (error instanceof WorkbenchApiError && error.status >= 400 && error.status < 500) {
      void refresh()
      emit('stale')
    }
  } finally {
    followerSaving.value = false
  }
}

function memberInitial(name: string) {
  return (name.trim().charAt(0) || '?').toUpperCase()
}

defineExpose({ reload: scheduleReload })
</script>

<template>
  <section
    id="workspace-panel-tasks"
    class="project-tasks"
    :class="{ 'project-tasks--detail': detailTaskId }"
    role="tabpanel"
    aria-labelledby="workspace-tab-tasks"
  >
    <template v-if="!detailTaskId">
      <p v-if="loading && !tasks.length" class="project-tasks__muted">正在加载任务…</p>
      <el-alert v-else-if="loadError && !tasks.length" type="error" :closable="false" show-icon title="任务加载失败">
        <el-button size="small" @click="load">重试</el-button>
      </el-alert>
      <template v-else-if="tasks.length">
        <div v-if="currentUserId" class="project-tasks__filters" role="group" aria-label="筛选任务">
          <button
            v-for="option in ([['all', '全部'], ['mine', '我负责的']] as const)"
            :key="option[0]"
            type="button"
            class="project-tasks__filter"
            :class="{ 'is-active': filter === option[0] }"
            :aria-pressed="filter === option[0]"
            :data-testid="`project-task-filter-${option[0]}`"
            @click="filter = option[0]"
          >
            {{ option[1] }}
          </button>
        </div>

        <section
          v-for="group in groups"
          :key="group.status"
          class="project-task-group"
          data-testid="project-task-group"
          :data-status="group.status"
        >
          <h2 class="project-task-group__head">
            <button
              type="button"
              class="project-task-group__toggle"
              :aria-expanded="!collapsed[group.status]"
              data-testid="project-task-group-toggle"
              @click="toggleGroup(group.status)"
            >
              <svg class="project-task-group__chevron" :class="{ 'is-collapsed': collapsed[group.status] }" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
              {{ group.label }}
              <span class="project-task-group__count">{{ group.tasks.length }}</span>
            </button>
          </h2>
          <ul v-if="!collapsed[group.status]" class="project-task-group__list">
            <li
              v-for="task in group.tasks"
              :key="task.id"
              class="project-task"
              :class="{ 'project-task--done': task.status === 'done' }"
              data-testid="project-task-row"
            >
              <component
                :is="markAction(task) ? 'button' : 'span'"
                class="project-task__mark"
                :class="`project-task__mark--${markKind(task)}`"
                :type="markAction(task) ? 'button' : undefined"
                :aria-label="markAction(task)?.label ?? taskStatusLabels[task.status]"
                :title="markAction(task)?.label"
                data-testid="project-task-mark"
                @click="markAction(task)?.run()"
              >
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20">
                  <circle v-if="markKind(task) !== 'done'" cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="1.6" />
                  <path v-if="markKind(task) === 'progress'" d="M10 2.5a7.5 7.5 0 0 1 0 15z" fill="currentColor" />
                  <path v-if="markKind(task) === 'running'" class="project-task__spin" d="M10 2.5a7.5 7.5 0 0 1 7.5 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
                  <template v-if="markKind(task) === 'done'">
                    <circle cx="10" cy="10" r="8.5" fill="currentColor" />
                    <path d="M6.2 10.3l2.6 2.6 5-5.2" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                  </template>
                </svg>
              </component>

              <div class="project-task__main">
                <RouterLink class="project-task__title" data-testid="project-task-open" :to="taskPath(task.id)">{{ task.title }}</RouterLink>
                <p
                  v-if="taskSecondary(task, now)"
                  class="project-task__sub"
                  :class="`is-${taskSecondary(task, now)!.tone}`"
                  data-testid="project-task-secondary"
                >
                  {{ taskSecondary(task, now)!.text }}
                </p>
              </div>

              <span
                v-if="taskTimePhrase(task, now)"
                class="project-task__time"
                :class="`is-${taskTimePhrase(task, now)!.tone}`"
                data-testid="project-task-time"
              >
                <svg
                  aria-hidden="true"
                  class="project-task__time-icon"
                  :class="{ 'is-dimmed': taskTimePhrase(task, now)!.dimmed }"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  data-testid="project-task-time-icon"
                >
                  <path :d="ICONS[taskTimePhrase(task, now)!.icon]" />
                </svg>
                {{ taskTimePhrase(task, now)!.text }}
              </span>
              <span v-else class="project-task__time" aria-hidden="true"></span>

              <span class="project-task__person" data-testid="project-task-assignee-cell">
                <span class="project-task__avatar" :class="{ 'project-task__avatar--agent': task.assignee.type === 'agent' }" aria-hidden="true">
                  <el-icon v-if="task.assignee.type === 'agent'"><Cpu /></el-icon>
                  <template v-else>{{ assigneeInitial(task) }}</template>
                </span>
                <span class="project-task__person-name">{{ assigneeName(task) }}</span>
              </span>

              <div class="project-task__actions">
                <el-button
                  v-if="primaryFor(task, false)"
                  class="project-task__primary"
                  :class="{ 'is-sticky': primaryFor(task, false)!.kind === 'resume' }"
                  size="small"
                  :type="primaryFor(task, false)!.kind === 'resume' ? 'warning' : 'primary'"
                  plain
                  :loading="busyTaskId === task.id"
                  data-testid="project-task-primary"
                  @click="runPrimary(task, primaryFor(task, false)!)"
                >
                  {{ primaryFor(task, false)!.label }}
                </el-button>
                <el-dropdown v-if="menuFor(task, false).length" trigger="click" @command="(command: MenuCommand) => onMenuCommand(task, command)">
                  <el-button
                    class="project-task__more"
                    text
                    :icon="MoreFilled"
                    aria-label="更多任务操作"
                    data-testid="project-task-row-more"
                  />
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item
                        v-for="item in menuFor(task, false)"
                        :key="item.command"
                        :command="item.command"
                        :class="{ 'project-task-menu__danger': item.command === 'remove' }"
                      >
                        {{ item.label }}
                      </el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
            </li>
          </ul>
        </section>
        <el-empty v-if="!groups.length" :image-size="72" description="没有你负责的任务" />
      </template>
      <el-empty v-else description="还没有任务" />
    </template>

    <template v-else>
      <p v-if="detailLoading && !detailTask" class="project-task-detail__state project-tasks__muted">正在加载任务…</p>
      <div v-else-if="detailError && !detailTask" class="project-task-detail__state">
        <el-alert type="error" :closable="false" show-icon :title="detailError">
          <el-button size="small" @click="loadDetail()">重试</el-button>
        </el-alert>
      </div>

      <template v-else-if="detailTask">
        <header class="project-task-detail" data-testid="project-task-detail">
          <RouterLink class="project-task-detail__back" :to="listPath" data-testid="project-task-back">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
            任务
          </RouterLink>
          <div class="project-task-detail__head">
            <h1 class="project-task-detail__title">{{ detailTask.title }}</h1>
            <div class="project-task-detail__header-actions">
              <el-button
                v-if="detailPrimary"
                :data-testid="`project-task-primary-${detailPrimary.kind}`"
                :type="detailPrimary.kind === 'stop' ? 'danger' : detailPrimary.kind === 'resume' ? 'warning' : detailPrimary.kind === 'complete' ? 'success' : 'primary'"
                :plain="detailPrimary.kind === 'stop'"
                :loading="detailPrimary.kind === 'stop' ? stopping : busyTaskId === detailTask.id"
                @click="runPrimary(detailTask, detailPrimary)"
              >
                {{ detailPrimary.label }}
              </el-button>
              <el-dropdown v-if="detailMenu.length" trigger="click" @command="(command: MenuCommand) => onMenuCommand(detailTask!, command)">
                <el-button
                  data-testid="project-task-more"
                  aria-label="更多任务操作"
                  :icon="MoreFilled"
                  :loading="busyTaskId === detailTask.id && !detailPrimary"
                />
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item
                      v-for="item in detailMenu"
                      :key="item.command"
                      :command="item.command"
                      :class="{ 'project-task-menu__danger': item.command === 'remove' }"
                    >
                      {{ item.label }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </div>
          </div>
          <div class="project-task-detail__status">
            <span class="project-task__chip" :class="`project-task__chip--${detailTask.status}`" data-testid="project-task-detail-status">
              {{ taskStatusLabels[detailTask.status] }}
            </span>
            <span
              v-if="detailSecondary"
              class="project-task-detail__sub"
              :class="`is-${detailSecondary.tone}`"
              data-testid="project-task-detail-secondary"
            >
              {{ detailSecondary.text }}
            </span>
          </div>
          <p v-if="detailTask.description" class="project-task-detail__description" data-testid="project-task-description">{{ detailTask.description }}</p>
        </header>

        <!-- 任务信息：右栏可见时传送到右栏顶部，否则就地显示在任务说明下方。 -->
        <Teleport defer :to="taskInfoTarget || 'body'" :disabled="!taskInfoTarget">
          <section
            class="project-task-info"
            :class="{ 'project-task-info--inline': !taskInfoTarget }"
            aria-label="任务信息"
            data-testid="project-task-info"
          >
            <ul class="project-task-info__facts">
              <li v-for="fact in detailFacts" :key="fact.key" class="project-task-info__fact" :class="`is-${fact.tone}`" :data-testid="`project-task-fact-${fact.key}`">
                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="ICONS[fact.icon]" /></svg>
                <span class="project-task-info__text">{{ fact.text }}</span>
                <template v-if="fact.action">
                  <span class="project-task-info__dot" aria-hidden="true">·</span>
                  <button
                    type="button"
                    class="project-task-info__action"
                    :data-testid="fact.action.testid"
                    :disabled="busyTaskId === detailTask.id"
                    @click="fact.action.run()"
                  >
                    {{ fact.action.label }}
                  </button>
                </template>
              </li>
            </ul>
            <div v-for="group in detailFileGroups" :key="group.key" class="project-task-info__files" :data-testid="`project-task-files-${group.key}`">
              <h2>{{ group.label }}</h2>
              <ul>
                <li v-for="file in group.files" :key="file">{{ file }}</li>
              </ul>
            </div>
          </section>
        </Teleport>

        <div class="project-task-detail__thread">
          <RouterView v-if="spaceView(route) === 'task-thread'" />
          <p v-else-if="!detailTask.sessionId" class="project-task-detail__placeholder project-tasks__muted">
            这个任务还没有任务对话。
          </p>
        </div>
      </template>
    </template>

    <el-dialog
      v-model="followerDialogOpen"
      title="跟进人"
      width="360px"
      class="project-task-follower-dialog"
      append-to-body
      data-testid="project-task-follower-dialog"
    >
      <ul class="project-task-follower__list" aria-label="选择跟进人">
        <li v-for="member in members" :key="member.userId">
          <button
            type="button"
            class="project-task-follower__option"
            :class="{ 'is-current': detailTask?.follower?.userId === member.userId }"
            :aria-pressed="detailTask?.follower?.userId === member.userId"
            :disabled="followerSaving || !canChangeFollower"
            data-testid="project-task-follower-option"
            @click="chooseFollower(member.userId)"
          >
            <span class="project-task__avatar" aria-hidden="true">{{ memberInitial(member.displayName) }}</span>
            <span class="project-task-follower__name">{{ member.displayName }}</span>
            <svg v-if="detailTask?.follower?.userId === member.userId" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
          </button>
        </li>
      </ul>
    </el-dialog>
    <ProjectTaskEditorDialog
      ref="editorDialog"
      :workspace-id="workspaceId"
      :workspace-name="workspaceName"
      :members="members"
      :agent-members="agentMembers"
      :files="files"
      @saved="onTaskSaved"
      @write-failed="onWriteFailed"
    />
    <ProjectTaskCompleteDialog
      ref="completeDialog"
      :workspace-id="workspaceId"
      :files="files"
      @completed="refresh"
      @write-failed="onWriteFailed"
    />
  </section>
</template>

<style scoped>
.project-tasks {
  display: flex;
  width: 100%;
  height: 100%;
  flex-direction: column;
  padding: 16px 24px 40px;
  overflow-y: auto;
  background: #fff;
}

.project-tasks__muted {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

/* 筛选 */
.project-tasks__filters {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}

.project-tasks__filter {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--dsh-color-border);
  border-radius: 14px;
  color: var(--dsh-color-text);
  background: #fff;
  font: inherit;
  font-size: var(--dsh-font-size-caption);
  cursor: pointer;
}

.project-tasks__filter.is-active {
  border-color: var(--dsh-color-ink);
  color: #fff;
  background: var(--dsh-color-ink);
}

/* 分组 */
.project-task-group + .project-task-group {
  margin-top: 8px;
}

.project-task-group__head {
  margin: 0;
  font-size: inherit;
}

.project-task-group__toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 4px;
  border: 0;
  color: var(--dsh-color-ink);
  background: none;
  font: inherit;
  font-size: var(--dsh-font-size-caption);
  font-weight: 600;
  cursor: pointer;
}

.project-task-group__chevron {
  color: var(--dsh-color-subtle);
  transition: transform 0.15s;
}

.project-task-group__chevron.is-collapsed {
  transform: rotate(-90deg);
}

.project-task-group__count {
  color: var(--dsh-color-subtle);
  font-weight: 400;
}

.project-task-group__list {
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--dsh-color-border);
}

/* 一行一任务：状态圈 | 标题 + 副信息 | 时间 | 负责人 | 操作 */
.project-task {
  position: relative;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr) 164px 132px 120px;
  gap: 12px;
  align-items: center;
  min-height: 56px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--dsh-color-border);
}

.project-task:hover,
.project-task:focus-within {
  background: #fafbfc;
}

.project-task__mark {
  position: relative;
  z-index: 2;
  display: grid;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  place-items: center;
  color: var(--dsh-color-subtle);
  background: none;
}

button.project-task__mark {
  cursor: pointer;
}

button.project-task__mark:hover {
  color: var(--dsh-color-success);
}

.project-task__mark--progress,
.project-task__mark--running {
  color: var(--dsh-color-brand);
}

.project-task__mark--done {
  color: var(--dsh-color-success);
}

.project-task__spin {
  transform-origin: 10px 10px;
  animation: project-task-spin 1s linear infinite;
}

@keyframes project-task-spin {
  to {
    transform: rotate(360deg);
  }
}

.project-task__main {
  min-width: 0;
}

.project-task__title {
  display: block;
  overflow: hidden;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-body);
  font-weight: 500;
  line-height: 20px;
  text-decoration: none;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 整行可点：标题链接铺满整行，状态圈与操作浮在上面。 */
.project-task__title::after {
  position: absolute;
  inset: 0;
  z-index: 1;
  content: '';
}

.project-task__title:focus-visible {
  outline: none;
}

.project-task__title:focus-visible::after {
  border-radius: 6px;
  outline: 2px solid var(--dsh-color-brand);
  outline-offset: -2px;
}

.project-task--done .project-task__title {
  color: var(--dsh-color-muted);
}

.project-task__sub {
  overflow: hidden;
  margin: 2px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.is-danger {
  color: var(--dsh-color-danger);
}

.is-active {
  color: var(--dsh-color-brand);
}

.is-success {
  color: var(--dsh-color-success);
}

.project-task__time {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  white-space: nowrap;
}

.project-task__time.is-danger {
  color: var(--dsh-color-danger);
}

.project-task__time-icon.is-dimmed {
  color: var(--dsh-color-border-strong);
}

.project-task__person {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
}

.project-task__person-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-task__avatar {
  display: inline-grid;
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  place-items: center;
  color: var(--dsh-color-brand-dark);
  background: var(--dsh-color-brand-soft);
  font-size: var(--dsh-font-size-badge);
  font-weight: 600;
}

.project-task__avatar--agent {
  color: #5b3fd0;
  background: #f1edff;
}

.project-task__actions {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}

.project-task__primary {
  opacity: 0;
}

.project-task:hover .project-task__primary,
.project-task:focus-within .project-task__primary,
.project-task__primary.is-sticky {
  opacity: 1;
}

@media (hover: none) {
  .project-task__primary {
    opacity: 1;
  }
}

.project-task__more {
  width: 32px;
  color: var(--dsh-color-muted);
}

:global(.project-task-menu__danger) {
  color: var(--dsh-color-danger) !important;
}

/* 任务详情 */
.project-tasks--detail {
  padding: 0;
  overflow: hidden;
}

.project-task-detail {
  flex: none;
  padding: 14px 24px 12px;
  border-bottom: 1px solid var(--dsh-color-border);
}

.project-task-detail__back {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  text-decoration: none;
}

.project-task-detail__back:hover {
  color: var(--dsh-color-brand);
}

.project-task-detail__head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-top: 6px;
}

.project-task-detail__title {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-header);
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.project-task-detail__header-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}

.project-task-detail__header-actions .el-button + .el-button,
.project-task-detail__header-actions .el-dropdown {
  margin-left: 0;
}

.project-task-detail__status {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  font-size: var(--dsh-font-size-caption);
}

.project-task__chip {
  flex: none;
  padding: 1px 10px;
  border-radius: var(--dsh-radius-sm);
  color: #475467;
  background: #f1f2f4;
  font-weight: 500;
  line-height: 22px;
}

.project-task__chip--in_progress {
  color: var(--dsh-color-brand-dark);
  background: var(--dsh-color-brand-soft);
}

.project-task__chip--done {
  color: var(--dsh-color-success);
  background: var(--dsh-color-success-soft);
}

.project-task-detail__sub {
  overflow: hidden;
  color: var(--dsh-color-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-task-detail__sub.is-danger {
  color: var(--dsh-color-danger);
}

.project-task-detail__sub.is-active {
  color: var(--dsh-color-brand);
}

.project-task-detail__description {
  margin: 10px 0 0;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-body);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.project-task-detail__state {
  padding: 20px 24px;
}

.project-task-detail__thread {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
}

.project-task-detail__placeholder {
  padding: 20px 24px;
}

/* 任务信息 */
.project-task-info {
  padding: 14px 16px;
}

.project-task-info--inline {
  flex: none;
  margin: 10px 24px 0;
  padding: 10px 12px;
  border-radius: var(--dsh-radius-sm);
  background: #f7f8fa;
}

.project-task-info__facts {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.project-task-info__fact {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
  line-height: 20px;
}

.project-task-info__fact svg {
  flex: none;
  color: var(--dsh-color-subtle);
}

.project-task-info__fact.is-danger,
.project-task-info__fact.is-danger svg {
  color: var(--dsh-color-danger);
}

.project-task-info__fact.is-success svg {
  color: var(--dsh-color-success);
}

.project-task-info__text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.project-task-info__dot {
  color: var(--dsh-color-subtle);
}

.project-task-info__action {
  flex: none;
  padding: 0;
  border: 0;
  color: var(--dsh-color-brand);
  background: none;
  font: inherit;
  cursor: pointer;
}

.project-task-info__action:disabled {
  color: var(--dsh-color-subtle);
  cursor: default;
}

.project-task-info__files {
  margin-top: 12px;
}

.project-task-info__files h2 {
  margin: 0 0 4px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
  font-weight: 500;
}

.project-task-info__files ul {
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
  line-height: 20px;
}

/* 跟进人选择 */
.project-task-follower__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.project-task-follower__option {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  gap: 10px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsh-radius-sm);
  color: var(--dsh-color-ink);
  background: none;
  font: inherit;
  font-size: var(--dsh-font-size-body);
  text-align: left;
  cursor: pointer;
}

.project-task-follower__option:hover,
.project-task-follower__option.is-current {
  background: #f3f6ff;
}

.project-task-follower__option svg {
  color: var(--dsh-color-brand);
}

.project-task-follower__name {
  flex: 1;
  min-width: 0;
}

/* 手机：行改为卡片（标题最多两行，负责人 · 时间一行） */
@media (max-width: 720px) {
  .project-tasks {
    padding: 12px 12px 40px;
  }

  .project-task {
    grid-template-columns: 22px minmax(0, 1fr) auto;
    grid-template-areas:
      'mark main actions'
      '. meta actions';
    row-gap: 4px;
    column-gap: 10px;
    padding: 10px 4px;
  }

  .project-task__mark {
    grid-area: mark;
    align-self: start;
    margin-top: 1px;
  }

  .project-task__main {
    grid-area: main;
  }

  .project-task__title {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    white-space: normal;
  }

  .project-task__actions {
    grid-area: actions;
    align-self: center;
  }

  .project-task__primary {
    display: none;
  }

  .project-task__more {
    width: 44px;
    height: 44px;
  }

  .project-task__person,
  .project-task__time {
    grid-row: 2;
  }

  .project-task__person {
    grid-column: 2;
    justify-self: start;
  }

  .project-task__time {
    grid-column: 2;
    justify-self: end;
  }

  .project-task__time:empty {
    display: none;
  }

  .project-task__avatar {
    width: 20px;
    height: 20px;
    font-size: var(--dsh-font-size-micro);
  }

  .project-task-detail {
    padding: 12px 16px 10px;
  }

  .project-task-detail__head {
    flex-wrap: wrap;
  }

  .project-task-info--inline {
    margin: 10px 16px 0;
  }
}
</style>
