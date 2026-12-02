<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Close, Document } from '@element-plus/icons-vue'
import TaskComposer from '@/components/TaskComposer.vue'
import { describeWorkspaceActivity } from '@/utils/workspace-activity-copy'

import ConversationMessageItem from '@/components/conversation/ConversationMessageItem.vue'
import CollabGroupRunEntry from './CollabGroupRunEntry.vue'
import { workbenchApi } from '@/api/client'
import { collabSpaceRoutes } from '@/composables/space-routes'
import { useAuthStore } from '@/stores/auth'
import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useTaskStore } from '@/stores/tasks'
import type { WorkspaceFile, WorkspaceTimelineItem } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { mentionsUser, splitMentions, type MentionOption } from '@/utils/mentions'
import { scheduleLabel } from '@/utils/project-task-schedule'
import '@/styles/conversation-thread.css'

/**
 * 群聊（S5d，D26～D28）：一个群组的讨论话题连续显示（段首“话题 · 时间”），任务以卡片出现，
 * 夹有系统记录。执行记录并入 Agent 回复：已有回复的执行只由回复（“由某人发起”“查看执行详情”）
 * 表示，还没有回复的执行以 Agent 条目显示进度或结果。发言规则与 A 的共享讨论一致（3.4）：不 @ 是讨论，@ Agent 才执行，
 * 只有一个可发起的 Agent 时预选它且可取消；发送续写最近一段讨论，没有讨论时开启第一段。
 * @ 同事只登记站内提醒、不执行（D38），可与 @Agent 同时出现；只 @ 同事时不交给预选的 Agent；
 * @ 本人的发言标注“@了你”。
 * 任务卡片进入群组的任务详情，执行记录进入群组内的执行详情（与 A 同一页面）。
 */
const props = defineProps<{
  workspaceId: string
  canWrite: boolean
  archived: boolean
  /** 服务端角色已确定（名册加载完成）；之前不提示“没有 Agent”。 */
  roleKnown: boolean
  mentionOptions: Array<{ id: string; name: string }>
  /** D38：可 @ 的群内同事（不含本人），@ 只提醒。 */
  colleagueOptions?: MentionOption[]
  hasAgentMembers: boolean
  focusSessionId?: string
  /** 文件页签“引用到对话”带来的空间文件。 */
  pendingFile: WorkspaceFile | null
}>()
const emit = defineEmits<{ 'clear-file': []; 'open-info': [] }>()

const router = useRouter()
const authStore = useAuthStore()
const taskStore = useTaskStore()
const conversations = useCollabConversationStore()

/** 已加载的时间线，新到旧（与接口一致）。 */
const items = ref<WorkspaceTimelineItem[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadError = ref('')
const loadingEarlier = ref(false)
const scroller = ref<HTMLElement>()
const expandedQuiet = ref<Set<string>>(new Set())
let generation = 0

/** 只有一个可发起的 Agent 成员时预选它（3.4）；用户可取消改为纯讨论。 */
const singleAgent = computed(() => props.mentionOptions.length === 1 ? props.mentionOptions[0] : undefined)
const composerOptions = computed<MentionOption[]>(() => [
  ...props.mentionOptions.map(option => ({ ...option, kind: 'agent' as const })),
  ...(props.colleagueOptions ?? []),
])
const preselect = ref(true)
watch(singleAgent, () => { preselect.value = true })

type MessageItem = Extract<WorkspaceTimelineItem, { kind: 'message' }>
/** 显示条目：消息带格式化好的时间，可直接作为消息组件的 props。 */
type DisplayItem = (Exclude<WorkspaceTimelineItem, { kind: 'message' }> | (MessageItem & { createdAt: string })) & { divider?: string }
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
function displayItem(item: WorkspaceTimelineItem, divider: string | undefined): DisplayItem {
  const cached = displayCache.get(item)
  if (cached && cached.divider === divider) return cached
  const next: DisplayItem = item.kind === 'message'
    ? { ...item, divider, createdAt: formatTime(item.at) }
    : divider ? { ...item, divider } : item
  displayCache.set(item, next)
  return next
}

/** 旧到新显示；讨论消息与执行换到另一段会话时插入“话题 · 时间”分隔。 */
const displayItems = computed<DisplayItem[]>(() => {
  let session: string | undefined
  return [...items.value].reverse().filter(item => item.kind !== 'run' || !repliedRunIds.value.has(item.runId)).map(item => {
    if (item.kind !== 'message' && item.kind !== 'run') return displayItem(item, undefined)
    if (item.sessionId === session) return displayItem(item, undefined)
    session = item.sessionId
    return displayItem(item, `${item.sessionTitle} · ${formatTime(item.at)}`)
  })
})

/** 发送续写的讨论：最近一条讨论消息或执行记录所在的会话。 */
const latestSessionId = computed(() =>
  items.value.find(item => item.kind === 'message' || item.kind === 'run')?.sessionId as string | undefined)

function formatTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function systemText(item: Extract<WorkspaceTimelineItem, { kind: 'system' }>) {
  if (item.activityKind === 'workspace_created') return `${item.actorName} 创建了群组`
  return describeWorkspaceActivity({
    kind: item.activityKind as Parameters<typeof describeWorkspaceActivity>[0]['kind'],
    actorDisplayName: item.actorName,
    safeMetadata: item.safeMetadata as Parameters<typeof describeWorkspaceActivity>[0]['safeMetadata'],
  })
}

const taskStatusLabels: Record<string, string> = { todo: '待办', in_progress: '进行中', done: '已完成' }

/**
 * 任务卡片的标题行（与原型一致）：动作人是发起成员，“经 某 Agent”另以标签显示（S6）。
 */
function taskEventLabel(item: Extract<WorkspaceTimelineItem, { kind: 'task' }>) {
  const actor = item.actorName ?? '成员'
  if (item.event === 'created') return `${actor} 创建了任务`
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
  void router.push(collabSpaceRoutes.conversation(props.workspaceId, runId))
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
 */
watch(
  () => items.value.flatMap(item => item.kind === 'run' && activeRunStatuses.includes(item.status) ? [item.runId] : []),
  (runIds) => {
    for (const runId of runIds) {
      if (!taskStore.getTask(runId)) void taskStore.loadTask(runId).catch(() => undefined)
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

function openTask(item: Extract<WorkspaceTimelineItem, { kind: 'task' }>) {
  if (item.task.removed) {
    ElMessage.info('该任务已删除')
    return
  }
  void router.push(collabSpaceRoutes.task(props.workspaceId, item.task.id))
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
    loading.value = false
    if (props.focusSessionId) await focusSession(props.focusSessionId, current)
    else await scrollToBottom('auto')
  } catch (cause) {
    if (current === generation) loadError.value = cause instanceof Error ? cause.message : '群聊加载失败'
  } finally {
    if (current === generation) loading.value = false
  }
}

/** 重取最新一页并与已展开的更早内容合并。 */
async function reloadNewest() {
  const current = generation
  const page = await workbenchApi.getWorkspaceTimeline(props.workspaceId)
  if (current !== generation) return
  const fresh = new Set(page.items.map(item => item.id))
  const oldestFresh = page.items.at(-1)
  const older = oldestFresh ? items.value.filter(item => !fresh.has(item.id) && item.at < oldestFresh.at) : []
  items.value = [...reuseUnchanged(page.items), ...older]
  if (!older.length) nextCursor.value = page.nextCursor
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

async function focusSession(sessionId: string, current: number) {
  const present = () => items.value.some(item => (item.kind === 'message' || item.kind === 'run') && item.sessionId === sessionId)
  for (let page = 0; page < 10 && !present() && nextCursor.value; page++) {
    await loadEarlier()
    if (current !== generation) return
  }
  await nextTick()
  const element = scroller.value?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(sessionId)}"]`)
  if (element) element.scrollIntoView({ block: 'start' })
  else await scrollToBottom('auto')
}

async function scrollToBottom(behavior: 'auto' | 'smooth' = 'smooth') {
  await nextTick()
  const target = scroller.value
  if (target) target.scrollTo({ top: target.scrollHeight, behavior })
}

async function submit(payload: { prompt: string; files: File[]; workspaceId: string; mentions: string[]; confirm: () => void }) {
  if (!props.canWrite || !props.hasAgentMembers) return
  const allowed = new Set(props.mentionOptions.map(option => option.id))
  const { agentMemberIds, userIds } = splitMentions(payload.mentions)
  const mentioned = agentMemberIds.find(id => allowed.has(id))
  // 只 @ 同事的消息是对同事说的：不交给预选的 Agent，作为讨论发送并提醒同事（D38）。
  const memberId = mentioned ?? (preselect.value && !userIds.length ? singleAgent.value?.id : undefined)
  const references = props.pendingFile ? [props.pendingFile.id] : []
  if (!memberId && (payload.files.length || references.length)) {
    ElMessage.warning('带附件或引用文件的消息需要 @Agent 发起执行；纯讨论消息不支持附件。')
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
      })
      taskStore.subscribe(run.id)
    } else {
      await taskStore.postSessionMessage(sessionId, payload.prompt, userIds)
    }
    payload.confirm()
    if (references.length) emit('clear-file')
    await reloadNewest()
    await scrollToBottom()
    void conversations.refresh()
  } catch (cause) {
    // 第一段讨论的首条消息被拦截：不留下没有内容的空讨论。
    if (createdSessionId && (cause as { code?: string }).code === 'DATA_POLICY_BLOCKED') await workbenchApi.deleteSession(createdSessionId).catch(() => undefined)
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
    void reloadNewest().catch(() => undefined)
    void conversations.refresh()
  }, 300)
})

watch(() => props.workspaceId, (workspaceId, previous) => {
  if (previous) taskStore.unsubscribeWorkspaceSessions(previous)
  taskStore.subscribeWorkspaceSessions(workspaceId, new Date().toISOString())
  void load()
}, { immediate: true })
watch(() => props.focusSessionId, (sessionId) => {
  if (sessionId && !loading.value) void focusSession(sessionId, generation)
})
onBeforeUnmount(() => {
  if (refreshTimer) clearTimeout(refreshTimer)
  taskStore.unsubscribeWorkspaceSessions(props.workspaceId)
})
</script>

<template>
  <section class="collab-group-timeline" aria-label="群聊">
    <div ref="scroller" class="collab-group-timeline__scroll">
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

            <div v-if="item.kind === 'message'" class="collab-group-timeline__message">
              <ConversationMessageItem :message="item" :own="isOwnMessage(item)" :tag="messageTag(item)">
                <button
                  v-if="item.runId"
                  type="button"
                  class="collab-group-timeline__run-link"
                  @click="openRun(item.runId)"
                >查看执行详情</button>
              </ConversationMessageItem>
            </div>

            <CollabGroupRunEntry
              v-else-if="item.kind === 'run'"
              :status="item.status"
              :agent-name="item.agentName"
              :requester-name="item.requesterName"
              :stopped-by-name="item.stoppedByName"
              :time="formatTime(item.at)"
              :task="taskStore.getTask(item.runId)"
              :can-stop="canWrite && !archived"
              :stopping="stoppingRunIds.has(item.runId)"
              @open="openRun(item.runId)"
              @stop="stopRun(item)"
            />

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
                  <span v-if="item.viaAgentName" class="collab-task-card__via">经 {{ item.viaAgentName }}</span>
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

            <p v-else class="collab-group-timeline__record collab-group-timeline__record--system" data-testid="group-system-record">
              <span aria-hidden="true"></span>
              <span>{{ formatTime(item.at) }} · {{ systemText(item) }}</span>
              <span aria-hidden="true"></span>
            </p>
          </template>
        </template>
      </div>
    </div>

    <div class="collab-group-timeline__dock">
      <div class="collab-group-timeline__dock-inner">
        <template v-if="canWrite && hasAgentMembers">
          <div v-if="pendingFile" class="referenced-artifacts" data-testid="group-referenced-file">
            <span>引用文件</span>
            <el-tag closable effect="plain" @close="emit('clear-file')">{{ pendingFile.name }}</el-tag>
          </div>
          <p v-if="singleAgent" class="collab-group-timeline__preset">
            <template v-if="preselect">
              发送后交给 @{{ singleAgent.name }} 执行（只 @ 同事时作为讨论发送）
              <button type="button" class="collab-group-timeline__preset-toggle" @click="preselect = false">
                <el-icon><Close /></el-icon>改为讨论
              </button>
            </template>
            <template v-else>
              不 @ Agent 的消息只是讨论，不会触发执行
              <button type="button" class="collab-group-timeline__preset-toggle" @click="preselect = true">交给 @{{ singleAgent.name }}</button>
            </template>
          </p>
          <p v-else class="collab-group-timeline__preset">群聊中 @ Agent 才会执行，@ 同事只提醒对方，其他消息只是成员间讨论。</p>
          <TaskComposer
            compact
            :mention-options="composerOptions"
            :files-require-mention="!(preselect && singleAgent)"
            placeholder="发消息，@ Agent 让它执行，@ 同事提醒对方"
            @submit="submit"
          />
        </template>
        <p v-else-if="archived" class="collab-group-timeline__notice" data-testid="group-archived-notice">
          该群组已归档，仅保留有权限的只读查看与下载；无法发言或发起执行。
        </p>
        <p v-else-if="roleKnown && !canWrite" class="collab-group-timeline__notice" data-testid="group-readonly-notice">
          当前角色为只读成员，仅可查看讨论内容。
        </p>
        <p v-else-if="roleKnown && !hasAgentMembers" class="collab-group-timeline__notice" data-testid="group-no-agent-notice">
          该群组还没有 Agent 成员，请先添加 Agent 再发消息。
          <el-button link type="primary" @click="emit('open-info')">打开群信息</el-button>
        </p>
        <p class="collab-group-timeline__disclaimer"><span class="collab-group-timeline__disclaimer-full">AI 生成内容可能存在误差，重要业务结论请结合来源与企业制度确认。</span><span class="collab-group-timeline__disclaimer-short">AI 内容可能有误，重要结论请核实来源与制度。</span></p>
      </div>
    </div>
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

.collab-group-timeline__divider,
.collab-group-timeline__record--system {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 6px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.collab-group-timeline__divider span[aria-hidden],
.collab-group-timeline__record--system span[aria-hidden] {
  height: 1px;
  flex: 1;
  background: var(--dsh-color-border);
}

.collab-group-timeline__run-link {
  margin-top: 8px;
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

.collab-group-timeline__preset-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  color: var(--el-color-primary);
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
</style>
