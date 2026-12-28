<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { ArrowDown, Close, Document, Paperclip } from '@element-plus/icons-vue'
import TaskComposer from '@/components/TaskComposer.vue'
import { describeWorkspaceActivity } from '@/utils/workspace-activity-copy'
import { joinsSystemGroup, systemGroupSummary, type SystemTimelineItem } from '@/utils/group-system-records'

import ConversationMessageItem from '@/components/conversation/ConversationMessageItem.vue'
import MessageQuote from '@/components/conversation/MessageQuote.vue'
import CollabGroupRunEntry from './CollabGroupRunEntry.vue'
import GroupAutoReplyDetails from './GroupAutoReplyDetails.vue'
import GroupQuestionCard from './GroupQuestionCard.vue'
import GroupRecommendations from './GroupRecommendations.vue'
import { workbenchApi } from '@/api/client'
import { spaceRoutes } from '@/composables/space-routes'
import { useAuthStore } from '@/stores/auth'
import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useTaskStore } from '@/stores/tasks'
import type { AutoReplyPrompt, GroupRecommendation, QuestionResponse, TimelineMessageQuote, WorkspaceFile, WorkspaceTimelineItem } from '@/types/domain'
import { leavesEmptySession } from '@/utils/attachment-upload'
import { notifyActionFailure } from '@/utils/feedback'
import { useLongPress } from '@/composables/useLongPress'
import { useOpenAgentChat } from '@/composables/useOpenRecommendedAgent'
import { useSendLock } from '@/composables/useSendLock'
import { colleagueMentionId, mentionsUser, readMentions, splitMentions, type MentionOption } from '@/utils/mentions'
import { scheduleLabel } from '@/utils/project-task-schedule'
import '@/styles/conversation-thread.css'

/**
 * 群聊（S5d，D26～D28）：一个群组的讨论话题连续显示（段首“话题 · 时间”，已加载的第一段话题名就是
 * 首条消息时不再重复），任务以卡片出现，夹有系统记录；连续的建群、添加成员与 Agent 合为一行，点开看逐条
 * （docs/development/feature-rules.md 3.7，SM1～SM8）。执行记录并入 Agent 回复：已有回复的执行只由回复（“查看执行详情”）
 * 表示，还没有回复的执行以 Agent 条目显示进度或结果；它们不紧跟所答的问题时，上方显示一行引用（GC-S2）。
 * 每条消息可“回复”：引用原文，回复 Agent 即交给它，回复同事只提醒对方。发言规则与 A 的共享讨论一致（3.4）：不 @ 是讨论，@ Agent 才执行，
 * 群里只有自己和一个工作 Agent 时预选它且可取消，一条消息只交给一个 Agent；发送续写最近一段讨论，没有讨论时开启第一段。
 * @ 同事只登记站内提醒、不执行（D38），可与 @Agent 同时出现；
 * @ 本人的发言标注“@了你”。
 * 群助手的自动回复（GC-S5）带来源与“请协助”，没有执行详情；只给提问者看的进展写在输入区上方。
 * 任务卡片进入群组的任务详情，执行记录进入群组内的执行详情（与 A 同一页面）。
 */
const props = defineProps<{
  workspaceId: string
  canWrite: boolean
  archived: boolean
  mentionOptions: Array<{ id: string; name: string }>
  /** D38：可 @ 的群内同事（不含本人），@ 只提醒。 */
  colleagueOptions?: MentionOption[]
  focusSessionId?: string
  /** 通知带来的执行：定位到它的回复或执行条目并高亮（GC-S2）。 */
  focusRunId?: string
  /** @ 通知带来的消息：定位并高亮（GC-S5）。 */
  focusMessageId?: string
  /** 文件页签“引用到对话”带来的空间文件。 */
  pendingFile: WorkspaceFile | null
  /** 群助手成员：不算工作 Agent，不预选（3.4）。 */
  plannerMemberId?: string | null
  /** 头部“拆解项目”：每次 seq 递增时把 text 填进输入框，由人发送。 */
  draftRequest?: { seq: number; text: string } | null
  /** 宿主每次加一时重取最新一页：成员与群组状态变动的系统消息不经会话活动流推送。 */
  refreshRequest?: number
}>()
const emit = defineEmits<{ 'clear-file': []; 'draft-applied': []; focused: []; 'open-brief': [] }>()

const router = useRouter()
const authStore = useAuthStore()
const taskStore = useTaskStore()
const conversations = useCollabConversationStore()
const { sending, sendOnce } = useSendLock(() => `workspace:${props.workspaceId}`)

/** 已加载的时间线，新到旧（与接口一致）。 */
const items = ref<WorkspaceTimelineItem[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadError = ref('')
const loadingEarlier = ref(false)
const scroller = ref<HTMLElement>()
const expandedQuiet = ref<Set<string>>(new Set())
let generation = 0

const composer = ref<InstanceType<typeof TaskComposer> | null>(null)
let handledDraftSeq = 0
watch([() => props.draftRequest, composer], ([request, instance]) => {
  if (!request || !instance || request.seq <= handledDraftSeq) return
  handledDraftSeq = request.seq
  instance.setDraft(request.text)
  emit('draft-applied')
}, { immediate: true })

/** 群里只有自己和一个工作 Agent 时预选它（3.4）；用户可取消改为纯讨论。 */
const workAgents = computed(() => props.mentionOptions.filter(option => option.id !== props.plannerMemberId))
const singleAgent = computed(() => !props.colleagueOptions?.length && workAgents.value.length === 1 ? workAgents.value[0] : undefined)
const composerOptions = computed<MentionOption[]>(() => [
  ...props.mentionOptions.map(option => ({ ...option, kind: 'agent' as const })),
  ...(props.colleagueOptions ?? []),
])
const preselect = ref(true)
watch(singleAgent, () => { preselect.value = true })

/** 正在回复的消息（GC-S2）。`unavailableAgent` 是已停用、已移出或本人不能使用的被回复 Agent：只引用，不交给任何 Agent。 */
interface ReplyDraft {
  messageId: string
  quote: Pick<TimelineMessageQuote, 'senderName' | 'text'>
  files: Array<{ id: string; name: string }>
  unavailableAgent?: string
}
const reply = ref<ReplyDraft>()
/** 没有 @ Agent 时默认交给的那一个；回复不可用的 Agent 时只作为讨论发送。 */
const presetAgent = computed(() => reply.value?.unavailableAgent ? undefined : singleAgent.value)
/** 附件只随交给 Agent 的消息提交：员工删掉自动带上的 @ 后不显示，也不发送。 */
const replyFiles = computed(() =>
  composer.value?.mentionedAgentId || (preselect.value && presetAgent.value) ? reply.value?.files ?? [] : [])
const replyNotice = computed(() => reply.value?.unavailableAgent && !composer.value?.mentionedAgentId && !composer.value?.tooManyAgents
  ? `${reply.value.unavailableAgent}不可用，这条只作为讨论发送` : '')

/** 发送途中不能换引用、取消引用或增减附件：已提交的内容不会跟着变。 */
function startReply(item: MessageItem) {
  pressMenu.value = undefined
  if (sending.value) return
  const text = item.content.replace(/\s+/g, ' ').trim()
  const target = item.role === 'assistant'
    ? props.mentionOptions.find(option => option.id === item.agentMemberId)
    : isOwnMessage(item) ? undefined : props.colleagueOptions?.find(option => option.id === colleagueMentionId(item.senderId))
  const senderName = (item.role === 'assistant' ? item.agentName : item.senderName) ?? (item.role === 'assistant' ? 'Agent' : '成员')
  reply.value = {
    messageId: messageIdOf(item),
    quote: { senderName, text },
    files: item.role === 'assistant' && target ? [...item.files ?? []] : [],
    unavailableAgent: item.role === 'assistant' && !target ? senderName : undefined,
  }
  composer.value?.setAutoMention(target)
}

function cancelReply() {
  if (!reply.value) return
  reply.value = undefined
  composer.value?.setAutoMention(undefined)
}

function removeReplyFile(fileId: string) {
  if (reply.value) reply.value = { ...reply.value, files: reply.value.files.filter(file => file.id !== fileId) }
}

async function copyMessage(item: MessageItem) {
  pressMenu.value = undefined
  try {
    await navigator.clipboard.writeText(item.content)
    ElMessage.success('消息已复制')
  } catch {
    ElMessage.warning('复制失败，请重试')
  }
}

/** 手机上长按员工的消息弹出“回复”“复制”（长按不再选中文字）；Agent 的回复在底部一直显示“回复”。 */
const { open: pressMenu, cancel: cancelPress, onPointerDown, onPointerMove, onContextMenu } = useLongPress<MessageItem>()
/** 菜单显示在手指上方，不超出屏幕。 */
const pressMenuStyle = computed(() => pressMenu.value && {
  left: `${Math.min(Math.max(8, pressMenu.value.x - 76), window.innerWidth - 164)}px`,
  top: `${Math.max(8, pressMenu.value.y - 60)}px`,
})

type MessageItem = Extract<WorkspaceTimelineItem, { kind: 'message' }>
/** 显示条目：消息带格式化好的时间，可直接作为消息组件的 props。 */
type TaskItem = Extract<WorkspaceTimelineItem, { kind: 'task' }>
/** 同一次 Agent 执行新建的多个任务（群助手拆解项目）合为一张汇总卡片（方案 14.4）。 */
interface TaskBatchItem { kind: 'task-batch'; id: string; at: string; actorName: string | null; viaAgentName: string | null; tasks: TaskItem[] }
/** 系统消息：一条或按 SM8 合并的连续几条（SM1）。 */
interface SystemGroupItem { kind: 'system-group'; id: string; at: string; entries: SystemTimelineItem[] }
/**
 * `divider` 是段首的“话题 · 时间”；`segmentStart` 标出换到另一段会话的第一条，不插入分隔时
 * 跳转锚点（`data-session-id`）挂在这一条上（SM5）。`showQuestion`：Agent 的回复或执行没有紧跟所答的问题。
 */
type DisplayItem = (Exclude<WorkspaceTimelineItem, { kind: 'message' }> | (MessageItem & { createdAt: string }) | TaskBatchItem | SystemGroupItem)
  & { divider?: string; segmentStart?: boolean; showQuestion?: boolean }
type RunItem = Extract<WorkspaceTimelineItem, { kind: 'run' }>

/** 已加载范围内有 Agent 回复的执行：执行记录由回复代表，不再单独显示。 */
const repliedRunIds = computed(() => new Set(items.value.flatMap(item =>
  item.kind === 'message' && item.role === 'assistant' && item.runId ? [item.runId] : [])))
const runsById = computed(() => new Map(items.value.flatMap(item => item.kind === 'run' ? [[item.runId, item] as const] : [])))

/**
 * 显示对象按源条目缓存：源条目与分隔文字不变时返回同一个对象，消息子组件的 props 引用不变，
 * 时间线里任一执行状态变化时历史消息不跟着重渲染（模板里不再内联构造新对象）。
 */
const displayCache = new WeakMap<WorkspaceTimelineItem, DisplayItem>()
function displayItem(item: WorkspaceTimelineItem, divider?: string, segmentStart = false): DisplayItem {
  const cached = displayCache.get(item)
  if (cached && cached.divider === divider && Boolean(cached.segmentStart) === segmentStart) return cached
  const next: DisplayItem = item.kind === 'message'
    ? { ...item, divider, segmentStart, createdAt: formatTime(item.at) }
    : divider || segmentStart ? { ...item, divider, segmentStart } : item
  displayCache.set(item, next)
  return next
}

/**
 * 会话标题默认由首条消息推导：去首尾空白后取前 40 字，超出加“…”（与服务端 `truncateTitle` 一致）。
 * 已加载范围里第一段话题的标题正是这样推导出来的时候，段首分隔只是把下面的消息再说一遍，不插入（SM5）；
 * 从别的话题换过来时照常插入，否则看不出换了话题；改过名的标题也照常显示。
 */
function titleRepeatsMessage(title: string, content: string) {
  const text = content.trim()
  if (!text) return false
  return title.trim() === (text.length > 40 ? `${text.slice(0, 40)}…` : text)
}

/** 旧到新显示；讨论消息与执行换到另一段会话时插入“话题 · 时间”分隔。 */
const displayItems = computed<DisplayItem[]>(() => {
  let session: string | undefined
  const list = [...items.value].reverse().filter(item => item.kind !== 'run' || !repliedRunIds.value.has(item.runId)).map(item => {
    if (item.kind !== 'message' && item.kind !== 'run') return displayItem(item)
    if (item.sessionId === session) return displayItem(item)
    const firstTopic = session === undefined
    session = item.sessionId
    if (firstTopic && item.kind === 'message' && titleRepeatsMessage(item.sessionTitle, item.content)) return displayItem(item, undefined, true)
    return displayItem(item, `${item.sessionTitle} · ${formatTime(item.at)}`, true)
  })
  // 先收拢同一执行新建的任务：原本只隔着这些任务卡片的系统消息随之相邻，再按 SM8 合并。
  return groupSystemRecords(groupCreatedTasks(list)).map((item, index, all) => {
    const question = item.kind === 'message' || item.kind === 'run' ? item.question : undefined
    return question && all[index - 1]?.id !== timelineMessageId(question.messageId) ? withQuestion(item) : item
  })
})

/** 与 displayCache 一样按对象缓存，历史条目不因别处刷新而换成新对象。 */
const questionCache = new WeakMap<DisplayItem, DisplayItem>()
function withQuestion(item: DisplayItem): DisplayItem {
  let next = questionCache.get(item)
  if (!next) questionCache.set(item, next = { ...item, showQuestion: true })
  return next
}

/** 时间线里消息条目的 id 是消息 id 加前缀。 */
function timelineMessageId(messageId: string) {
  return `m:${messageId}`
}
function messageIdOf(item: MessageItem) {
  return item.id.slice(timelineMessageId('').length)
}

/** 所答问题的单行显示：去掉开头交给这个 Agent 的 @，它的名字就在上方。 */
function questionQuote(item: { agentName: string | null; question?: TimelineMessageQuote | null }) {
  const question = item.question!
  const text = item.agentName ? question.text?.replace(`@${item.agentName}`, '').trim() : undefined
  return text ? { ...question, text } : question
}

/** 系统消息统一显示为一组；紧挨着的、满足 SM8 的并入同一组（SM1、SM7）。 */
function groupSystemRecords(list: DisplayItem[]): DisplayItem[] {
  const result: DisplayItem[] = []
  for (const item of list) {
    if (item.kind !== 'system') {
      result.push(item)
      continue
    }
    const previous = result.at(-1)
    if (previous?.kind === 'system-group' && joinsSystemGroup(previous.entries[0]!, item)) {
      previous.entries.push(item)
      continue
    }
    result.push({ kind: 'system-group', id: `sg:${item.id}`, at: item.at, entries: [item] })
  }
  return result
}

function batchRunId(item: DisplayItem) {
  return item.kind === 'task' && item.event === 'created' && item.viaRunId ? item.viaRunId : null
}

/** 同一执行新建的任务之间只隔着这次执行的回复等条目时也合并：按 viaRunId 收拢到第一张卡片的位置。 */
function groupCreatedTasks(list: DisplayItem[]): DisplayItem[] {
  const counts = new Map<string, number>()
  for (const item of list) {
    const runId = batchRunId(item)
    if (runId) counts.set(runId, (counts.get(runId) ?? 0) + 1)
  }
  const batches = new Map<string, TaskBatchItem>()
  const result: DisplayItem[] = []
  for (const item of list) {
    const runId = batchRunId(item)
    if (!runId || (counts.get(runId) ?? 0) < 2) {
      result.push(item)
      continue
    }
    const task = item as TaskItem
    const batch = batches.get(runId)
    if (batch) {
      batch.tasks.push(task)
      continue
    }
    const next: TaskBatchItem = { kind: 'task-batch', id: `batch:${runId}`, at: task.at, actorName: task.actorName, viaAgentName: task.viaAgentName, tasks: [task] }
    batches.set(runId, next)
    result.push(next)
  }
  return result
}

/** 发送续写的讨论：最近一条讨论消息或执行记录所在的会话。 */
const latestSessionId = computed(() =>
  items.value.find(item => item.kind === 'message' || item.kind === 'run')?.sessionId as string | undefined)

// 时间线按新到旧排列，只看当前讨论最近的两条发言。
const predictionMessages = computed(() => {
  const recent: MessageItem[] = []
  if (loading.value || loadError.value || !latestSessionId.value) return recent
  if (props.focusSessionId && props.focusSessionId !== latestSessionId.value) return recent
  for (const item of items.value) {
    if (item.kind !== 'message' || item.sessionId !== latestSessionId.value) continue
    recent.unshift(item)
    if (recent.length === 2) break
  }
  return recent
})

function formatTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** 展开后的逐条时间：同一组都在 5 分钟内，只写时分。 */
function formatClock(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

function systemText(item: SystemTimelineItem) {
  if (item.activityKind === 'workspace_created') return `${item.actorName} 创建了群组`
  return describeWorkspaceActivity({
    kind: item.activityKind as Parameters<typeof describeWorkspaceActivity>[0]['kind'],
    actorDisplayName: item.actorName,
    actorUserId: item.actorId,
    subjectDisplayName: item.subjectName,
    safeMetadata: item.safeMetadata as Parameters<typeof describeWorkspaceActivity>[0]['safeMetadata'],
  })
}

/**
 * 已展开的合并系统消息，记展开时的组首那一条（只在本页内存中）：加载更早的消息后组首换成更早的一条、
 * 或实时刷新在组尾并入新的一条，这一条仍在组内，展开状态不丢；加载后一组拆成两行时，只有含这一条的那行展开。
 * 收起时清掉组内所有记录，免得之后并进来的另一组带着它自己的展开状态。
 */
const expandedEntries = ref<Set<string>>(new Set())
function isSystemExpanded(group: SystemGroupItem) {
  return group.entries.some(entry => expandedEntries.value.has(entry.id))
}
function toggleSystem(group: SystemGroupItem) {
  const next = new Set(expandedEntries.value)
  if (isSystemExpanded(group)) group.entries.forEach(entry => next.delete(entry.id))
  else next.add(group.entries[0]!.id)
  expandedEntries.value = next
}

const taskStatusLabels: Record<string, string> = { todo: '未开始', in_progress: '进行中', done: '已完成' }

/**
 * 任务卡片的标题行（与原型一致）：动作人是发起成员，“经 某 Agent”另以标签显示（S6）。
 */
function taskEventLabel(item: Extract<WorkspaceTimelineItem, { kind: 'task' }>) {
  const actor = item.actorName ?? '成员'
  if (item.event === 'created') return `${actor} 创建了任务`
  if (item.event === 'completed' && item.agentJudged && item.viaAgentName) return `${item.viaAgentName} 判断任务已完成`
  if (item.event === 'completed') return `${actor} 标记任务完成`
  if (item.event === 'edited') return `${actor} 修改了任务`
  if (item.event === 'reassigned') return `${actor} 改派了任务`
  if (item.event === 'status_changed') return `${actor} 修改了任务状态`
  const trigger = item.run?.scheduled ? '定时执行' : '执行'
  const outcome = item.run?.status === 'succeeded' ? '完成' : item.run?.status === 'cancelled' ? '已停止' : '失败'
  return `${item.task.assigneeName} ${trigger}${outcome}`
}

/** 经 Agent 修改的内容（S6）：改派与状态为“原 → 新”，编辑列出改动的字段。 */
function taskChangeText(item: Extract<WorkspaceTimelineItem, { kind: 'task' }>) {
  const changes = item.changes
  if (!changes) return ''
  if (item.event === 'reassigned') return `负责人 ${changes.from || '—'} → ${changes.to || '—'}`
  if (item.event === 'status_changed') {
    return `状态 ${taskStatusLabels[changes.from ?? ''] ?? changes.from ?? '—'} → ${taskStatusLabels[changes.to ?? ''] ?? changes.to ?? '—'}`
  }
  if (item.event !== 'edited') return ''
  const parts: string[] = []
  if (changes.title !== undefined) parts.push(`标题 ${changes.previous?.title ?? '—'} → ${changes.title}`)
  if (changes.dueDate !== undefined) parts.push(`截止 ${changes.previous?.dueDate ?? '未设置'} → ${changes.dueDate ?? '未设置'}`)
  if (changes.description !== undefined) parts.push('说明已更新')
  return parts.join(' · ')
}

function isOwnMessage(item: Extract<WorkspaceTimelineItem, { kind: 'message' }>) {
  return item.role === 'user' && item.senderId === authStore.user.id
}

/** 身份行标签：Agent 回复标执行状态；@ 本人的发言标“@了你”（D38）。 */
function messageTag(item: Extract<WorkspaceTimelineItem, { kind: 'message' }>) {
  return replyTag(item) ?? (!isOwnMessage(item) && mentionsUser(item, authStore.user.id) ? '@了你' : undefined)
}

function openRun(runId: string) {
  void router.push(spaceRoutes.conversation(props.workspaceId, runId))
}

/** 尚未结束的执行（与执行详情一致）。 */
const activeRunStatuses = ['queued', 'running', 'awaiting_approval', 'waiting', 'cancel_requested']

/** 回复所属执行还没结束或没有正常完成时（等待确认、失败、停止后仍有回复），在身份行标出。 */
function replyTag(item: Extract<WorkspaceTimelineItem, { kind: 'message' }>) {
  const run = item.role === 'assistant' && item.runId ? runsById.value.get(item.runId) : undefined
  if (run?.status === 'queued' || run?.status === 'running') return '执行中'
  if (run?.status === 'awaiting_approval' || run?.status === 'waiting') return '等待确认'
  if (run?.status === 'cancel_requested') return '正在停止'
  if (run?.status === 'failed') return '执行失败'
  if (run?.status === 'cancelled') return run.stoppedByName ? `${run.stoppedByName} 停止` : '已停止'
  return undefined
}

/**
 * 还在进行的执行读取 Run 详情并订阅其事件，Agent 条目据此显示步骤与计时；本人发起的执行
 * 已在发送时订阅。读取失败时条目只显示状态。
 * 已缓存为结束、群聊里却在进行的，可能在别处重新执行过（沿用同一个 Run），重新读取。
 */
watch(
  () => items.value.flatMap(item => item.kind === 'run' && activeRunStatuses.includes(item.status) ? [item.runId] : []),
  (runIds) => {
    for (const runId of runIds) {
      const cached = taskStore.getTask(runId)
      if (!cached || ['succeeded', 'failed', 'cancelled'].includes(cached.status)) void taskStore.loadTask(runId).catch(() => undefined)
    }
  },
)

const stoppingRunIds = ref<Set<string>>(new Set())

async function stopRun(item: RunItem) {
  if (stoppingRunIds.value.has(item.runId)) return
  stoppingRunIds.value = new Set([...stoppingRunIds.value, item.runId])
  try {
    await taskStore.cancelTask(item.runId)
    await reloadNewest()
  } catch (cause) {
    notifyActionFailure('停止执行', `${item.agentName ?? 'Agent'} 的执行`, cause, '稍后重试，或在执行详情中停止。')
  } finally {
    const next = new Set(stoppingRunIds.value)
    next.delete(item.runId)
    stoppingRunIds.value = next
  }
}

/**
 * 输入框的停止按钮针对本人正在执行的那一次，都在排队时为最近发起的；其他人发起的在各自的条目上停止。
 * 执行详情先于群聊状态收到结束或等待确认时，不再显示停止。
 */
function isOwnStoppable(item: WorkspaceTimelineItem): item is RunItem {
  if (item.kind !== 'run' || !['queued', 'running'].includes(item.status)) return false
  const task = taskStore.getTask(item.runId)
  return task?.requestedBy === authStore.user.id && ['queued', 'running'].includes(task.status)
}
const ownActiveRun = computed(() => {
  if (!props.canWrite || props.archived) return undefined
  const own = items.value.filter(isOwnStoppable)
  return own.find(item => item.status === 'running') ?? own[0]
})

/** 与单聊一样先确认：发送按钮刚变成停止按钮时，连点不会误停。 */
async function confirmStopOwnRun() {
  const run = ownActiveRun.value
  if (!run) return
  try {
    await ElMessageBox.confirm('停止后这一轮不会继续执行，已有对话和结果会保留。', `停止 ${run.agentName ?? 'Agent'} 的执行？`, {
      confirmButtonText: '停止本轮执行', cancelButtonText: '继续等待', type: 'warning',
    })
  } catch {
    return
  }
  // 确认期间可能已经结束，或停下来等待确认：不再停止。
  if (!items.value.some(item => item.id === run.id && isOwnStoppable(item))) {
    ElMessage.info('这次执行已结束或正在等待确认')
    return
  }
  await stopRun(run)
}

/** 能回答提问：在群里能发言，且能使用提问的 Agent（回答会交给它继续执行）。 */
function canAnswer(item: MessageItem | RunItem) {
  return props.canWrite && props.mentionOptions.some(option => option.id === item.agentMemberId)
}

const answeringQuestionIds = ref(new Set<string>())

/** 在提问卡片上作答（GC-S3）：先用返回的卡片替换本地的那张——它可能在已展开的更早内容里，重取最新一页取不到。 */
async function answerQuestion(questionId: string, responses: QuestionResponse[]) {
  if (answeringQuestionIds.value.has(questionId)) return
  const mentions = readMentions(responses.map(response => response.note).join('\n'), composerOptions.value)
  if (mentions.unspaced) {
    ElMessage.warning(`在“@${mentions.unspaced}”后加一个空格`)
    return
  }
  const current = generation
  answeringQuestionIds.value = new Set(answeringQuestionIds.value).add(questionId)
  try {
    const { accepted, question } = await workbenchApi.answerAgentQuestion(
      props.workspaceId, questionId, responses, splitMentions(mentions.ids).userIds,
    )
    if (current !== generation) return
    items.value = items.value.map(item =>
      (item.kind === 'message' || item.kind === 'run') && item.userQuestion?.id === questionId ? { ...item, userQuestion: question } : item)
    if (!accepted) {
      ElMessage.info(question.answer ? `${question.answer.userName}已经回答了` : '没能发送回答，请重试')
      return
    }
    await reloadNewest().catch(() => undefined)
    if (current === generation) await scrollToBottom()
    void conversations.refresh()
  } catch (cause) {
    notifyActionFailure('发送回答', '群聊', cause, '稍后重试，已选和已填的内容仍在卡片上。')
  } finally {
    const next = new Set(answeringQuestionIds.value)
    next.delete(questionId)
    answeringQuestionIds.value = next
  }
}

const handingOffRunIds = ref(new Set<string>())

/** 把推荐时的原问题交给群里的 Agent（GC-S4）。与作答一样先用返回的结果替换本地的，按钮可能在已展开的更早内容里。 */
async function handOff(runId: string, recommendation: GroupRecommendation) {
  if (handingOffRunIds.value.has(runId)) return
  const current = generation
  handingOffRunIds.value = new Set(handingOffRunIds.value).add(runId)
  try {
    const { accepted, recommendations } = await workbenchApi.handOffRecommendation(props.workspaceId, recommendation.id)
    if (current !== generation) return
    items.value = items.value.map(item =>
      (item.kind === 'message' || item.kind === 'run') && item.runId === runId && item.recommendations ? { ...item, recommendations } : item)
    if (!accepted) {
      const handed = recommendations.find(item => item.handedOffBy)
      ElMessage.info(handed ? `${handed.handedOffBy!.userName}已经交给${handed.name}了` : '没能交出，请重试')
      return
    }
    await reloadNewest().catch(() => undefined)
    if (current === generation) await scrollToBottom()
    void conversations.refresh()
  } catch (cause) {
    notifyActionFailure(`交给${recommendation.name}`, '群聊', cause, '稍后重试。')
    if (current === generation) void reloadNewest().catch(() => undefined)
  } finally {
    const next = new Set(handingOffRunIds.value)
    next.delete(runId)
    handingOffRunIds.value = next
  }
}

const askingHelperIds = ref(new Set<string>())

/** 群助手答不上，提问者请同事协助（GC-S5）；只受理一次。 */
async function askHelper(autoReplyId: string, helperName: string) {
  if (askingHelperIds.value.has(autoReplyId)) return
  const current = generation
  askingHelperIds.value = new Set(askingHelperIds.value).add(autoReplyId)
  try {
    await workbenchApi.askAutoReplyHelper(props.workspaceId, autoReplyId)
    if (current !== generation) return
    // 按钮可能在已展开的更早内容里，重取最新一页取不到：先替换本地的。
    items.value = items.value.map(item => item.kind === 'message' && item.autoReply?.id === autoReplyId
      ? { ...item, autoReply: { ...item.autoReply, helper: null, asked: { askerName: authStore.user.name, helperName } } }
      : item)
  } catch (cause) {
    notifyActionFailure('请同事协助', helperName, cause, '稍后重试，或直接 @ 对方。')
    if (current === generation) void reloadNewest().catch(() => undefined)
  } finally {
    const next = new Set(askingHelperIds.value)
    next.delete(autoReplyId)
    askingHelperIds.value = next
  }
}

/** 输入区上方的提示：连着活动流时以推送为准，否则取最近一次读到的。 */
const loadedPrompt = ref<AutoReplyPrompt | null>(null)
const autoReplyPrompt = computed(() => {
  const pushed = taskStore.autoReplyPrompts[props.workspaceId]
  if (pushed !== undefined) return pushed
  // 活动流断开后等不到结果，不能一直显示“正在查找”。
  return loadedPrompt.value?.searching && taskStore.closedWorkspaceStreams.has(props.workspaceId) ? null : loadedPrompt.value
})

const openAgentChat = useOpenAgentChat()

function openTask(item: Extract<WorkspaceTimelineItem, { kind: 'task' }>) {
  if (item.task.removed) {
    ElMessage.info('该任务已删除')
    return
  }
  void router.push(spaceRoutes.task(props.workspaceId, item.task.id))
}

function toggleQuiet(id: string) {
  const next = new Set(expandedQuiet.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expandedQuiet.value = next
}

async function load() {
  const current = ++generation
  loading.value = true
  loadError.value = ''
  try {
    const page = await workbenchApi.getWorkspaceTimeline(props.workspaceId)
    if (current !== generation) return
    items.value = page.items
    nextCursor.value = page.nextCursor
    loadedPrompt.value = page.autoReplyPrompt ?? null
    loading.value = false
    if (props.focusRunId) await focusRun(props.focusRunId, current)
    else if (props.focusMessageId) await focusMessage(props.focusMessageId, current)
    else if (props.focusSessionId) await focusSession(props.focusSessionId, current)
    else await scrollToBottom('auto')
  } catch (cause) {
    if (current === generation) loadError.value = cause instanceof Error ? cause.message : '群聊加载失败'
  } finally {
    if (current === generation) loading.value = false
  }
}

/** 断线期间新增的超过一页时，最多往前补这么多页。 */
const CATCH_UP_PAGES = 10
let reloadSequence = 0
let appliedReload = 0

/** 取最新一页；与已有内容之间还有没取到的，继续往前取到相接为止。 */
async function fetchNewest(current: number) {
  const page = await workbenchApi.getWorkspaceTimeline(props.workspaceId)
  const { autoReplyPrompt } = page
  const fetched = [...page.items]
  let cursor = page.nextCursor
  const newest = items.value[0]
  // 任务执行的条目按更新时间排序，会移到更新的位置：时间没变才说明接上了。
  const reaches = () => !newest || !cursor || fetched.some(item => item.at < newest.at || (item.id === newest.id && item.at === newest.at))
  for (let count = 1; count < CATCH_UP_PAGES && current === generation && !reaches(); count++) {
    const earlier = await workbenchApi.getWorkspaceTimeline(props.workspaceId, cursor!)
    const known = new Set(fetched.map(item => item.id))
    fetched.push(...earlier.items.filter(item => !known.has(item.id)))
    cursor = earlier.nextCursor
  }
  return { items: fetched, nextCursor: cursor, autoReplyPrompt, connected: reaches() }
}

/** 重取最新一页并与已展开的更早内容合并。`follow`：换上新内容前停在底部的，随后贴底。 */
async function reloadNewest(options: { follow?: boolean } = {}) {
  const current = generation
  const sequence = ++reloadSequence
  const page = await fetchNewest(current)
  // 较晚发起的重取已经换上：这次的内容更旧。
  if (current !== generation || sequence < appliedReload) return
  appliedReload = sequence
  // 请求期间可能已上翻，或首次加载刚按通知定位好：以这一刻的位置为准。首次加载自己决定停在哪里。
  const stick = options.follow && !loading.value && isNearBottom()
  loadedPrompt.value = page.autoReplyPrompt ?? null
  const fresh = new Set(page.items.map(item => item.id))
  const oldestFresh = page.items.at(-1)
  // 服务端按微秒时间与 id 排序，这里的时间只到毫秒：与这一页最后一条同一毫秒、却不在这一页里的条目排在它之后，也属于更早内容。
  // 补了多页仍接不上的，不留缺口：只保留新内容，更早的从这里往前加载。
  const older = oldestFresh && page.connected ? items.value.filter(item => !fresh.has(item.id) && item.at <= oldestFresh.at) : []
  items.value = [...reuseUnchanged(page.items), ...older]
  if (!older.length) nextCursor.value = page.nextCursor
  if (stick) await scrollToBottom('auto')
}

/** 实时刷新重取的最新一页里，内容没变的条目沿用已有对象，未变的消息不重渲染。 */
function reuseUnchanged(fresh: WorkspaceTimelineItem[]) {
  const known = new Map(items.value.map(item => [item.id, item]))
  return fresh.map((item) => {
    const previous = known.get(item.id)
    return previous && JSON.stringify(previous) === JSON.stringify(item) ? previous : item
  })
}

async function loadEarlier() {
  if (!nextCursor.value || loadingEarlier.value) return
  const current = generation
  const target = scroller.value
  const previousHeight = target?.scrollHeight ?? 0
  loadingEarlier.value = true
  try {
    const page = await workbenchApi.getWorkspaceTimeline(props.workspaceId, nextCursor.value)
    if (current !== generation) return
    const known = new Set(items.value.map(item => item.id))
    items.value = [...items.value, ...page.items.filter(item => !known.has(item.id))]
    nextCursor.value = page.nextCursor
    await nextTick()
    if (target) target.scrollTop += target.scrollHeight - previousHeight
  } catch (cause) {
    notifyActionFailure('加载更早的消息', '群聊', cause, '稍后重试。')
  } finally {
    loadingEarlier.value = false
  }
}

/** 向前翻页直到已加载的内容里有要找的条目，最多 10 页；期间换了群组时返回 false。 */
async function loadUntil(present: () => boolean, current: number) {
  for (let page = 0; page < 10 && !present() && nextCursor.value; page++) {
    await loadEarlier()
    if (current !== generation) return false
  }
  await nextTick()
  return true
}

/** 跳转后短暂高亮的条目。 */
const highlightedId = ref('')
let highlightTimer: ReturnType<typeof setTimeout> | undefined

/** 找到条目后滚动到中间并高亮；引用与通知共用。 */
async function jumpTo(find: () => string | undefined, current = generation) {
  if (!await loadUntil(() => Boolean(find()), current)) return true
  const id = find()
  const element = id ? scroller.value?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(id)}"]`) : undefined
  if (!id || !element) return false
  element.scrollIntoView({ block: 'center' })
  highlightedId.value = id
  if (highlightTimer) clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => { highlightedId.value = '' }, 1800)
  return true
}

async function jumpToMessage(messageId: string) {
  const id = timelineMessageId(messageId)
  if (!await jumpTo(() => items.value.some(item => item.id === id) ? id : undefined)) ElMessage.info('没有找到原消息')
}

/** 通知指向的执行：有回复时定位到回复，否则定位到执行条目。 */
function focusRun(runId: string, current: number) {
  return focusEntry(() => (items.value.find(item => item.kind === 'message' && item.role === 'assistant' && item.runId === runId)
    ?? items.value.find(item => item.kind === 'run' && item.runId === runId))?.id, '没有找到这次执行', current)
}

/** @ 通知指向的消息。 */
function focusMessage(messageId: string, current: number) {
  const id = timelineMessageId(messageId)
  return focusEntry(() => items.value.some(item => item.id === id) ? id : undefined, '没有找到原消息', current)
}

async function focusEntry(find: () => string | undefined, missing: string, current: number) {
  // 群聊已打开时，刚写入的内容可能还没有随活动流刷新出来。
  if (!find()) await reloadNewest().catch(() => undefined)
  if (current !== generation) return
  if (!await jumpTo(find, current)) {
    ElMessage.info(missing)
    await scrollToBottom('auto')
  }
  if (current === generation) emit('focused')
}

async function focusSession(sessionId: string, current: number) {
  const present = () => items.value.some(item => (item.kind === 'message' || item.kind === 'run') && item.sessionId === sessionId)
  if (!await loadUntil(present, current)) return
  const element = scroller.value?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(sessionId)}"]`)
  if (element) element.scrollIntoView({ block: 'start' })
  else await scrollToBottom('auto')
}

async function scrollToBottom(behavior: 'auto' | 'smooth' = 'smooth') {
  await nextTick()
  const target = scroller.value
  if (target) target.scrollTo({ top: target.scrollHeight, behavior })
}

/** 用户已上翻阅读历史（离底部超过 180px）时不自动贴底，与单聊页一致。 */
function isNearBottom() {
  const target = scroller.value
  return !target || target.scrollHeight - target.scrollTop - target.clientHeight <= 180
}

async function submit(payload: { prompt: string; files: File[]; workspaceId: string; mentions: string[]; confirm: () => void }) {
  if (!props.canWrite) return
  const replying = reply.value
  const allowed = new Set(props.mentionOptions.map(option => option.id))
  const { agentMemberIds, userIds } = splitMentions(payload.mentions)
  const mentioned = agentMemberIds.find(id => allowed.has(id))
  const memberId = mentioned ?? (preselect.value ? presetAgent.value?.id : undefined)
  const references = [...new Set([...(props.pendingFile ? [props.pendingFile.id] : []), ...(memberId ? replying?.files.map(file => file.id) ?? [] : [])])]
  if (!memberId && (payload.files.length || references.length)) {
    ElMessage.warning('带附件或引用文件的消息需要 @Agent 发起执行；纯讨论消息不支持附件。')
    return
  }
  if (payload.files.length + references.length > 5) {
    ElMessage.warning('每次对话最多添加 5 个文件')
    return
  }
  let createdSessionId: string | undefined
  try {
    // 续写最近一段讨论；群组还没有讨论时开启第一段（与 A 的空间内新对话同一入口）。
    let sessionId = latestSessionId.value
    if (!sessionId) createdSessionId = sessionId = (await workbenchApi.createSession({ title: payload.prompt, workspaceId: props.workspaceId })).id
    if (memberId) {
      const run = await taskStore.startRunWithSessionFiles(sessionId, {
        prompt: payload.prompt,
        attachments: payload.files,
        referencedFileIds: references,
        workspaceAgentMemberId: memberId,
        mentionedUserIds: userIds,
        replyToMessageId: replying?.messageId,
      })
      taskStore.subscribe(run.id)
    } else {
      await taskStore.postSessionMessage(sessionId, payload.prompt, userIds, replying?.messageId)
    }
    payload.confirm()
    if (reply.value === replying) reply.value = undefined
    if (props.pendingFile) emit('clear-file')
    await reloadNewest()
    await scrollToBottom()
    void conversations.refresh()
  } catch (cause) {
    // 第一段讨论的首条消息被拦截或附件上传失败：不留下没有内容的空讨论。
    if (createdSessionId && leavesEmptySession(cause)) await workbenchApi.deleteSession(createdSessionId).catch(() => undefined)
    notifyActionFailure('发送消息', '群聊', cause, '检查输入、附件与所 @ 的 Agent 后重试；已有讨论内容不会丢失。')
  }
}

// 实时更新：订阅空间会话活动流（与 A 的共享讨论同一条 SSE），任一讨论或执行变化时刷新最新一页，
// 并刷新对话列表的预览与未读（打开中的群组随即由对话页标记已读，S5e）。
// 只听本空间的标记（含重连 resync）：其他空间的事件不触发重取；切换群组由下面的监听整体重载。
let refreshTimer: ReturnType<typeof setTimeout> | undefined
watch(() => [props.workspaceId, taskStore.workspaceActivity[props.workspaceId]] as const, ([workspaceId, marker], [previousWorkspaceId]) => {
  if (!marker || workspaceId !== previousWorkspaceId) return
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    void followNewest()
    void conversations.refresh()
  }, 300)
})

/** 重取最新一页；停在底部时贴底，新的内容随即可见。取不到时等下一次变化。首次加载没成功的重新加载。 */
const followNewest = () => loadError.value ? load() : reloadNewest({ follow: true }).catch(() => undefined)

// 添加或移除成员与 Agent、转交创建人、归档与恢复由宿主通知。
watch(() => props.refreshRequest, () => void followNewest())

// 输入区在滚动区之外：归档与恢复、出现预选的 Agent 会改变它的高度。
// 原本停在底部的在更新后再贴底，刚出现的系统消息不被挤到可见区下方（与上面的重取谁先完成都一样）。
const dockLayout = computed(() => {
  if (props.canWrite) return singleAgent.value ? 'composer-preset' : 'composer'
  return props.archived ? 'archived' : 'none'
})
// 回调在更新 DOM 之前执行：按切换前的输入区判断是否停在底部。出现引用、附件与自动回复的提示时同样会变高。
watch([dockLayout, reply, () => replyFiles.value.length, () => Boolean(autoReplyPrompt.value)], () => {
  if (isNearBottom()) void scrollToBottom('auto')
})

watch(() => props.workspaceId, (workspaceId, previous) => {
  if (previous) taskStore.unsubscribeWorkspaceSessions(previous)
  taskStore.subscribeWorkspaceSessions(workspaceId, new Date().toISOString())
  cancelReply()
  pressMenu.value = undefined
  loadedPrompt.value = null
  void load()
}, { immediate: true })
watch(() => props.focusSessionId, (sessionId) => {
  if (sessionId && !loading.value) void focusSession(sessionId, generation)
})
watch(() => props.focusRunId, (runId) => {
  if (runId && !loading.value) void focusRun(runId, generation)
})
watch(() => props.focusMessageId, (messageId) => {
  if (messageId && !loading.value) void focusMessage(messageId, generation)
})
onBeforeUnmount(() => {
  if (refreshTimer) clearTimeout(refreshTimer)
  if (highlightTimer) clearTimeout(highlightTimer)
  taskStore.unsubscribeWorkspaceSessions(props.workspaceId)
})
</script>

<template>
  <section class="collab-group-timeline" aria-label="群聊">
    <div ref="scroller" class="collab-group-timeline__scroll" @scroll.passive="cancelPress">
      <div class="collab-group-timeline__thread">
        <el-skeleton v-if="loading" :rows="6" animated />
        <el-alert v-else-if="loadError" type="error" :closable="false" :title="loadError">
          <el-button size="small" @click="load">重试</el-button>
        </el-alert>
        <template v-else>
          <button
            v-if="nextCursor"
            type="button"
            class="thread-earlier"
            :disabled="loadingEarlier"
            @click="loadEarlier"
          >{{ loadingEarlier ? '正在加载…' : '加载更早的消息' }}</button>
          <p v-if="!items.length" class="thread-empty">还没有讨论。直接发送即发表全员可见的讨论消息；@ Agent 成员则发起一次执行。</p>

          <template v-for="item in displayItems" :key="item.id">
            <p
              v-if="item.divider"
              class="collab-group-timeline__divider"
              :data-session-id="item.kind === 'message' || item.kind === 'run' ? item.sessionId : undefined"
            >
              <span aria-hidden="true"></span>
              <span>{{ item.divider }}</span>
              <span aria-hidden="true"></span>
            </p>

            <div
              v-if="item.kind === 'message'"
              class="collab-group-timeline__message"
              :class="{ 'is-highlighted': highlightedId === item.id, 'is-pressable': canWrite && item.role === 'user' }"
              :data-entry-id="item.id"
              :data-session-id="item.segmentStart && !item.divider ? item.sessionId : undefined"
              @pointerdown="canWrite && item.role === 'user' && onPointerDown($event, item)"
              @pointermove="onPointerMove"
              @pointerup="cancelPress"
              @pointercancel="cancelPress"
              @contextmenu="onContextMenu"
            >
              <ConversationMessageItem :message="item" :own="isOwnMessage(item)" :tag="messageTag(item)" :show-requester="false">
                <template #identity-actions>
                  <button
                    v-if="canWrite && item.role === 'user'"
                    type="button"
                    class="collab-group-timeline__reply"
                    :aria-label="`回复 ${item.senderName ?? '成员'}`"
                    title="回复"
                    :disabled="sending"
                    @click="startReply(item)"
                  >
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 7 4 12l5 5" /><path d="M4 12h10a6 6 0 0 1 6 6v1" /></svg>
                  </button>
                </template>
                <template #quote>
                  <MessageQuote v-if="item.replyTo" :quote="item.replyTo" @jump="jumpToMessage(item.replyTo.messageId)" />
                  <MessageQuote v-else-if="item.showQuestion" :quote="questionQuote(item)" @jump="jumpToMessage(item.question!.messageId)" />
                </template>
                <GroupAutoReplyDetails
                  v-if="item.autoReply"
                  :reply="item.autoReply"
                  :can-ask="canWrite"
                  :sending="askingHelperIds.has(item.autoReply.id)"
                  @ask-helper="askHelper(item.autoReply!.id, item.autoReply!.helper!.name)"
                  @open-brief="emit('open-brief')"
                />
                <GroupQuestionCard
                  v-if="item.userQuestion"
                  :question="item.userQuestion"
                  :viewer-id="authStore.user.id"
                  :agent-name="item.agentName"
                  :can-answer="canAnswer(item)"
                  :sending="answeringQuestionIds.has(item.userQuestion.id)"
                  @answer="responses => answerQuestion(item.userQuestion!.id, responses)"
                />
                <GroupRecommendations
                  v-if="item.runId && item.recommendations?.length"
                  :recommendations="item.recommendations"
                  :can-hand-off="canWrite"
                  :sending="handingOffRunIds.has(item.runId)"
                  @handoff="recommendation => handOff(item.runId!, recommendation)"
                  @chat="recommendation => openAgentChat(recommendation.agentId, recommendation.suggestedPrompt)"
                />
                <div v-if="canWrite || item.runId" class="collab-group-timeline__links">
                  <button v-if="canWrite" type="button" class="collab-group-timeline__run-link" :disabled="sending" @click="startReply(item)">回复</button>
                  <button v-if="item.autoReply" type="button" class="collab-group-timeline__run-link" @click="copyMessage(item)">复制</button>
                  <button v-else-if="item.runId" type="button" class="collab-group-timeline__run-link" @click="openRun(item.runId)">查看执行详情</button>
                </div>
              </ConversationMessageItem>
            </div>

            <CollabGroupRunEntry
              v-else-if="item.kind === 'run'"
              :class="{ 'is-highlighted': highlightedId === item.id }"
              :data-entry-id="item.id"
              :status="item.status"
              :agent-name="item.agentName"
              :stopped-by-name="item.stoppedByName"
              :time="formatTime(item.at)"
              :task="taskStore.getTask(item.runId)"
              :can-stop="canWrite && !archived"
              :stopping="stoppingRunIds.has(item.runId)"
              @open="openRun(item.runId)"
              @stop="stopRun(item)"
            >
              <template v-if="item.showQuestion" #quote>
                <MessageQuote :quote="questionQuote(item)" @jump="jumpToMessage(item.question!.messageId)" />
              </template>
              <template v-if="item.userQuestion || item.recommendations?.length" #default>
                <GroupQuestionCard
                  v-if="item.userQuestion"
                  :question="item.userQuestion"
                  :viewer-id="authStore.user.id"
                  :agent-name="item.agentName"
                  :can-answer="canAnswer(item)"
                  :sending="answeringQuestionIds.has(item.userQuestion.id)"
                  @answer="responses => answerQuestion(item.userQuestion!.id, responses)"
                />
                <GroupRecommendations
                  v-if="item.recommendations?.length"
                  :recommendations="item.recommendations"
                  :can-hand-off="canWrite"
                  :sending="handingOffRunIds.has(item.runId)"
                  @handoff="recommendation => handOff(item.runId, recommendation)"
                  @chat="recommendation => openAgentChat(recommendation.agentId, recommendation.suggestedPrompt)"
                />
              </template>
            </CollabGroupRunEntry>

            <article
              v-else-if="item.kind === 'task-batch'"
              class="collab-task-card"
              data-testid="group-task-batch-card"
            >
              <header class="collab-task-card__head">
                <span class="collab-task-card__icon" aria-hidden="true"><el-icon><Document /></el-icon></span>
                <span class="collab-task-card__event">{{ item.actorName ?? '成员' }} 新建了 {{ item.tasks.length }} 个任务</span>
                <span v-if="item.viaAgentName" class="collab-task-card__via">经 {{ item.viaAgentName }}</span>
                <span class="collab-task-card__time">{{ formatTime(item.at) }}</span>
              </header>
              <ul class="collab-task-card__batch">
                <li v-for="entry in item.tasks" :key="entry.id">
                  <button type="button" class="collab-task-card__batch-row" :aria-label="`打开任务：${entry.task.title}`" @click="openTask(entry)">
                    <span class="collab-task-card__batch-title">{{ entry.task.title }}</span>
                    <span class="collab-task-card__batch-owner">{{ entry.task.assigneeName }}</span>
                    <el-tag size="small" effect="plain" :type="entry.task.status === 'done' ? 'success' : entry.task.status === 'in_progress' ? 'primary' : 'info'">
                      {{ entry.task.removed ? '已删除' : taskStatusLabels[entry.task.status] }}
                    </el-tag>
                  </button>
                </li>
              </ul>
            </article>

            <article
              v-else-if="item.kind === 'task'"
              class="collab-task-card"
              :class="{ 'collab-task-card--quiet': item.run?.quiet && !expandedQuiet.has(item.id) }"
              data-testid="group-task-card"
            >
              <template v-if="item.run?.quiet && !expandedQuiet.has(item.id)">
                <button type="button" class="collab-task-card__quiet" @click="toggleQuiet(item.id)">
                  {{ formatTime(item.at) }} · {{ item.task.title }} · 定时执行无变化（展开）
                </button>
              </template>
              <template v-else>
                <header class="collab-task-card__head">
                  <span class="collab-task-card__icon" aria-hidden="true"><el-icon><Document /></el-icon></span>
                  <span class="collab-task-card__event">{{ taskEventLabel(item) }}</span>
                  <span v-if="item.viaAgentName && !item.agentJudged" class="collab-task-card__via">经 {{ item.viaAgentName }}</span>
                  <span class="collab-task-card__time">{{ formatTime(item.at) }}</span>
                </header>
                <button type="button" class="collab-task-card__body" :aria-label="`打开任务：${item.task.title}`" @click="openTask(item)">
                  <strong>{{ item.task.title }}</strong>
                  <span class="collab-task-card__meta">
                    <el-tag size="small" effect="plain" :type="item.task.status === 'done' ? 'success' : item.task.status === 'in_progress' ? 'primary' : 'info'">
                      {{ item.task.removed ? '已删除' : taskStatusLabels[item.task.status] }}
                    </el-tag>
                    <span>负责人 · {{ item.task.assigneeName }}</span>
                    <span v-if="item.task.assigneeType === 'agent'">执行规则 · {{ scheduleLabel(item.task.schedule) }}</span>
                  </span>
                  <span v-if="item.run?.summary" class="collab-task-card__summary">{{ item.run.summary }}</span>
                  <span v-else-if="item.event === 'completed' && item.note" class="collab-task-card__summary">完成说明：{{ item.note }}</span>
                  <span v-else-if="taskChangeText(item)" class="collab-task-card__summary">{{ taskChangeText(item) }}</span>
                </button>
              </template>
            </article>

            <div v-else-if="item.kind === 'system-group'" class="collab-group-timeline__system" data-testid="group-system-record">
              <button
                v-if="item.entries.length > 1"
                type="button"
                class="collab-group-timeline__system-toggle"
                :aria-expanded="isSystemExpanded(item)"
                :aria-controls="`${item.id}-entries`"
                @click="toggleSystem(item)"
              >
                <span>{{ systemGroupSummary(item.entries) }} · {{ formatTime(item.at) }}</span>
                <el-icon class="collab-group-timeline__system-chevron" :class="{ 'is-open': isSystemExpanded(item) }"><ArrowDown /></el-icon>
              </button>
              <p v-else class="collab-group-timeline__system-text">{{ systemText(item.entries[0]!) }} · {{ formatTime(item.at) }}</p>
              <ul
                v-if="item.entries.length > 1 && isSystemExpanded(item)"
                :id="`${item.id}-entries`"
                class="collab-group-timeline__system-entries"
              >
                <li v-for="entry in item.entries" :key="entry.id">{{ formatClock(entry.at) }} {{ systemText(entry) }}</li>
              </ul>
            </div>
          </template>
        </template>
      </div>
    </div>

    <div class="collab-group-timeline__dock">
      <div class="collab-group-timeline__dock-inner">
        <template v-if="canWrite">
          <p v-if="autoReplyPrompt" class="collab-group-timeline__auto-reply" role="status" data-testid="group-auto-reply-prompt">
            <span v-if="autoReplyPrompt.searching" class="run-progress-step__spinner" aria-hidden="true"></span>{{ autoReplyPrompt.text }}
          </p>
          <div v-if="pendingFile" class="referenced-artifacts" data-testid="group-referenced-file">
            <span>引用文件</span>
            <el-tag closable effect="plain" @close="emit('clear-file')">{{ pendingFile.name }}</el-tag>
          </div>
          <p v-if="replyNotice" class="collab-group-timeline__reply-notice" role="status">{{ replyNotice }}</p>
          <p v-if="presetAgent && !composer?.tooManyAgents" class="collab-group-timeline__preset">
            <span v-if="preselect" class="collab-group-timeline__preset-chip is-on" data-testid="group-preset">
              @{{ presetAgent.name }}
              <button
                type="button"
                class="collab-group-timeline__preset-toggle"
                aria-label="改为讨论"
                title="改为讨论"
                @click="preselect = false"
              >
                <el-icon><Close /></el-icon>
              </button>
            </span>
            <button
              v-else
              type="button"
              class="collab-group-timeline__preset-chip collab-group-timeline__preset-toggle"
              :aria-label="`交给 @${presetAgent.name}`"
              :title="`交给 @${presetAgent.name}`"
              data-testid="group-preset"
              @click="preselect = true"
            >
              @{{ presetAgent.name }}
            </button>
          </p>
          <TaskComposer
            ref="composer"
            compact
            prompt-enhancement-enabled
            :mention-options="composerOptions"
            :prediction-scope="`${workspaceId}:${latestSessionId}:${focusSessionId}`"
            :prediction-messages="predictionMessages"
            :files-require-mention="!(preselect && presetAgent)"
            :pin-expanded="Boolean(reply)"
            :reserved-file-count="replyFiles.length + (pendingFile ? 1 : 0)"
            :placeholder="mentionOptions.length ? '发消息，@ Agent 让它执行，@ 同事提醒对方' : '发消息，@ 同事提醒对方'"
            :submitting="sending"
            :stoppable="Boolean(ownActiveRun)"
            :stopping="Boolean(ownActiveRun && stoppingRunIds.has(ownActiveRun.runId))"
            @stop="confirmStopOwnRun"
            @submit="payload => sendOnce(() => submit(payload))"
          >
            <template #attachments>
              <div v-if="reply" class="collab-group-timeline__context" data-testid="group-reply-context">
                <div class="collab-group-timeline__context-quote">
                  <MessageQuote plain :quote="reply.quote" />
                  <button type="button" aria-label="取消引用" title="取消引用" :disabled="sending" @click="cancelReply"><el-icon><Close /></el-icon></button>
                </div>
                <div v-if="replyFiles.length" class="collab-group-timeline__context-files" aria-label="引用的附件">
                  <span v-for="file in replyFiles" :key="file.id">
                    <el-icon><Paperclip /></el-icon>
                    <span :title="file.name">{{ file.name }}</span>
                    <button type="button" :aria-label="`移除 ${file.name}`" :disabled="sending" @click="removeReplyFile(file.id)"><el-icon><Close /></el-icon></button>
                  </span>
                </div>
              </div>
            </template>
          </TaskComposer>
        </template>
        <p v-else-if="archived" class="collab-group-timeline__notice" data-testid="group-archived-notice">
          该群组已归档，仅保留有权限的只读查看与下载；无法发言或发起执行。
        </p>
        <p class="collab-group-timeline__disclaimer"><span class="collab-group-timeline__disclaimer-full">AI 生成内容可能存在误差，重要业务结论请结合来源与企业制度确认。</span><span class="collab-group-timeline__disclaimer-short">AI 内容可能有误，重要结论请核实来源与制度。</span></p>
      </div>
    </div>

    <Teleport v-if="pressMenu" to="body">
      <div class="collab-group-timeline__press-scrim" @pointerdown="pressMenu = undefined"></div>
      <div class="collab-group-timeline__press-menu" role="menu" :style="pressMenuStyle" data-testid="group-press-menu">
        <button type="button" role="menuitem" :disabled="sending" @click="startReply(pressMenu.target)">回复</button>
        <button type="button" role="menuitem" @click="copyMessage(pressMenu.target)">复制</button>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.collab-group-timeline {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
}

.collab-group-timeline__scroll {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 16px 40px 24px;
  container-type: inline-size;
}

.collab-group-timeline__thread {
  display: flex;
  width: min(100%, 1040px);
  flex-direction: column;
  gap: 14px;
  margin: 0 auto;
}

.collab-group-timeline__divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 6px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.collab-group-timeline__divider span[aria-hidden] {
  height: 1px;
  flex: 1;
  background: var(--dsh-color-border);
}

/* 系统消息（SM4）：居中的次要色小字，不画通栏线；合并行可点开看逐条。 */
.collab-group-timeline__system {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  margin: 6px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
  line-height: 1.6;
  text-align: center;
}

.collab-group-timeline__system-text { margin: 0; }

.collab-group-timeline__system-toggle {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 0;
  border-radius: var(--dsh-radius-sm);
  color: inherit;
  background: transparent;
  cursor: pointer;
  font: inherit;
  text-align: center;
}

.collab-group-timeline__system-toggle:hover { color: var(--dsh-color-text); }
.collab-group-timeline__system-chevron { flex: 0 0 auto; transition: transform 0.15s ease; }
.collab-group-timeline__system-chevron.is-open { transform: rotate(180deg); }

.collab-group-timeline__system-entries {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.collab-group-timeline__links {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 8px;
}

.collab-group-timeline__run-link {
  padding: 0;
  border: 0;
  color: var(--el-color-primary);
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
}

.collab-task-card {
  align-self: stretch;
  max-width: 640px;
  border: 1px solid var(--dsh-color-border);
  border-radius: var(--dsh-radius-lg);
  background: #fff;
}

.collab-task-card--quiet { border-style: dashed; }

.collab-task-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-task-card__icon { display: inline-flex; color: var(--el-color-primary); }
.collab-task-card__via {
  padding: 1px 6px; border-radius: 4px; color: var(--collab-nav-text, var(--dsh-color-text));
  background: var(--collab-row-hover, var(--dsh-color-canvas)); font-size: var(--dsh-font-size-micro);
}
.collab-task-card__event { flex: 1; }

.collab-task-card__body {
  display: flex;
  width: 100%;
  flex-direction: column;
  gap: 6px;
  padding: 8px 14px 12px;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
}

.collab-task-card__body strong { color: var(--dsh-color-ink); }

.collab-task-card__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-task-card__summary {
  display: -webkit-box;
  overflow: hidden;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.collab-task-card__batch {
  margin: 8px 0 0;
  padding: 0;
  border-top: 1px solid var(--dsh-color-border);
  list-style: none;
}

.collab-task-card__batch-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border: 0;
  border-bottom: 1px solid var(--dsh-color-border);
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
  text-align: left;
}

.collab-task-card__batch li:last-child .collab-task-card__batch-row { border-bottom: 0; }
.collab-task-card__batch-row:hover { background: var(--collab-row-hover, var(--dsh-color-canvas)); }
.collab-task-card__batch-title { min-width: 0; flex: 1; overflow: hidden; color: var(--dsh-color-ink); text-overflow: ellipsis; white-space: nowrap; }
.collab-task-card__batch-owner { flex: 0 0 auto; color: var(--dsh-color-muted); }

.collab-task-card__quiet {
  width: 100%;
  padding: 8px 14px;
  border: 0;
  color: var(--dsh-color-muted);
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
  text-align: left;
}

.collab-group-timeline__dock {
  padding: 8px 40px 12px;
  border-top: 1px solid var(--dsh-color-border);
  background: #fff;
}

.collab-group-timeline__dock-inner {
  display: flex;
  width: min(100%, 1040px);
  flex-direction: column;
  gap: 8px;
  margin: 0 auto;
}

.collab-group-timeline__preset,
.collab-group-timeline__notice {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-group-timeline__notice {
  padding: 12px 14px;
  border-radius: var(--dsh-radius-md);
  color: var(--dsh-color-text);
  background: var(--collab-canvas, var(--dsh-color-canvas));
}

/* 唯一工作 Agent 预选：实心胶囊表示发送即交给它执行，点 × 改为讨论；虚线胶囊表示讨论，点它再交给 Agent。 */
.collab-group-timeline__preset-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 10px;
  border: 1px dashed var(--dsh-color-border-strong);
  border-radius: 12px;
  color: var(--dsh-color-muted);
  background: transparent;
  font: inherit;
  cursor: pointer;
}

.collab-group-timeline__preset-chip.is-on {
  padding-right: 4px;
  border: 1px solid transparent;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  cursor: default;
}

.collab-group-timeline__preset-chip.is-on .collab-group-timeline__preset-toggle {
  display: grid;
  width: 18px;
  height: 18px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.collab-group-timeline__disclaimer-short { display: none; }

.collab-group-timeline__disclaimer {
  margin: 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-micro);
  text-align: center;
}

.collab-group-timeline button:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

@media (max-width: 820px) {
  .collab-group-timeline__scroll { padding: 12px; }
  /* 手机窄屏：输入框是浮起的胶囊，底部区域不再画分隔线。 */
  .collab-group-timeline__dock { padding: 6px 12px 6px; border-top: 0; }
  .collab-group-timeline__dock-inner { gap: 4px; }
  /* 手机窄屏：免责提示改为一行短句（完整说明保留在宽屏）。 */
  .collab-group-timeline__disclaimer-full { display: none; }
  .collab-group-timeline__disclaimer-short { display: inline; }
}

/* 回复（GC-S2）：同事的消息悬停或聚焦时在身份行出现。 */
.collab-group-timeline__reply {
  display: inline-grid;
  width: 28px;
  height: 28px;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 7px;
  color: #7e837e;
  background: transparent;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s;
}

.collab-group-timeline__message:hover .collab-group-timeline__reply,
.collab-group-timeline__reply:focus-visible { opacity: 1; }

.collab-group-timeline__reply:hover {
  color: #175e4d;
  background: #eff6f3;
}

/* 触屏没有悬停：宽屏一直显示；手机上长按消息出现“回复”，按钮只留给读屏。 */
@media (hover: none) {
  .collab-group-timeline__reply { opacity: 1; }
}

@media (hover: none) and (max-width: 820px) {
  .collab-group-timeline__reply {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .is-pressable :deep(.message-bubble) {
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
}

.collab-group-timeline__press-scrim {
  position: fixed;
  z-index: 40;
  inset: 0;
}

.collab-group-timeline__press-menu {
  position: fixed;
  z-index: 41;
  display: flex;
  padding: 4px;
  border: 1px solid var(--dsh-color-border);
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 8px 24px rgb(16 24 40 / 16%);
}

.collab-group-timeline__press-menu button {
  min-width: 72px;
  min-height: 40px;
  padding: 0 16px;
  border: 0;
  border-radius: 7px;
  color: var(--dsh-color-ink);
  background: transparent;
  font: inherit;
  cursor: pointer;
}

.collab-group-timeline__press-menu button:disabled { opacity: .45; }

/* 跳转到的消息或执行短暂高亮。 */
.collab-group-timeline__message { position: relative; border-radius: 12px; }

.is-highlighted {
  border-radius: 12px;
  animation: collab-group-highlight 1.8s ease;
}

@keyframes collab-group-highlight {
  0%, 55% { background: #fff6d8; box-shadow: 0 0 0 8px #fff6d8; }
}

.collab-group-timeline__auto-reply {
  display: flex; align-items: center; gap: 8px; margin: 0 0 8px;
  color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption);
}
.collab-group-timeline__auto-reply .run-progress-step__spinner { flex: none; }

.collab-group-timeline__reply-notice {
  margin: 0;
  color: var(--dsh-color-warning, #b54708);
  font-size: var(--dsh-font-size-caption);
}

/* 输入框里的引用与随它带上的附件。 */
.collab-group-timeline__context { padding: 10px 11px 0; }

.collab-group-timeline__context-quote {
  display: flex;
  align-items: center;
  gap: 6px;
}

.collab-group-timeline__context-quote .message-quote { margin: 0; }

.collab-group-timeline__context button {
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 5px;
  color: #818681;
  background: transparent;
  cursor: pointer;
}

.collab-group-timeline__context-files {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 8px;
}

.collab-group-timeline__context-files > span {
  display: inline-flex;
  max-width: 280px;
  min-height: 29px;
  align-items: center;
  gap: 6px;
  padding: 3px 5px 3px 8px;
  border: 1px solid #dedfdd;
  border-radius: 7px;
  color: #4e554f;
  background: #f7f8f6;
  font-size: var(--dsh-font-size-caption);
}

.collab-group-timeline__context-files > span > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
