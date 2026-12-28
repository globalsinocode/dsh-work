<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ArrowLeft } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import ArtifactPreviewPanel from '@/components/conversation/ArtifactPreviewPanel.vue'
import RunComposer from '@/components/conversation/RunComposer.vue'
import RunMessageList from '@/components/conversation/RunMessageList.vue'
import { useContainerPageTitle } from '@/composables/useContainerPageTitle'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { useRunActions } from '@/composables/useRunActions'
import { useSendLock } from '@/composables/useSendLock'
import { useOpenRecommendedAgent } from '@/composables/useOpenRecommendedAgent'
import { takeRecommendationPrefill } from '@/utils/recommendation-prefill'
import { workbenchApi } from '@/api/client'
import { APP_DEVELOPER_AGENT_ID, useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useAuthStore } from '@/stores/auth'
import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useContentStore } from '@/stores/content'
import { useTaskStore } from '@/stores/tasks'
import type { Artifact, AgentConversation, AgentConversationSegment, ChatMessage, TaskRun } from '@/types/domain'
import { roundDeletionNotice } from '@/utils/content-lifecycle'
import { notifyActionFailure } from '@/utils/feedback'
import '@/styles/conversation-thread.css'
import KnowledgeBaseChips from '@/components/knowledge/KnowledgeBaseChips.vue'
import KnowledgeBasePicker from '@/components/knowledge/KnowledgeBasePicker.vue'
import MyFilesPicker from '@/components/MyFilesPicker.vue'
import { useKnowledgeStore } from '@/stores/knowledge'
import type { SessionKnowledgeBase } from '@/types/knowledge'

/**
 * 协作模式单聊（S5c，D26）：与一个 AI 同事的多段会话按时间连续显示，段首“话题 · 时间”。
 * 每段内容读取该段最近一次执行（个人 Run 详情含整段会话的消息），渲染复用 A 的
 * RunMessageList；发送时续写服务端给出的最近一段会话，没有可续写的会话时开启新会话——
 * 都经既有 startRun / createSession，不新增执行入口。
 */
const props = defineProps<{
  agentId: string
  /** 链接定位的会话：加载到该段并滚动到段首。 */
  focusSessionId?: string
  /** 从 Skill 广场“去对话”带来的 Skill（MODE-E2E-18）：发送时随新会话一起选用。 */
  skillId?: string
}>()
const emit = defineEmits<{ back: []; 'skill-cleared': []; 'open-agent': [agentId: string, sessionId: string]; 'session-removed': [sessionId: string] }>()

const taskStore = useTaskStore()
const authStore = useAuthStore()
const contentStore = useContentStore()
const conversations = useCollabConversationStore()
const appShortcuts = useAppShortcutsStore()
const openRecommendedAgent = useOpenRecommendedAgent()
/** 推荐卡片跳转带来的问题：预填进输入框，不自动发送；发送后提示消失。 */
const recommendationPrefill = ref('')
/** 选用 Skill 的推荐提问（没有推荐提问的 Skill 不预填，见功能规则第 5 节“推荐提问”）。 */
const skillPrefill = ref('')
/** 输入框只在挂载时读取初始内容：带入预填时换 key 重新挂载，发送时不重挂以免打断提交。 */
const composerKey = ref(0)

const conversation = ref<AgentConversation | null>(null)
/** 已加载的会话分段，新到旧（与接口一致）；显示时反转为旧到新。 */
const segments = ref<AgentConversationSegment[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadError = ref('')
const loadingEarlier = ref(false)
const segmentErrors = ref<Record<string, string>>({})
const scroller = ref<HTMLElement>()
let generation = 0

const agent = computed(() => conversation.value?.agent)
const agentProfile = computed(() => contentStore.agents.find(item => item.id === props.agentId))
// 钉钉内导航栏显示 AI 同事名称（页内对话头在钉钉窄屏隐藏）。
useContainerPageTitle(() => agent.value?.name ?? agentProfile.value?.name)
const displaySegments = computed(() => [...segments.value].reverse())
const newestSegment = computed(() => segments.value[0])
/** 本页删光了轮次的会话：先于服务端刷新生效，较早发出的刷新晚到时也不会把它们带回来或当作续写目标。 */
const removedSessionIds = ref(new Set<string>())
const continueSessionId = computed(() => {
  const sessionId = conversation.value?.continueSessionId ?? null
  return sessionId && !removedSessionIds.value.has(sessionId) ? sessionId : null
})
/**
 * 选用的 Skill 只在新会话创建时固定（与工作模式“新对话”同一入口），所以选用后发送总是开始新会话；
 * 员工可见的 Skill 中找不到时视为未选用。
 */
const selectedSkill = computed(() => props.skillId ? contentStore.skills.find(item => `${item.id}@${item.version}` === props.skillId) : undefined)
/** 知识库选择所属的会话：选用 Skill 时发送会开启新会话，选择只用于新会话，不读写最近一段会话。 */
const knowledgeSessionId = computed(() => selectedSkill.value ? null : continueSessionId.value)
const canSend = computed(() => agent.value?.available === true)

/**
 * 企业知识库（功能规则第 11 节）：单聊是个人空间的对话。续写最近一段会话时，添加、移除直接
 * 保存到该会话；开启新会话时先在本地记下，随首条提问写入会话。
 */
const knowledge = useKnowledgeStore()
void knowledge.ensureLoaded()
const showKnowledge = computed(() => knowledge.enabled)
const selectedKnowledge = ref<SessionKnowledgeBase[]>([])
let knowledgeToken = 0
// 同时监听启用状态：刷新页面时状态可能晚于会话加载，否则会漏读已选知识库，之后保存时把它们覆盖掉。
watch([knowledgeSessionId, () => knowledge.enabled], async ([sessionId, enabled]) => {
  const token = ++knowledgeToken
  selectedKnowledge.value = []
  if (!sessionId || !enabled) return
  try {
    const items = await workbenchApi.getSessionKnowledgeBases(sessionId)
    if (token === knowledgeToken) selectedKnowledge.value = items
  } catch {
    // 读取失败时不显示标签；执行时仍按服务端保存的选择检索。
  }
}, { immediate: true })
async function changeKnowledge(items: SessionKnowledgeBase[]) {
  const sessionId = knowledgeSessionId.value
  if (!sessionId) {
    selectedKnowledge.value = items
    return
  }
  try {
    selectedKnowledge.value = await workbenchApi.setSessionKnowledgeBases(sessionId, items.map(item => item.id))
  } catch (cause) {
    notifyActionFailure('更新知识库', '当前对话', cause, '请稍后重试。')
  }
}

function segmentTask(segment: AgentConversationSegment): TaskRun | undefined {
  return segment.latestRun ? taskStore.getTask(segment.latestRun.id) : undefined
}

const latestTask = computed(() => newestSegment.value ? segmentTask(newestSegment.value) : undefined)
// 只引用实际续写目标。选用 Skill、版本变化或查看较早分段时不借用其他会话的回复。
const predictionMessages = computed(() => {
  const target = continueSessionId.value
  if (!target || loading.value || props.skillId || (props.focusSessionId && props.focusSessionId !== target)) return undefined
  const task = latestTask.value
  return task?.sessionId === target && task.status === 'succeeded' ? task.messages : undefined
})
/** 单聊都是本人的个人会话：停止与重试与 A 的个人对话同一口径（仅发起人）。 */
const canOperate = computed(() => Boolean(latestTask.value && latestTask.value.requestedBy === authStore.user.id))
const running = computed(() => ['queued', 'running', 'awaiting_approval'].includes(latestTask.value?.status ?? ''))

const {
  stopping,
  stopRun,
  retryRun,
  retryKnowledge,
  retryingKnowledge,
  copyAnswer,
  copyConversationLink,
  download,
  referencedArtifacts,
  continueEditing,
  addReferences,
  removeReferencedArtifact,
} = useRunActions(latestTask, {
  canOperate,
  onRetried: () => reloadNewest(),
})
// 模板里内联 .map 每次渲染都会给成果卡片一个新数组；缓存成 computed。
const referencedArtifactFileIds = computed(() => referencedArtifacts.value.map(item => item.fileId))

/** “从我的文件选择”：每轮上传与引用合计最多 5 个文件（服务端按合计校验）。 */
const maxFilesPerRound = 5
const myFilesOpen = ref(false)
const myFilesRemaining = ref(0)
function openMyFiles(localFileCount: number) {
  const remaining = maxFilesPerRound - localFileCount - referencedArtifacts.value.length
  if (remaining <= 0) {
    ElMessage.warning(`每次对话最多添加 ${maxFilesPerRound} 个文件`)
    return
  }
  myFilesRemaining.value = remaining
  myFilesOpen.value = true
}

/** EX-ARTIFACT-08：点击成果在右栏预览；宽屏（≥1280px）作为第三栏，否则为抽屉。换 AI 同事时关闭。 */
const previewArtifact = ref<Artifact | null>(null)
const previewDocked = useMediaQuery('(min-width: 1280px)', true)
const previewKey = computed(() => previewArtifact.value ? `${previewArtifact.value.id}@${previewArtifact.value.version}` : null)
/** 功能规则 2.5：提问卡片的回答作为最近一段会话的下一条消息，走与输入框相同的发送入口。 */
function answerQuestions(prompt: string) {
  return sendOnce(() => submit({ prompt, files: [], workspaceId: '', mentions: [], confirm: () => undefined }))
}

/** 预览中成果所在的会话：移除那段对话时一并关闭预览。 */
const previewSessionId = ref<string | null>(null)
watch(() => props.agentId, () => { previewArtifact.value = null })

/** 只有续写目标那一段可以“继续修改”：引用只在同一会话内有效。 */
function canFollowUp(segment: AgentConversationSegment) {
  return canSend.value && segment.sessionId === continueSessionId.value
}

function canRetry(segment: AgentConversationSegment) {
  const task = segmentTask(segment)
  return Boolean(task && segment === newestSegment.value && canSend.value && canOperate.value
    && ['failed', 'cancelled'].includes(task.status)
    && !task.result.pendingItems.some(item => item.kind === 'external_effect_unknown' || item.kind === 'external_effect_applied')
    && (task.result.error?.retryable ?? true))
}

/** 复制的链接沿用 A 的对话地址（与模式无关，12.5），协作模式打开时再映射回单聊。 */
function segmentLink(segment: AgentConversationSegment) {
  return new URL(`/conversations/${segment.latestRun?.id ?? segment.sessionId}`, window.location.origin).toString()
}

/** 删除在途：一次只删一轮，期间“删除”置灰。 */
const removing = ref(false)
/** 发送请求在途：新一轮尚未进入列表，这时不允许删除（否则可能删光正在续写的会话）。 */
const { sending, sendOnce } = useSendLock(() => `agent:${props.agentId}`)

/**
 * 删除一轮（对话删除方案 4.1）：这条消息所在的提问与回答一起删除。删的是这一段最近一轮时，这一段改为显示
 * 剩下的最近一轮；一轮不剩时这一段随之移除，删光全部对话时停留在欢迎页。
 */
async function removeRound(segment: AgentConversationSegment, message: ChatMessage) {
  try {
    await ElMessageBox.confirm(roundDeletionNotice, '删除这轮对话？', {
      confirmButtonText: '删除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger',
    })
  } catch {
    return
  }
  const current = generation
  const task = segmentTask(segment)
  removing.value = true
  let result: Awaited<ReturnType<typeof taskStore.removeRound>>
  try {
    result = await taskStore.removeRound(segment.sessionId, message.id)
  } catch (cause) {
    notifyActionFailure('删除', '这轮对话', cause)
    return
  } finally {
    removing.value = false
  }
  if (current !== generation) return
  ElMessage.success('已删除')
  void conversations.refresh()
  if (result.sessionArchived) {
    removedSessionIds.value = new Set([...removedSessionIds.value, segment.sessionId])
    segments.value = segments.value.filter(item => item.sessionId !== segment.sessionId)
    if (previewSessionId.value === segment.sessionId) previewArtifact.value = null
    emit('session-removed', segment.sessionId)
  } else if (result.runId && segment.latestRun?.id === result.runId) {
    // 删的是这一段最近一轮：改为显示剩下的最近一轮（多轮详情按时间列出各轮）。
    const previous = task?.threadRuns?.filter(run => run.runId !== result.runId).at(-1)
    segments.value = segments.value.map(item => item.sessionId === segment.sessionId
      ? { ...item, latestRun: previous ? { id: previous.runId, status: previous.status } : null }
      : item)
  }
  const latestRunId = segments.value.find(item => item.sessionId === segment.sessionId)?.latestRun?.id
  // 只有多轮对话带各轮列表：找不到剩下的一轮时（如只剩被拦下的提问）按服务端重取这一段。
  const lostLatest = !result.sessionArchived && result.runId && segment.latestRun?.id === result.runId && !latestRunId
  try {
    if (lostLatest) await reloadNewest()
    else if (latestRunId) {
      detailedRuns.delete(latestRunId)
      await taskStore.refreshRun(latestRunId)
    }
    // 续写目标由服务端按仍有效的会话重新给出：这一段移除后下一条消息不再续写它。
    if (result.sessionArchived) await reloadNewest()
  } catch (cause) {
    notifyActionFailure('刷新对话', `与“${agent.value?.name ?? 'AI 同事'}”的对话`, cause, '稍后重试。')
  }
}

function isOwn(message: ChatMessage) {
  return message.role === 'user'
}

function segmentLabel(segment: AgentConversationSegment) {
  const date = new Date(segment.createdAt)
  const time = Number.isNaN(date.getTime())
    ? segment.createdAt
    : date.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  return `${segment.title} · ${time}`
}

/**
 * 同时在途的 Run 详情请求上限。一页最多 20 段，全部并发会一次占满浏览器同源连接与服务端数据库
 * 连接池（默认 10），挤住同页的实时流和其他请求；按新到旧限流读取，最新的几段最先就绪。
 */
const RUN_FETCH_CONCURRENCY = 4

/**
 * 本页已按详情读过的执行。启动时的最近执行列表也会写入同一缓存，但列表不带推荐、Skill 草稿、
 * 提问与计划卡片，所以只有按详情读过的终态执行才不再重复请求。
 */
const detailedRuns = new Set<string>()

/** 读取分段最近一次执行；本页已按详情读过的终态执行不重复请求。 */
async function ensureRuns(list: AgentConversationSegment[]) {
  const pending = list.filter((segment) => {
    const runId = segment.latestRun?.id
    if (!runId) return false
    const cached = taskStore.getTask(runId)
    return !(detailedRuns.has(runId) && cached && ['succeeded', 'failed', 'cancelled'].includes(cached.status))
  })
  let next = 0
  const worker = async () => {
    while (next < pending.length) await ensureRun(pending[next++]!)
  }
  await Promise.all(Array.from({ length: Math.min(RUN_FETCH_CONCURRENCY, pending.length) }, worker))
}

async function ensureRun(segment: AgentConversationSegment) {
  const runId = segment.latestRun!.id
  try {
    if (await taskStore.refreshRun(runId)) detailedRuns.add(runId)
    delete segmentErrors.value[segment.sessionId]
  } catch (cause) {
    if (!taskStore.getTask(runId)) {
      segmentErrors.value[segment.sessionId] = cause instanceof Error ? cause.message : '这段对话暂时无法读取'
    }
  }
}

async function load() {
  const current = ++generation
  loading.value = true
  loadError.value = ''
  conversation.value = null
  segments.value = []
  nextCursor.value = null
  segmentErrors.value = {}
  try {
    const page = await workbenchApi.getAgentConversation(props.agentId)
    if (current !== generation) return
    conversation.value = page
    segments.value = page.items
    nextCursor.value = page.nextCursor
    await ensureRuns(page.items)
    if (current !== generation) return
    // 先结束加载态再定位：分段渲染出来后才能滚动到链接指向的那一段。
    loading.value = false
    if (props.focusSessionId) await focusSession(props.focusSessionId, current)
    else await scrollToBottom('auto')
  } catch (cause) {
    if (current === generation) loadError.value = cause instanceof Error ? cause.message : '对话加载失败'
  } finally {
    if (current === generation) loading.value = false
  }
}

/** 去掉本页已移除的会话：移除前发出的请求可能晚到。 */
function withoutRemoved(page: AgentConversation): AgentConversation {
  if (!removedSessionIds.value.size) return page
  return { ...page, items: page.items.filter(item => !removedSessionIds.value.has(item.sessionId)) }
}

/** 发送或重试后重取第一页：新会话与新执行出现在末尾，已展开的更早分段保留。 */
async function reloadNewest() {
  const current = generation
  const page = withoutRemoved(await workbenchApi.getAgentConversation(props.agentId))
  if (current !== generation) return
  const fresh = new Set(page.items.map(item => item.sessionId))
  const oldestFresh = page.items.at(-1)
  const older = oldestFresh
    ? segments.value.filter(item => !fresh.has(item.sessionId) && item.lastActiveAt <= oldestFresh.lastActiveAt)
    : segments.value
  conversation.value = page
  segments.value = [...page.items, ...older]
  if (!older.length) nextCursor.value = page.nextCursor
  await ensureRuns(page.items)
}

async function loadEarlier() {
  if (!nextCursor.value || loadingEarlier.value) return
  const current = generation
  const target = scroller.value
  const previousHeight = target?.scrollHeight ?? 0
  loadingEarlier.value = true
  try {
    const page = withoutRemoved(await workbenchApi.getAgentConversation(props.agentId, nextCursor.value))
    if (current !== generation) return
    const known = new Set(segments.value.map(item => item.sessionId))
    const added = page.items.filter(item => !known.has(item.sessionId))
    segments.value = [...segments.value, ...added]
    nextCursor.value = page.nextCursor
    await ensureRuns(added)
    // 保持当前阅读位置：新内容加在上方。
    await nextTick()
    if (target) target.scrollTop += target.scrollHeight - previousHeight
  } catch (cause) {
    notifyActionFailure('加载更早的对话', `与“${agent.value?.name ?? 'AI 同事'}”的对话`, cause, '稍后重试。')
  } finally {
    loadingEarlier.value = false
  }
}

async function focusSession(sessionId: string, current: number) {
  for (let page = 0; page < 10 && !segments.value.some(item => item.sessionId === sessionId) && nextCursor.value; page++) {
    await loadEarlier()
    if (current !== generation) return
  }
  await nextTick()
  const element = scroller.value?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(sessionId)}"]`)
  if (element) element.scrollIntoView({ block: 'start' })
  else await scrollToBottom('auto')
}

/** 用户已上翻阅读历史（离底部超过 180px）时不自动贴底，与单聊页一致。 */
function isNearBottom() {
  const target = scroller.value
  return !target || target.scrollHeight - target.scrollTop - target.clientHeight <= 180
}

async function scrollToBottom(behavior: 'auto' | 'smooth' = 'smooth') {
  await nextTick()
  const target = scroller.value
  if (target) target.scrollTo({ top: target.scrollHeight, behavior })
}

async function submit(payload: { prompt: string; files: File[]; workspaceId: string; mentions: string[]; confirm: () => void }) {
  if (!canSend.value) return
  if (payload.files.length + referencedArtifacts.value.length > maxFilesPerRound) {
    ElMessage.warning(`每次对话最多添加 ${maxFilesPerRound} 个文件，请移除一些后再发送`)
    return
  }
  recommendationPrefill.value = ''
  skillPrefill.value = ''
  const references = referencedArtifacts.value.map(item => item.fileId)
  try {
    const skill = selectedSkill.value
    const sessionId = skill ? null : continueSessionId.value
    if (sessionId) {
      // 续写最近一段会话：与 A 的续写同一入口（POST /sessions/:id/runs）。
      const task = await taskStore.startRunWithSessionFiles(sessionId, {
        prompt: payload.prompt,
        attachments: payload.files,
        referencedFileIds: references,
      })
      taskStore.subscribe(task.id)
    } else {
      // 首次对话或 Agent 版本已变化：经既有 createSession 开启新会话，固定 AI 同事当前版本。
      const knowledgeBaseIds = showKnowledge.value ? selectedKnowledge.value.filter(item => item.available).map(item => item.id) : []
      if (skill) {
        // 选用 Skill：与工作模式“新对话”相同，不指定 AI 同事，由服务端在本人可见的 AI 同事中依次选出
        // 能提供该 Skill 所需工具的一位（通常是通用助手）；落到其他 AI 同事时转到它的单聊。
        const task = await taskStore.createTask(payload.prompt, payload.files, undefined, undefined, undefined, references, `${skill.id}@${skill.version}`, undefined, [], knowledgeBaseIds)
        payload.confirm()
        referencedArtifacts.value = []
        const location = await workbenchApi.resolveConversation(task.id).catch(() => null)
        if (location?.type === 'agent' && location.agentId !== props.agentId) {
          emit('open-agent', location.agentId, location.sessionId)
          void conversations.refresh()
          return
        }
        emit('skill-cleared')
      } else if (knowledgeBaseIds.length) {
        await taskStore.createTask(payload.prompt, payload.files, undefined, undefined, props.agentId, references, undefined, undefined, [], knowledgeBaseIds)
      } else {
        await taskStore.createTask(payload.prompt, payload.files, undefined, undefined, props.agentId, references)
      }
    }
    payload.confirm()
    referencedArtifacts.value = []
    await reloadNewest()
    await scrollToBottom()
    void conversations.refresh()
  } catch (cause) {
    if ((cause as { code?: string }).code === 'DATA_POLICY_BLOCKED') await reloadNewest().catch(() => undefined)
    notifyActionFailure('发送消息', `与“${agent.value?.name ?? 'AI 同事'}”的对话`, cause, '检查输入和附件后重试；已有对话内容不会丢失。')
  }
}

// 切走再回来时上一次发送仍在途：由原来的页面完成发送，这里在结束后取回新的一轮。
if (sending.value) {
  watch(sending, () => {
    void reloadNewest().then(() => scrollToBottom()).catch(() => undefined)
  }, { once: true })
}

watch(() => props.agentId, () => {
  recommendationPrefill.value = takeRecommendationPrefill() ?? ''
  if (recommendationPrefill.value) composerKey.value += 1
  void load()
}, { immediate: true })

/** 带着 Skill 进入时读取员工可见的 Skill（Skill 广场已加载时直接复用），有推荐提问则预填。 */
watch(() => props.skillId, async (skillId) => {
  if (!skillId) return
  if (!contentStore.skills.some(item => `${item.id}@${item.version}` === skillId)) {
    try { await contentStore.refreshSkills() } catch (cause) {
      notifyActionFailure('加载 Skill', 'Skill 广场', cause, '仍可继续发送普通对话；稍后刷新页面重试 Skill。')
      return
    }
  }
  const skill = contentStore.skills.find(item => `${item.id}@${item.version}` === skillId)
  if (skill?.testPrompt && !recommendationPrefill.value) {
    skillPrefill.value = skill.testPrompt
    composerKey.value += 1
  }
}, { immediate: true })
watch(() => props.focusSessionId, (sessionId) => {
  if (sessionId && !loading.value) void focusSession(sessionId, generation)
})
// 最近一段的回复到达或执行结束：滚到最新，执行结束后更新列表预览。
// 回调在 DOM 更新前执行，此时量到的是新内容到达前的位置：原本在底部才跟随。
watch(() => [latestTask.value?.messages.length, latestTask.value?.status] as const, (next, previous) => {
  if (!previous[1]) return
  if (isNearBottom()) void scrollToBottom()
  if (next[1] !== previous[1] && ['succeeded', 'failed', 'cancelled'].includes(next[1] ?? '')) {
    void conversations.refresh()
    if (props.agentId === APP_DEVELOPER_AGENT_ID) void appShortcuts.refresh()
  }
})
// 流式回答在同一条消息上追加文本（条数不变），也要跟随到底部；连续增长用瞬时滚动。
watch(() => latestTask.value?.messages.at(-1)?.content.length, (length, previous) => {
  if (!length || !previous || length <= previous) return
  if (isNearBottom()) void scrollToBottom('auto')
})
</script>

<template>
  <div class="collab-agent-chat-layout">
    <section class="collab-agent-chat" :aria-label="agent ? `与 ${agent.name} 的对话` : '对话'">
      <header class="collab-agent-chat__header">
        <button type="button" class="collab-agent-chat__back" aria-label="返回对话列表" @click="emit('back')">
          <el-icon><ArrowLeft /></el-icon>
        </button>
        <span class="collab-agent-chat__avatar" aria-hidden="true">{{ (agent?.name ?? agentProfile?.name ?? 'A').slice(0, 1) }}</span>
        <div class="collab-agent-chat__title">
          <h1>{{ agent?.name ?? agentProfile?.name ?? 'AI 同事' }}</h1>
          <p>{{ agent?.description ?? agentProfile?.description ?? '' }}</p>
        </div>
        <el-tag v-if="agent && !agent.available" type="info" size="small" effect="plain">不可用</el-tag>
      </header>

      <div ref="scroller" class="collab-agent-chat__scroll" aria-label="聊天">
        <div class="collab-agent-chat__thread">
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
            >{{ loadingEarlier ? '正在加载…' : '加载更早的对话' }}</button>

            <div v-if="!segments.length" class="collab-agent-chat__welcome">
              <strong>开始与 {{ agent?.name ?? agentProfile?.name ?? 'AI 同事' }} 对话</strong>
              <p>{{ agentProfile?.welcomeMessage || agent?.description || '在下方输入你的问题，发送后开始新的对话。' }}</p>
            </div>

            <section
              v-for="segment in displaySegments"
              :key="segment.sessionId"
              class="collab-segment"
              :data-session-id="segment.sessionId"
              :aria-label="segmentLabel(segment)"
            >
              <p class="collab-segment__divider">
                <span aria-hidden="true"></span>
                <span>{{ segmentLabel(segment) }}</span>
                <span aria-hidden="true"></span>
              </p>
              <RunMessageList
                v-if="segmentTask(segment)"
                :task="segmentTask(segment)!"
                :is-own="isOwn"
                :can-follow-up="canFollowUp(segment)"
                :latest="segment === newestSegment"
                :can-retry="canRetry(segment)"
                :can-retry-knowledge="canFollowUp(segment) && canOperate && segment === newestSegment"
                :retrying-knowledge="retryingKnowledge"
                :referenced-file-ids="referencedArtifactFileIds"
                :preview-key="previewKey"
                @preview="previewArtifact = $event; previewSessionId = segment.sessionId"
                @download="download"
                @continue-editing="continueEditing"
                @copy-answer="copyAnswer"
                @copy-link="copyConversationLink(segmentLink(segment))"
                @retry="retryRun"
            @retry-knowledge="retryKnowledge"
                @open-recommended-agent="openRecommendedAgent"
                :answering-questions="sending"
                removable-rounds
                :removing="removing || sending"
                @answer-questions="answerQuestions"
                @remove-round="removeRound(segment, $event)"
              />
              <p v-else-if="segmentErrors[segment.sessionId]" class="collab-segment__empty" role="alert">
                这段对话暂时无法读取：{{ segmentErrors[segment.sessionId] }}
              </p>
              <p v-else class="collab-segment__empty">这段对话还没有消息。</p>
            </section>
          </template>
        </div>
      </div>

      <div class="collab-agent-chat__dock">
        <div class="collab-agent-chat__dock-inner">
          <RunComposer
            v-if="canSend"
            :key="`${agentId}-${composerKey}`"
            :referenced-artifacts="referencedArtifacts"
            :submitting="sending"
            :running="running && canOperate"
            :stopping="stopping"
            :placeholder="`发消息给 ${agent?.name ?? 'AI 同事'}`"
            :initial-prompt="recommendationPrefill || skillPrefill"
            :prediction-scope="`${agentId}:${continueSessionId}:${focusSessionId}:${skillId}`"
            :prediction-messages="predictionMessages"
            :selected-skill-name="selectedSkill?.name"
            :pin-expanded="showKnowledge && selectedKnowledge.length > 0"
            prompt-enhancement-enabled
            can-pick-my-files
            @pick-my-files="openMyFiles"
            @clear-skill="emit('skill-cleared')"
            @remove-reference="removeReferencedArtifact"
            @submit="payload => sendOnce(() => submit(payload))"
            @stop="stopRun"
          >
            <template v-if="showKnowledge" #composer-attachments>
              <KnowledgeBaseChips :items="selectedKnowledge" @remove="id => changeKnowledge(selectedKnowledge.filter(item => item.id !== id))" />
            </template>
            <template v-if="showKnowledge" #composer-actions>
              <KnowledgeBasePicker :selected="selectedKnowledge" @change="changeKnowledge" />
            </template>
            <template #notices>
              <p v-if="recommendationPrefill" class="collab-agent-chat__notice" role="status" data-testid="recommendation-prefill-notice">
                已带入要发给这位 AI 同事的问题，可以修改，确认后再发送；原对话记录与附件不会带入。
              </p>
              <p v-if="selectedSkill" class="collab-agent-chat__notice" role="status" data-testid="skill-session-notice">
                已选用 Skill“{{ selectedSkill.name }}”，发送后将开始新的对话。
              </p>
              <p v-else-if="segments.length && !continueSessionId" class="collab-agent-chat__notice" data-testid="new-session-notice">
                {{ agent?.name }} 已更新版本，发送后将开始新的对话。
              </p>
            </template>
          </RunComposer>
          <p v-else-if="agent" class="collab-agent-chat__notice collab-agent-chat__notice--blocked" data-testid="agent-unavailable-notice">
            该 AI 同事当前不可用，历史对话仍可查看；如需继续，请联系管理员或选择其他 AI 同事。
          </p>
          <p class="collab-agent-chat__disclaimer"><span class="collab-agent-chat__disclaimer-full">AI 生成内容可能存在误差，重要业务结论请结合来源与企业制度确认。</span><span class="collab-agent-chat__disclaimer-short">AI 内容可能有误，重要结论请核实来源与制度。</span></p>
          <MyFilesPicker v-model:open="myFilesOpen" :remaining="myFilesRemaining" :referenced-ids="referencedArtifactFileIds" @confirm="addReferences" />
        </div>
      </div>
    </section>
    <ArtifactPreviewPanel
      class="collab-agent-chat__preview"
      :artifact="previewArtifact"
      :docked="previewDocked"
      :fullscreen-max-width="820"
      @close="previewArtifact = null"
    />
  </div>
</template>

<style scoped>
.collab-agent-chat-layout {
  display: flex;
  height: 100%;
  min-height: 0;
}

.collab-agent-chat {
  display: flex;
  height: 100%;
  min-height: 0;
  min-width: 0;
  flex: 1 1 auto;
  flex-direction: column;
  background: #fff;
}

.collab-agent-chat__preview {
  width: clamp(360px, 32vw, 480px);
  flex: 0 0 auto;
}

.collab-agent-chat__header {
  display: flex;
  align-items: center;
  min-height: 64px;
  gap: 12px;
  padding: 10px 24px;
  border-bottom: 1px solid var(--dsh-color-border);
}

.collab-agent-chat__back {
  display: none;
  width: 32px;
  height: 32px;
  place-items: center;
  border: 0;
  border-radius: var(--dsh-radius-sm);
  color: var(--dsh-color-text);
  background: transparent;
  cursor: pointer;
}

.collab-agent-chat__avatar {
  display: grid;
  width: 40px;
  height: 40px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 50%;
  color: #fff;
  background: var(--dsh-color-brand);
  font-weight: 650;
}

.collab-agent-chat__title {
  min-width: 0;
  flex: 1;
}

.collab-agent-chat__title h1 {
  margin: 0;
  overflow: hidden;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-section);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.collab-agent-chat__title p {
  margin: 2px 0 0;
  overflow: hidden;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.collab-agent-chat__scroll {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 20px 40px 24px;
  container-type: inline-size;
}

.collab-agent-chat__thread {
  display: flex;
  width: min(100%, 1040px);
  flex-direction: column;
  gap: 18px;
  margin: 0 auto;
}

.collab-agent-chat__welcome {
  margin: 48px auto;
  max-width: 520px;
  color: var(--dsh-color-muted);
  text-align: center;
}

.collab-agent-chat__welcome strong {
  display: block;
  margin-bottom: 8px;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-section);
}

.collab-segment {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.collab-segment__divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 8px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.collab-segment__divider span:not([aria-hidden]) {
  max-width: 70%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.collab-segment__divider span[aria-hidden] {
  height: 1px;
  flex: 1;
  background: var(--dsh-color-border);
}

.collab-segment__empty {
  margin: 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  text-align: center;
}

.collab-agent-chat__dock {
  padding: 8px 40px 12px;
  border-top: 1px solid var(--dsh-color-border);
  background: #fff;
}

.collab-agent-chat__dock-inner {
  display: flex;
  width: min(100%, 1040px);
  flex-direction: column;
  gap: 8px;
  margin: 0 auto;
}

.collab-agent-chat__notice {
  margin: 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-agent-chat__notice--blocked {
  padding: 12px 14px;
  border-radius: var(--dsh-radius-md);
  color: var(--dsh-color-text);
  background: var(--collab-canvas, var(--dsh-color-canvas));
}

.collab-agent-chat__disclaimer-short { display: none; }

.collab-agent-chat__disclaimer {
  margin: 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-micro);
  text-align: center;
}

@media (max-width: 820px) {
  .collab-agent-chat__header { padding: 8px 12px; }
  .collab-agent-chat__back { display: grid; }
  .collab-agent-chat__scroll { padding: 14px 12px 18px; }
  /* 手机窄屏：输入框是浮起的胶囊，底部区域不再画分隔线。 */
  .collab-agent-chat__dock { padding: 6px 12px 6px; border-top: 0; }
  .collab-agent-chat__dock-inner { gap: 4px; }
  /* 手机窄屏：免责提示改为一行短句（完整说明保留在宽屏）。 */
  .collab-agent-chat__disclaimer-full { display: none; }
  .collab-agent-chat__disclaimer-short { display: inline; }
}
</style>
