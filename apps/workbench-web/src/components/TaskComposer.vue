<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  ArrowDown,
  ArrowUp,
  Close,
  Cpu,
  Files,
  FolderOpened,
  Loading,
  Lock,
  MagicStick,
  Paperclip,
  Plus,
  Upload,
  User,
  VideoPause,
} from '@element-plus/icons-vue'

import { usePromptPrediction } from '@/composables/usePromptPrediction'
import type { PredictionMessage } from '@/utils/promptPrediction'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { useSpeechConfig } from '@/composables/useSpeechConfig'
import { useVoiceInput } from '@/composables/useVoiceInput'
import { findMentionPositions, MENTION_LEFT_TOKEN, mentionStarts } from '@/utils/mentions'

const props = withDefaults(
  defineProps<{
    initialPrompt?: string
    predictionScope?: string
    predictionMessages?: readonly PredictionMessage[]
    initialWorkspaceId?: string
    initialWorkspaceName?: string
    workspaces?: Array<{ id: string; name: string; type: 'personal' | 'team' }>
    workspaceLocked?: boolean
    showWorkspaceContext?: boolean
    compact?: boolean
    submitting?: boolean
    running?: boolean
    stopping?: boolean
    /**
     * 群聊：本人发起的执行可停止，但执行中仍能发言。没有待发送的内容时发送按钮变为停止，
     * 有内容时照常发送；不像 `running` 那样禁止提交和语音。
     */
    stoppable?: boolean
    selectedSkillName?: string
    selectedAgentName?: string
    /** 单聊：“＋”改为菜单，多出“从我的文件选择”（由调用方打开选择框）。 */
    canPickMyFiles?: boolean
    /** 已引用的文件数：与本次上传的文件合计不超过每轮 5 个（服务端按合计校验）。 */
    reservedFileCount?: number
    /**
     * 团队空间尚未选中可用 Agent 成员时阻止提交（TW-02）：后端只接受带
     * workspaceAgentMemberId 的团队会话，前端先行拦住无意义的失败请求。
     */
    blockedReason?: string
    /**
     * TW-10 共享讨论：团队会话里可 @ 的 Agent 成员（workspace_agent_member id
     * + 展示名）。非空时输入 `@` 弹出补全；提交时在最终文本里把 `@名称`
     * 解析回成员 id 放进 mentions。D38：`kind: 'member'` 的候选是群内同事（@ 只提醒），
     * 浮层中标“同事”；缺省为 Agent。
     */
    mentionOptions?: Array<{ id: string; name: string; kind?: 'agent' | 'member' }>
    /**
     * TW-10：团队会话中「带附件但未 @Agent」没有对应语义（讨论消息不支持附件）。
     * 开启后提交时在组件内拦截并保留输入与文件，而不是交给调用方丢弃。
     */
    filesRequireMention?: boolean
    /** 输入框占位文字；缺省按 compact 使用通用提示（如项目任务对话按发送方式给出专门提示）。 */
    placeholder?: string
    /** 是否显示“增强提问”（功能规则第 2.5 节）；由可写对话入口显式开启。 */
    promptEnhancementEnabled?: boolean
    /** 窄屏胶囊保持展开（如已添加知识库：收起后看不到，但每次提问仍会检索）。 */
    pinExpanded?: boolean
  }>(),
  {
    initialPrompt: '',
    initialWorkspaceId: '',
    initialWorkspaceName: '',
    workspaces: () => [],
    workspaceLocked: false,
    showWorkspaceContext: true,
    compact: false,
    submitting: false,
    running: false,
    stopping: false,
    stoppable: false,
    selectedSkillName: '',
    selectedAgentName: '',
    canPickMyFiles: false,
    reservedFileCount: 0,
    blockedReason: '',
    mentionOptions: () => [],
    filesRequireMention: false,
    promptEnhancementEnabled: false,
    pinExpanded: false,
  },
)

const emit = defineEmits<{
  submit: [payload: {
    prompt: string
    files: File[]
    workspaceId: string
    mentions: string[]
    /**
     * 父级确认提交（上传/建 Run/发消息）成功后调用以清空草稿；异步失败时
     * 不要调用——输入、附件与提及选择全部保留，用户可直接重试。
     */
    confirm: () => void
  }]
  stop: []
  'clear-skill': []
  'clear-agent': []
  /** 打开“从我的文件选择”；参数为本次已选的本地文件数，用于计算还能选几个。 */
  'pick-my-files': [localFileCount: number]
}>()

const prompt = ref(props.initialPrompt)
const workspaceId = ref(props.initialWorkspaceId)
const files = ref<File[]>([])
const fileInput = ref<HTMLInputElement>()
const inputRef = ref<HTMLTextAreaElement>()
const isDragging = ref(false)

const enhancing = ref(false)
const enhancementId = ref('')
const enhancementResult = ref('')
const enhancementUndo = ref('')
const enhancementApplied = ref('')
let enhancementAbort: AbortController | undefined
let enhancementRevision = 0

/**
 * 手机窄屏（钉钉内 H5）：对话中的输入框从一行起步、随内容增高（上限由样式 max-height 控制，超出后框内滚动），
 * 不再固定占两到三行。宽屏保持原有行数。
 */
const narrow = useMediaQuery('(max-width: 820px)')
const inputRows = computed(() => (props.compact ? (narrow.value ? 1 : 2) : 4))

/**
 * 手机窄屏的对话输入框是“胶囊”：平时收起为一行（草稿或“发消息…”、添加；执行中保留停止），
 * 点按展开为输入卡片。已选文件或 Skill 时保持展开，避免看不到将要随消息发送的内容。
 */
const pillCapable = computed(() => narrow.value && props.compact)
const expanded = ref(false)
// 有要随消息发送的内容（文件、Skill、知识库）或不能发送的原因时保持展开，收起会把它们藏起来。
// 增强进行中或有增强结果时也保持展开：收起会把结果藏起来。
const mustStayOpen = computed(() => files.value.length > 0 || !!props.selectedSkillName || props.pinExpanded || !!props.blockedReason
  || enhancing.value || !!enhancementResult.value)

/**
 * 窄屏胶囊的文字/语音模式：默认文字，记住员工上次的选择。语音模式下整条胶囊是“按住说话”；
 * 执行中退回文字模式的停止按钮（执行中不能语音输入）。
 */
const INPUT_MODE_KEY = 'dsh-work.composer.input-mode'
const inputMode = ref<'text' | 'voice'>(readInputMode())
/** 语音输入：管理端已开启且浏览器能录音（安全上下文、有 getUserMedia）才出现入口；执行中不显示。 */
const speech = useSpeechConfig()
const voiceAvailable = computed(() => speech.available.value)
const voice = useVoiceInput({
  maxDurationSeconds: () => speech.maxDurationSeconds.value,
  onResult: applyVoiceResult,
  onError: message => { ElMessage.error(message) },
  onUnavailable: () => { void speech.refresh() },
})
const { state: voiceState, active: voiceActive, committedText: voiceCommitted, partialText: voicePartial, elapsedMs: voiceElapsed } = voice
// 录音进行中入口不消失（否则按住的按钮收不到松手）；管理员关掉语音时由下方 watch 取消。
const modeSwitchable = computed(() => pillCapable.value && !props.running && (voiceAvailable.value || voiceActive.value))
// 页面预填草稿（setDraft）时本次改用文字，让员工看得到、发得出；不改记住的选择，发送或收起后恢复。
const textForNow = ref(false)
const voiceMode = computed(() => modeSwitchable.value && inputMode.value === 'voice' && !textForNow.value)
const collapsed = computed(() => pillCapable.value && !expanded.value && !mustStayOpen.value && !voiceMode.value)
// 添加了文件或选中 Skill 即视为展开：之后移除它们时，正在输入的卡片不会突然收起。
watch(mustStayOpen, open => { if (open) expanded.value = true }, { immediate: true })

function expandComposer() {
  if (voiceMode.value) textForNow.value = true
  expanded.value = true
  void nextTick(() => {
    autosize()
    inputRef.value?.focus()
  })
}

function readInputMode(): 'text' | 'voice' {
  try {
    return window.localStorage.getItem(INPUT_MODE_KEY) === 'voice' ? 'voice' : 'text'
  } catch {
    return 'text'
  }
}

function toggleInputMode() {
  inputMode.value = voiceMode.value ? 'text' : 'voice'
  textForNow.value = false
  try { window.localStorage.setItem(INPUT_MODE_KEY, inputMode.value) } catch { /* 隐私模式下只在本页记住 */ }
  if (inputMode.value === 'text') {
    expanded.value = true
    return void nextTick(() => {
      autosize()
      inputRef.value?.focus()
    })
  }
  expanded.value = false
  mentionQuery.value = null
  inputRef.value?.blur()
}

function collapseComposer() {
  expanded.value = false
  textForNow.value = false
  mentionQuery.value = null
  inputRef.value?.blur()
}

function autosize() {
  const input = inputRef.value
  if (!input) return
  if (!narrow.value || !props.compact) {
    input.style.height = ''
    return
  }
  input.style.height = 'auto'
  input.style.height = `${input.scrollHeight}px`
}

watch([prompt, narrow], () => void nextTick(autosize))
onMounted(autosize)

// ---- TW-10 @Agent 提及补全 ----
// 光标前最近的 `@非空白*` 片段即提及查询；选中后把该片段替换为 `@名称 `，
// 提交时再把文本中的 `@名称` 解析回成员 id（删掉文本即放弃提及）。
// 光标移动不触发响应式依赖，统一在 input/keyup/click 后显式重算。
const mentionQuery = ref<string | null>(null)
const mentionStart = ref(-1)
const mentionIndex = ref(0)
/**
 * 下拉选中的提及记录（id + 名称 + 插入位置）。提交时先按位置精确回放，
 * 保证重名 Agent 成员消歧到用户实际点击的那一项；手工输入或文本被编辑后
 * 位置漂移的提及，再由名称匹配按文本出现顺序兜底。
 */
type MentionToken = { id: string; name: string; start: number }
const appliedMentions = ref<MentionToken[]>([])
let undoMentions: MentionToken[] = []

const matchedMentions = computed(() => {
  const query = mentionQuery.value
  if (query === null) return []
  const normalized = query.toLowerCase()
  return props.mentionOptions.filter(option => option.name.toLowerCase().includes(normalized))
})
/** 一条消息只交给一个 Agent（功能规则 3.4）：别处已 @ 了 Agent 时，其他 Agent 排在最后、不可选。 */
const agentsElsewhere = computed(() => new Set([...agentMentions.value].flatMap(([pos, id]) => pos === mentionStart.value ? [] : [id])))
function isBlockedMention(option: { id: string; kind?: 'agent' | 'member' }) {
  return option.kind !== 'member' && agentsElsewhere.value.size > 0 && !agentsElsewhere.value.has(option.id)
}
const filteredMentions = computed(() => matchedMentions.value.filter(option => !isBlockedMention(option)).slice(0, 8))
const blockedMentions = computed(() => matchedMentions.value.filter(isBlockedMention).slice(0, 8))
const mentionOpen = computed(() => mentionQuery.value !== null && matchedMentions.value.length > 0)
/** 浮层面板本身只要有 `@` 片段就打开（含空态提示）；键盘导航仍按 mentionOpen 收敛。`@` 后已是认得出的名称时不显示空态。 */
const mentionPanelOpen = computed(() => mentionQuery.value !== null && props.mentionOptions.length > 0
  && (mentionOpen.value || !mentionStarts(prompt.value, props.mentionOptions).get(mentionStart.value)))

const prediction = usePromptPrediction(
  inputRef, prompt,
  () => props.predictionScope ?? workspaceId.value,
  () => props.predictionMessages,
  () => collapsed.value || voiceMode.value || voiceActive.value || mentionPanelOpen.value
    || enhancing.value || !!enhancementResult.value || !!props.blockedReason
    || props.submitting || props.running || props.stopping,
)
const { suggestion, showUnavailable, composing } = prediction

// 空框直接使用原生 placeholder；有草稿时，透明前缀只负责让补全跟随原文换行。
// 镜像不接收点击或选区，也不参与表单、输入法及撤销栈。
const previewRef = ref<HTMLDivElement>()
function syncPreview() {
  const field = inputRef.value
  const preview = previewRef.value
  if (!field || !preview) return
  const style = getComputedStyle(field)
  preview.style.font = style.font
  preview.style.lineHeight = style.lineHeight
  preview.style.padding = style.padding
  preview.style.width = field.clientWidth + 'px'
  preview.scrollTop = field.scrollTop
  preview.scrollLeft = field.scrollLeft
}

watch(previewRef, (preview, _, onCleanup) => {
  if (!preview || !inputRef.value) return
  syncPreview()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(syncPreview)
  observer.observe(inputRef.value)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

watch(filteredMentions, () => { mentionIndex.value = 0 })
const hasMemberMentions = computed(() => props.mentionOptions.some(option => option.kind === 'member'))

function onCaretChange() {
  prediction.syncCaret()
  refreshMentionState()
}

function refreshMentionState() {
  void nextTick(() => {
    const input = inputRef.value
    if (!input || !props.mentionOptions.length) {
      mentionQuery.value = null
      mentionStart.value = -1
      return
    }
    const caret = input.selectionStart ?? prompt.value.length
    const match = prompt.value.slice(0, caret).match(/@([^\s@]*)$/)
    const start = match ? caret - match[0].length : -1
    // `@` 必须出现在 token 边界：行首或非单词字符之后，避免邮箱/句柄里的
    // `user@x`、`@@x` 触发补全。
    const validStart = match && (start === 0 || !MENTION_LEFT_TOKEN.test(prompt.value.charAt(start - 1)))
    mentionQuery.value = match && validStart ? match[1]! : null
    mentionStart.value = match && validStart ? start : -1
    if (!match) mentionIndex.value = 0
  })
}

function applyMention(option: { id: string; name: string }) {
  const input = inputRef.value
  const caret = input?.selectionStart ?? prompt.value.length
  const start = mentionStart.value >= 0 ? mentionStart.value : caret
  prompt.value = `${prompt.value.slice(0, start)}@${option.name} ${prompt.value.slice(caret)}`
  appliedMentions.value.push({ id: option.id, name: option.name, start })
  const nextCaret = start + option.name.length + 2
  void nextTick(() => {
    input?.focus()
    input?.setSelectionRange(nextCaret, nextCaret)
  })
  mentionQuery.value = null
  mentionStart.value = -1
}

/** 文本里的提及及其位置，按出现顺序，不改动选择记录；`retained` 是仍然有效的下拉选择。 */
function locateMentions(text: string, selections = appliedMentions.value) {
  // `@名称` 后必须断开（MENTION_END），避免「@助手汇总」误命中「@助手」；
  // `@` 左侧不能紧跟单词字符，避免 `user@example.com` / `@@助手` 误判。
  const resolved: MentionToken[] = []
  const retained: MentionToken[] = []
  const claimedPositions = new Set<number>()
  for (const applied of selections) {
    const option = props.mentionOptions.find(item => item.id === applied.id)
    if (!option || option.name !== applied.name) continue
    const positions = findMentionPositions(text, applied.name, props.mentionOptions)
    let pos = positions.includes(applied.start) ? applied.start : undefined
    // 文本在提及前插入会导致位置整体漂移；只有该名称在候选成员中唯一时才
    // 跟随。重名成员下，旧位置无法区分「前面插入了文本」和「删掉后又在别处
    // 输入同名文本」，此时交给兜底扫描按候选顺序消歧，避免旧选择错误跟随。
    const sameNameOptions = props.mentionOptions.filter(item => item.name === applied.name)
    if (
      pos === undefined
      && sameNameOptions.length === 1
      && positions.length === 1
      && !claimedPositions.has(positions[0]!)
    ) {
      pos = positions[0]
    }
    if (pos === undefined || claimedPositions.has(pos)) continue
    resolved.push({ ...applied, start: pos })
    retained.push({ ...applied, start: pos })
    claimedPositions.add(pos)
  }
  // 兜底扫描只用于未登记的提及；同名成员重名时按 mentionOptions 顺序取首个，
  // 下拉选择的提及已通过上面的位置回放/唯一位置跟随消歧到用户实际点击的成员。
  for (const option of props.mentionOptions) {
    for (const pos of findMentionPositions(text, option.name, props.mentionOptions)) {
      if (claimedPositions.has(pos)) continue
      resolved.push({ id: option.id, name: option.name, start: pos })
      claimedPositions.add(pos)
    }
  }
  return { resolved: resolved.sort((a, b) => a.start - b.start), retained }
}

function resolveMentions(text: string) {
  const { resolved, retained } = locateMentions(text)
  appliedMentions.value = retained
  return [...new Set(resolved.map(item => item.id))]
}

// 提及决定通知和执行对象。增强请求只带正文，生成的文字也不能凭空指定接收人。
function withoutMentions(text: string, tokens: MentionToken[]) {
  let body = ''
  let offset = 0
  for (const token of tokens) {
    body += text.slice(offset, token.start)
    offset = token.start + token.name.length + 1
  }
  return (body + text.slice(offset)).trim()
}

const ONE_AGENT_HINT = '单条消息只能交给一位 AI 同事'
/**
 * 文本里 @ 到的 Agent（位置 → 成员 id），用来限制一条消息只交给一个。比提交时的解析宽：`@A和@B` 后面没有分隔，
 * 提交时认不出 A，但写的人是在找两个 Agent，要拦下，不能悄悄只交给 B。同一位置以提交时的解析为准（重名已消歧）。
 */
const agentMentions = computed(() => {
  const text = prompt.value
  const found = new Map<number, string>()
  if (!text.includes('@') || !props.mentionOptions.length) return found
  for (const [pos, option] of mentionStarts(text, props.mentionOptions)) if (option) found.set(pos, option.id)
  for (const { id, start } of locateMentions(text).resolved) found.set(start, id)
  const colleagues = new Set(props.mentionOptions.filter(item => item.kind === 'member').map(item => item.id))
  return new Map([...found].filter(([, id]) => !colleagues.has(id)))
})
const tooManyAgents = computed(() => new Set(agentMentions.value.values()).size > 1)

/**
 * 认得出名称、提交时却不算提及的 `@名称`（后面漏了空格，如 `@林岚看下`）：照样发出去对方收不到，拦下并提示。
 * `@` 菜单还有候选时先让人选，不提示。
 */
const unspacedMention = computed(() => {
  const text = prompt.value
  if (!text.includes('@') || !props.mentionOptions.length) return undefined
  const resolved = new Set(locateMentions(text).resolved.map(item => item.start))
  return [...mentionStarts(text, props.mentionOptions)].find(([pos, option]) => option && !resolved.has(pos))?.[1]?.name
})
const mentionHint = computed(() => tooManyAgents.value ? ONE_AGENT_HINT
  : unspacedMention.value && !mentionOpen.value ? `在“@${unspacedMention.value}”后加一个空格` : '')

const canSubmit = computed(() => (
  prompt.value.trim().length > 0
  && !props.submitting
  && !props.running
  && !props.blockedReason
  && !tooManyAgents.value
  && !unspacedMention.value
))
/** 发送按钮当前是停止按钮。 */
const showStop = computed(() => props.running || (
  props.stoppable
  && !props.submitting
  && !prompt.value.trim()
  && !files.value.length
  && !props.reservedFileCount
  && !voiceActive.value
))
const workspaceLabel = computed(() => {
  const selected = props.workspaces.find(workspace => workspace.id === workspaceId.value)
  if (selected) return selected.name
  if (workspaceId.value === props.initialWorkspaceId && props.initialWorkspaceName) return props.initialWorkspaceName
  return '我的空间'
})

watch(
  () => props.initialWorkspaceId,
  (next, previous) => {
    if (!workspaceId.value || workspaceId.value === previous) workspaceId.value = next
  },
)
function openFilePicker() {
  fileInput.value?.click()
}

function onUploadCommand(command: 'local' | 'mine') {
  if (command === 'local') openFilePicker()
  else emit('pick-my-files', files.value.length)
}

function acceptFiles(fileList: FileList | File[]) {
  const incoming = Array.from(fileList)
  const allowedExtensions = ['pdf', 'docx', 'xlsx', 'csv', 'txt', 'md']
  for (const file of incoming) {
    const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!allowedExtensions.includes(extension)) {
      ElMessage.warning(`${file.name} 暂不支持，当前版本支持 PDF、DOCX、XLSX、CSV、TXT 和 Markdown`)
      continue
    }
    if (file.size > 20 * 1024 * 1024) {
      ElMessage.warning(`${file.name} 超过 20 MB 的单文件限制`)
      continue
    }
    if (files.value.length + props.reservedFileCount >= 5) {
      ElMessage.warning('每次对话最多添加 5 个文件')
      break
    }
    if (!files.value.some(selected => selected.name === file.name && selected.size === file.size)) files.value.push(file)
  }
}

function onFileChange(event: Event) {
  const target = event.target as HTMLInputElement
  if (target.files) acceptFiles(target.files)
  target.value = ''
}

function onDrop(event: DragEvent) {
  isDragging.value = false
  if (event.dataTransfer?.files) acceptFiles(event.dataTransfer.files)
}

function removeFile(file: File) {
  files.value = files.value.filter((selected) => selected !== file)
}

function onWorkspaceCommand(command: string | number | object) {
  workspaceId.value = String(command)
}

async function enhancePrompt() {
  if (!props.promptEnhancementEnabled) return
  if (enhancing.value) {
    await cancelEnhancement()
    return
  }
  const draft = withoutMentions(prompt.value, locateMentions(prompt.value).resolved)
  if (!draft) {
    ElMessage.info('先输入要增强的提问')
    return
  }
  const snapshot = prompt.value
  const revision = ++enhancementRevision
  const controller = new AbortController()
  enhancementAbort = controller
  enhancing.value = true
  enhancementId.value = ''
  enhancementResult.value = ''
  try {
    const created = await postEnhancement({ requestId: crypto.randomUUID(), draft }, controller.signal)
    if (revision !== enhancementRevision) return
    enhancementId.value = created.id
    let record = created
    for (let attempt = 0; attempt < 75 && !['succeeded', 'failed', 'cancelled'].includes(record.status); attempt += 1) {
      await wait(800, controller.signal)
      if (revision !== enhancementRevision) return
      record = await getEnhancement(created.id, controller.signal)
    }
    if (revision !== enhancementRevision) return
    if (record.status === 'succeeded' && record.enhancedText) {
      if (prompt.value === snapshot) applyEnhancement(record.enhancedText)
      else {
        enhancementResult.value = record.enhancedText
        ElMessage.info('增强结果已生成，应用到输入框')
      }
    } else if (record.status === 'failed') {
      ElMessage.error(record.failureCode === 'PROMPT_ENHANCEMENT_FAILED' ? '增强失败，请稍后重试' : '增强未完成，请稍后重试')
    } else if (record.status === 'cancelled') {
      ElMessage.info('已取消增强')
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return
    if (revision === enhancementRevision) ElMessage.error(error instanceof Error ? error.message : '增强失败，请稍后重试')
  } finally {
    if (revision === enhancementRevision) {
      enhancing.value = false
      enhancementAbort = undefined
    }
  }
}

async function cancelEnhancement() {
  enhancementRevision++
  enhancementAbort?.abort()
  const id = enhancementId.value
  enhancementId.value = ''
  enhancing.value = false
  if (id) await fetch(`/api/workbench/v1/prompt-enhancements/${encodeURIComponent(id)}/cancel`, { method: 'POST', credentials: 'include' }).catch(() => undefined)
}

function applyEnhancement(text: string) {
  const body = withoutMentions(text, locateMentions(text, []).resolved)
  if (!body) {
    ElMessage.warning('增强结果没有正文，已保留原文')
    return
  }
  // 并发编辑后手动应用时以当前草稿为准。把提及按原顺序移到开头，重新登记同名成员的位置。
  const tokens = locateMentions(prompt.value).resolved
  enhancementUndo.value = prompt.value
  undoMentions = [...appliedMentions.value]
  let prefix = ''
  appliedMentions.value = tokens.map(token => {
    const start = prefix.length
    prefix += `@${token.name} `
    return { ...token, start }
  })
  prompt.value = prefix + body
  enhancementApplied.value = prompt.value
  enhancementResult.value = ''
  void nextTick(() => inputRef.value?.focus())
}

function undoEnhancement() {
  if (!enhancementUndo.value) return
  prompt.value = enhancementUndo.value
  appliedMentions.value = undoMentions
  undoMentions = []
  enhancementUndo.value = ''
  enhancementApplied.value = ''
  void nextTick(() => inputRef.value?.focus())
}

watch(prompt, value => {
  if (enhancementUndo.value && enhancementApplied.value && value !== enhancementApplied.value) {
    enhancementUndo.value = ''
    undoMentions = []
    enhancementApplied.value = ''
  }
})

async function postEnhancement(input: { requestId: string; draft: string }, signal: AbortSignal) {
  const response = await fetch('/api/workbench/v1/prompt-enhancements', {
    method: 'POST', credentials: 'include', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  return readEnhancementResponse(response)
}

async function getEnhancement(id: string, signal: AbortSignal) {
  const response = await fetch(`/api/workbench/v1/prompt-enhancements/${encodeURIComponent(id)}`, { credentials: 'include', signal })
  return readEnhancementResponse(response)
}

async function readEnhancementResponse(response: Response) {
  const payload = await response.json().catch(() => undefined) as {
    data?: { id: string; status: string; enhancedText?: string | null; failureCode?: string | null }
    error?: { message?: string }
  } | undefined
  if (!response.ok || !payload?.data) throw new Error(payload?.error?.message || '提示词增强请求失败')
  return payload.data
}

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')) }, { once: true })
  })
}

function submit() {
  if (!canSubmit.value) return
  if (enhancing.value) { enhancementRevision++; enhancementAbort?.abort(); enhancing.value = false }
  const mentions = resolveMentions(prompt.value)
  // 团队会话里带附件的消息必须 @Agent 发起执行；拦截在组件内完成，
  // 保留输入与已选文件，避免发出后才发现附件被丢弃。
  if (props.filesRequireMention && files.value.length > 0 && mentions.length === 0) {
    ElMessage.warning('带附件的消息需要 @Agent 发起执行；纯讨论消息不支持附件。')
    return
  }
  prediction.dismiss()
  const sentText = prompt.value
  const sentFiles = [...files.value]
  emit('submit', {
    prompt: sentText.trim(),
    files: sentFiles,
    workspaceId: workspaceId.value,
    mentions,
    confirm: () => clearSent(sentText, sentFiles),
  })
}

/** 只清掉已发送的内容：发送期间（附件可能要上传数十秒）继续写的下一句和新加的文件保留。 */
function clearSent(sentText: string, sentFiles: File[]) {
  const rest = prompt.value.startsWith(sentText) ? prompt.value.slice(sentText.length).trimStart() : prompt.value
  const restFiles = files.value.filter(file => !sentFiles.includes(file))
  clearComposer()
  if (!rest && !restFiles.length) return
  prompt.value = rest
  files.value = restFiles
  expanded.value = true
  void nextTick(autosize)
}

function clearComposer() {
  void cancelEnhancement()
  enhancementResult.value = ''
  expanded.value = false
  textForNow.value = false
  prompt.value = ''
  files.value = []
  mentionQuery.value = null
  appliedMentions.value = []
  autoMention.value = undefined
}

/**
 * 语音输入（语音输入方案 5.3）：桌面点按开始、再点结束，Esc 取消；窄屏胶囊按住说话，上滑取消。
 * 语音只回填可编辑的草稿。发送由员工通过原有文字入口确认。
 */
const SHORT_PRESS_MS = 500
const CANCEL_SWIPE_PX = 56
const desktopVoice = computed(() => !pillCapable.value && (voiceActive.value || (voiceAvailable.value && !props.running)))
const holdCanceling = ref(false)
let holdStartY = 0
// 只认第一根按下的手指：第二根手指的抬起不能结束或改变这次录音。
let holdPointer: number | null = null
let holdTimer: ReturnType<typeof setTimeout> | undefined
const voiceTimer = computed(() => {
  const elapsed = formatVoiceTime(voiceElapsed.value)
  return pillCapable.value ? elapsed : `${elapsed} / ${formatVoiceTime(speech.maxDurationSeconds.value * 1000)}`
})
const holdLabel = computed(() => {
  if (voiceState.value === 'finalizing') return '识别中…'
  if (!voiceActive.value) return '按住说话'
  return holdCanceling.value ? '松开取消' : '正在说话'
})

function formatVoiceTime(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function toggleDesktopVoice() {
  if (voiceState.value === 'idle') {
    if (voice.press()) voice.connect()
    return
  }
  if (voiceState.value === 'finalizing' || voiceState.value === 'requesting_mic') return
  if (voice.heldMs() < SHORT_PRESS_MS) voice.cancel()
  else voice.release()
}

function onHoldDown(event: PointerEvent) {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  if (holdPointer !== null) return
  holdCanceling.value = false
  const target = event.currentTarget as HTMLElement | null
  if (!voice.press()) return
  // 手指移出按钮仍算按住；拿不到指针捕获（已抬起等）时照常继续。
  holdPointer = event.pointerId
  try { target?.setPointerCapture?.(event.pointerId) } catch { /* 无需捕获 */ }
  holdStartY = event.clientY
  holdTimer = setTimeout(() => voice.connect(), SHORT_PRESS_MS)
}

function onHoldMove(event: PointerEvent) {
  if (event.pointerId !== holdPointer) return
  if (voiceActive.value && voiceState.value !== 'finalizing') holdCanceling.value = holdStartY - event.clientY > CANCEL_SWIPE_PX
}

function onHoldUp(event: PointerEvent) {
  if (event.pointerId !== holdPointer) return
  holdPointer = null
  if (holdTimer) clearTimeout(holdTimer)
  holdTimer = undefined
  if (!voiceActive.value || voiceState.value === 'finalizing') return
  const canceling = holdCanceling.value
  holdCanceling.value = false
  if (voice.heldMs() < SHORT_PRESS_MS) {
    voice.cancel()
    ElMessage.warning('说话时间太短')
  } else if (canceling) {
    voice.cancel()
  } else {
    voice.release()
  }
}

function onHoldCancel(event?: PointerEvent) {
  if (event && event.pointerId !== holdPointer) return
  holdPointer = null
  if (holdTimer) clearTimeout(holdTimer)
  holdTimer = undefined
  holdCanceling.value = false
  if (voiceState.value !== 'finalizing') voice.cancel()
}

function applyVoiceResult(result: { text: string }) {
  if (!result.text.trim()) return
  const draft = prompt.value.trimEnd()
  prompt.value = draft ? `${draft} ${result.text}` : result.text
  // 窄屏语音模式看不到输入框：本次改用文字并展开，让员工确认后发送。
  if (voiceMode.value) textForNow.value = true
  expanded.value = true
  void nextTick(autosize)
  ElMessage.success(draft ? '已追加到输入框' : '已填入输入框')
}

function onVoiceKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && voiceActive.value && voiceState.value !== 'finalizing') {
    event.preventDefault()
    voice.cancel()
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') onHoldCancel()
}

watch(() => props.running, running => { if (running && voiceActive.value) voice.cancel() })
// 管理员关掉语音（配置刷新为不可用）时取消正在进行的录音。
watch(voiceAvailable, available => { if (!available && voiceActive.value) onHoldCancel() })
watch(voiceAvailable, available => { if (available) void voice.prepare() }, { immediate: true })
onMounted(() => {
  void speech.refresh()
  window.addEventListener('keydown', onVoiceKeydown)
  document.addEventListener('visibilitychange', onVisibilityChange)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onVoiceKeydown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (holdTimer) clearTimeout(holdTimer)
})

function onKeydown(event: KeyboardEvent) {
  // Esc 关闭整个浮层（含「没有匹配的 Agent」空态），不只挂在有候选的分支。
  if (mentionPanelOpen.value && event.key === 'Escape') {
    event.preventDefault()
    mentionQuery.value = null
    return
  }
  if (mentionOpen.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!filteredMentions.value.length) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      mentionIndex.value = (mentionIndex.value + delta + filteredMentions.value.length) % filteredMentions.value.length
      return
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.isComposing)) {
      event.preventDefault()
      const option = filteredMentions.value[mentionIndex.value] ?? filteredMentions.value[0]
      if (option) applyMention(option)
      return
    }
  }
  if (prediction.handleKey(event) || composing.value) return
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  if (props.running) return
  event.preventDefault()
  submit()
}

/** Esc 在按下时关闭浮层，松开时不能再按光标位置把它打开。 */
function onKeyup(event: KeyboardEvent) {
  if (event.key === 'Escape') prediction.syncCaret()
  else onCaretChange()
}

function performPrimaryAction() {
  if (showStop.value) {
    if (!props.stopping) emit('stop')
    return
  }
  submit()
}

onBeforeUnmount(() => {
  enhancementRevision++
  enhancementAbort?.abort()
})

/** 由页面填好草稿（2026-12 第 4 步“拆解项目”预填 @群助手）：替换输入内容，展开并聚焦到末尾，由人确认后发送。 */
function setDraft(text: string) {
  prompt.value = text
  appliedMentions.value = []
  autoMention.value = undefined
  expandComposer()
  void nextTick(() => {
    const input = inputRef.value
    if (input) input.setSelectionRange(text.length, text.length)
  })
}

/** 回复时自动写在开头的 `@名称 `；员工改动过就不再认作自动内容。 */
const autoMention = ref<string>()
/**
 * 群聊“回复”（GC-S2）：在开头写上被回复的人或 Agent，换一条回复或取消引用时换掉或去掉，员工写的内容保留。
 * 内容里已经 @ 了同一个对象时不再重复写。
 */
function setAutoMention(option: { id: string; name: string } | undefined) {
  const removed = autoMention.value && prompt.value.startsWith(autoMention.value) ? autoMention.value.length : 0
  const body = prompt.value.slice(removed)
  const kept = appliedMentions.value.flatMap(item => item.start < removed ? [] : [{ ...item, start: item.start - removed }])
  appliedMentions.value = kept
  const present = option && locateMentions(body).resolved.some(item => item.id === option.id)
  const prefix = option && !present ? `@${option.name} ` : ''
  prompt.value = prefix + body
  appliedMentions.value = [
    ...(option && prefix ? [{ id: option.id, name: option.name, start: 0 }] : []),
    ...kept.map(item => ({ ...item, start: item.start + prefix.length })),
  ]
  autoMention.value = prefix || undefined
  mentionQuery.value = null
  expandComposer()
  void nextTick(() => {
    const end = prompt.value.length
    inputRef.value?.setSelectionRange(end, end)
  })
}

/** 当前内容 @ 到的 Agent 成员；@ 了两个时已禁止发送。 */
const mentionedAgentId = computed<string | undefined>(() => agentMentions.value.values().next().value)

defineExpose({
  setDraft,
  setAutoMention,
  tooManyAgents,
  mentionedAgentId,
  getPrompt: () => prompt.value,
  setPrompt: (value: string) => { prompt.value = value },
})
</script>

<template>
  <section
    class="composer"
    :class="{ 'composer--compact': compact, 'composer--dragging': isDragging, 'composer--pill': collapsed, 'composer--voice': voiceMode, 'composer--running': showStop }"
    @dragenter.prevent="isDragging = true"
    @dragover.prevent="isDragging = true"
    @dragleave.prevent="isDragging = false"
    @drop.prevent="onDrop"
  >
    <div v-if="isDragging" class="composer__drop-hint">
      <el-icon><Files /></el-icon>
      松开即可添加文件
    </div>

    <p v-if="mentionHint" class="composer__mention-hint" role="alert" data-testid="composer-mention-hint">{{ mentionHint }}</p>

    <!-- 录音浮层：只有声波、时长和实时文字。 -->
    <div v-if="voiceActive" class="composer__voice-overlay" :class="{ 'composer__voice-overlay--canceling': holdCanceling }" data-testid="voice-overlay">
      <div class="composer__voice-meter">
        <span class="composer__voice-wave" aria-hidden="true"><span v-for="bar in 5" :key="bar" /></span>
        <span class="composer__voice-timer">{{ voiceTimer }}</span>
      </div>
      <p class="composer__voice-transcript" aria-live="polite">{{ voiceCommitted }}<span class="composer__voice-partial">{{ voicePartial }}</span></p>
    </div>

    <div class="composer__surface">
      <div v-if="files.length" class="composer__files" aria-label="已选择文件">
        <span v-for="file in files" :key="`${file.name}:${file.size}:${file.lastModified}`" class="file-chip">
          <el-icon><Paperclip /></el-icon>
          <span>{{ file.name }}</span>
          <button type="button" :aria-label="`移除 ${file.name}`" @click="removeFile(file)">
            <el-icon><Close /></el-icon>
          </button>
        </span>
      </div>

      <div v-if="selectedSkillName" class="composer__skill-reference" aria-label="已选择 Skill">
        <span>@{{ selectedSkillName }}</span>
        <button type="button" aria-label="移除已选择 Skill" @click="emit('clear-skill')">
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <!-- 调用方附加的输入上方内容（如对话中添加的知识库标签）。 -->
      <slot v-if="!collapsed" name="attachments" />

      <button v-if="collapsed" class="composer__pill-label" :class="{ 'composer__pill-label--draft': prompt.trim() }" type="button" aria-label="展开对话输入" @click="expandComposer">
        {{ prompt.trim() || '发消息…' }}
      </button>

      <span v-if="showUnavailable" class="composer__prediction-status" role="status">提示词预测暂不可用</span>

      <div class="composer__editor">
        <textarea
          ref="inputRef"
          v-model="prompt"
          class="composer__input"
          :rows="inputRows"
          aria-label="对话输入"
          :aria-keyshortcuts="suggestion ? 'Tab Escape' : undefined"
          :aria-description="suggestion ? `预测：${suggestion}。按 Tab 采纳，按 Esc 忽略。` : undefined"
          @scroll="syncPreview"
          :placeholder="
            (!prompt && suggestion) || placeholder
              || (compact
                ? '继续提问，可 @ 提及 Agent 或引用对话文件…'
                : '今天想完成什么？可 @ 提及 Agent，或从左下角上传本地文件')
          "
          @keydown="onKeydown"
          @focus="prediction.focus"
          @blur="prediction.blur"
          @compositionstart="composing = true"
          @compositionend="composing = false; prediction.syncCaret()"
          @selectionchange="prediction.syncCaret"
          @select="prediction.syncCaret"
          @input="onCaretChange"
          @keyup="onKeyup"
          @click="onCaretChange"
        ></textarea>
        <div v-if="prompt && suggestion" ref="previewRef" class="composer__preview" aria-hidden="true"><span>{{ prompt }}</span><span class="composer__suffix">{{ suggestion }}</span></div>
      </div>

      <div v-if="enhancementResult" class="composer__enhance-result" role="status">
        <span>增强结果已生成</span>
        <button type="button" @click="applyEnhancement(enhancementResult)">应用到输入框</button>
        <button type="button" @click="enhancementResult = ''">忽略</button>
      </div>

      <!-- 语音模式没有展开的卡片：已选 AI 同事与不能发送的原因放在“按住说话”上方。 -->
      <div v-if="voiceMode && (selectedAgentName || blockedReason)" class="composer__voice-context">
        <span v-if="selectedAgentName" class="composer__agent-reference" aria-label="已选择 AI 同事">
          <span class="composer__agent-avatar" aria-hidden="true"><el-icon><Cpu /></el-icon></span>
          <span class="composer__agent-name">{{ selectedAgentName }}</span>
          <button type="button" aria-label="移除已选择 AI 同事" @click="emit('clear-agent')">
            <el-icon><Close /></el-icon>
          </button>
        </span>
        <p v-if="blockedReason" data-testid="composer-blocked" class="composer__blocked">{{ blockedReason }}</p>
      </div>

      <div class="composer__action-row">
        <div class="composer__leading-actions">
          <input
            ref="fileInput"
            class="composer__file-input"
            type="file"
            multiple
            accept=".pdf,.docx,.xlsx,.csv,.txt,.md"
            @change="onFileChange"
          />
          <el-dropdown v-if="canPickMyFiles" class="composer__upload" trigger="click" placement="top-start" @command="onUploadCommand">
            <button class="composer__icon-action" type="button" aria-label="添加文件" title="添加文件">
              <el-icon><Plus /></el-icon>
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="local" :icon="Upload">上传本地文件</el-dropdown-item>
                <el-dropdown-item command="mine" :icon="FolderOpened">从我的文件选择</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <button
            v-else
            class="composer__icon-action composer__upload"
            type="button"
            aria-label="上传本地文件"
            title="上传本地文件"
            @click="openFilePicker"
          >
            <el-icon><Plus /></el-icon>
          </button>
          <!-- 调用方附加的左侧操作（如“添加知识库”）。 -->
          <slot name="leading-actions" />
          <button v-if="enhancementUndo" class="composer__undo-enhance" type="button" @click="undoEnhancement">撤销增强</button>
          <span v-if="selectedAgentName && !voiceMode" class="composer__agent-reference" aria-label="已选择 AI 同事">
            <span class="composer__agent-avatar" aria-hidden="true"><el-icon><Cpu /></el-icon></span>
            <span class="composer__agent-name">{{ selectedAgentName }}</span>
            <button type="button" aria-label="移除已选择 AI 同事" @click="emit('clear-agent')">
              <el-icon><Close /></el-icon>
            </button>
          </span>
          <span v-if="files.length" class="composer__file-count">{{ files.length }} 个文件</span>
        </div>

        <!-- 语音模式：整条胶囊按住说话（录音在 PR 4 接入）。 -->
        <button
          v-if="voiceMode"
          class="composer__hold"
          :class="{ 'composer__hold--active': voiceActive && voiceState !== 'finalizing', 'composer__hold--canceling': holdCanceling }"
          type="button"
          aria-label="按住说话"
          @pointerdown="onHoldDown"
          @pointermove="onHoldMove"
          @pointerup="onHoldUp"
          @pointercancel="onHoldCancel"
          @contextmenu.prevent
        >{{ holdLabel }}</button>

        <p v-if="blockedReason && !voiceMode" data-testid="composer-blocked" class="composer__blocked">
          {{ blockedReason }}
        </p>

        <div class="composer__trailing-actions" :class="{ 'composer__trailing-actions--switch': modeSwitchable }">
          <button
            v-if="modeSwitchable"
            class="composer__icon-action composer__mode-toggle"
            type="button"
            :aria-label="voiceMode ? '切换到文字输入' : '切换到语音输入'"
            :title="voiceMode ? '切换到文字输入' : '切换到语音输入'"
            @click="toggleInputMode"
          >
            <svg v-if="voiceMode" width="26" height="26" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><circle cx="14" cy="14" r="11.5" /><rect x="8.5" y="10" width="11" height="8" rx="1.6" /><path d="M11 12.6h.01M14 12.6h.01M17 12.6h.01M11.5 15.6h5" stroke-linecap="round" /></svg>
            <svg v-else width="26" height="26" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><circle cx="14" cy="14" r="11.5" /><circle cx="10.2" cy="14" r="1.4" fill="currentColor" stroke="none" /><path d="M13.5 11.4a3.8 3.8 0 0 1 0 5.2M16.4 9.3a6.8 6.8 0 0 1 0 9.4" stroke-linecap="round" /></svg>
          </button>
          <button
            v-if="pillCapable && !mustStayOpen && !voiceMode"
            class="composer__icon-action composer__collapse"
            type="button"
            aria-label="收起输入框"
            @click="collapseComposer"
          >
            <el-icon><ArrowDown /></el-icon>
          </button>
          <button
            v-if="desktopVoice"
            class="composer__icon-action composer__mic"
            :class="{ 'composer__mic--active': voiceActive }"
            type="button"
            :aria-label="voiceActive ? '结束语音输入' : '语音输入'"
            :title="voiceActive ? '结束语音输入' : '语音输入'"
            :disabled="voiceState === 'finalizing' || voiceState === 'requesting_mic'"
            @click="toggleDesktopVoice"
          >
            <el-icon v-if="voiceState === 'finalizing'" class="is-loading"><Loading /></el-icon>
            <svg v-else-if="voiceActive" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3" /></svg>
            <svg v-else width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0 0 14 0" /><path d="M12 19v3" /></svg>
          </button>
          <button
            v-if="promptEnhancementEnabled"
            class="composer__icon-action composer__enhance"
            :class="{ 'composer__enhance--active': enhancing }"
            type="button"
            :aria-label="enhancing ? '取消增强' : '增强提问'"
            :title="enhancing ? '取消增强' : '增强提问'"
            :disabled="!enhancing && !prompt.trim()"
            @click="enhancePrompt"
          >
            <el-icon :class="{ 'is-loading': enhancing }"><MagicStick /></el-icon>
          </button>
          <button
            v-if="!voiceMode || showStop"
            class="composer__send"
            :class="{ 'composer__send--stop': showStop }"
            type="button"
            :aria-label="showStop ? (stopping ? '正在停止本轮执行' : '停止本轮执行') : '发送消息'"
            :title="showStop ? (stopping ? '正在停止' : '停止本轮执行') : '发送消息'"
            :aria-busy="showStop ? stopping : submitting"
            :disabled="showStop ? stopping : !canSubmit"
            @click="performPrimaryAction"
          >
            <el-icon :class="{ 'is-loading': submitting || (showStop && stopping) }">
              <Loading v-if="submitting || (showStop && stopping)" />
              <VideoPause v-else-if="showStop" />
              <ArrowUp v-else />
            </el-icon>
          </button>
        </div>
      </div>
    </div>

    <div v-if="!compact" class="composer__context-bar">
      <div class="composer__context-controls">
        <span
          v-if="showWorkspaceContext && workspaceLocked"
          class="context-control context-control--locked"
          aria-label="当前工作空间"
        >
          <el-icon><FolderOpened /></el-icon>
          <span>{{ workspaceLabel }}</span>
          <el-icon class="composer__chevron"><Lock /></el-icon>
        </span>
        <el-dropdown v-else-if="showWorkspaceContext" trigger="click" @command="onWorkspaceCommand">
          <button class="context-control" type="button" aria-label="选择工作空间">
            <el-icon><FolderOpened /></el-icon>
            <span>{{ workspaceLabel }}</span>
            <el-icon class="composer__chevron"><ArrowDown /></el-icon>
          </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item
                v-for="workspace in workspaces"
                :key="workspace.id"
                :command="workspace.id"
              >
                {{ workspace.name }}{{ workspace.type === 'personal' ? '（个人）' : '' }}
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
      <span class="composer__trust-note">
        <el-icon><Lock /></el-icon>
        {{ showWorkspaceContext ? '按企业身份和工作空间权限执行' : '按当前企业身份与资源权限执行' }}
      </span>
    </div>

    <!--
      @Agent 提及浮层：Devin 风格弹出面板，悬浮在输入框上方（surface 的
      overflow:hidden 会裁剪，故挂在 .composer 根下）。键盘 ↑↓ 选择、
      Enter/Tab 确认、Esc 关闭，鼠标 mousedown 选择避免 blur 抢焦点。
    -->
    <div
      v-if="mentionPanelOpen"
      class="composer__mentions"
      role="listbox"
      :aria-label="hasMemberMentions ? '提及 Agent 或同事' : '提及 Agent'"
      data-testid="mention-options"
    >
      <template v-if="mentionOpen">
        <button
          v-for="(option, index) in filteredMentions"
          :key="option.id"
          type="button"
          role="option"
          class="composer__mention-option"
          :class="{ 'composer__mention-option--active': index === mentionIndex }"
          :aria-selected="index === mentionIndex"
          @mousedown.prevent="applyMention(option)"
        >
          <span class="composer__mention-icon" :class="{ 'composer__mention-icon--member': option.kind === 'member' }">
            <el-icon><User v-if="option.kind === 'member'" /><Cpu v-else /></el-icon>
          </span>
          <span class="composer__mention-name">{{ option.name }}</span>
          <span class="composer__mention-kind">{{ option.kind === 'member' ? '同事' : 'Agent' }}</span>
        </button>
        <div v-if="blockedMentions.length" class="composer__mention-blocked" role="group" :aria-label="ONE_AGENT_HINT">
          <p aria-hidden="true">{{ ONE_AGENT_HINT }}</p>
          <button
            v-for="option in blockedMentions"
            :key="option.id"
            type="button"
            role="option"
            tabindex="-1"
            class="composer__mention-option"
            aria-disabled="true"
            aria-selected="false"
            @mousedown.prevent
          >
            <span class="composer__mention-icon"><el-icon><Cpu /></el-icon></span>
            <span class="composer__mention-name">{{ option.name }}</span>
            <span class="composer__mention-kind">Agent</span>
          </button>
        </div>
      </template>
      <p v-else class="composer__mention-empty">{{ hasMemberMentions ? '没有匹配的 Agent 或同事' : '没有匹配的 Agent' }}</p>
    </div>
  </section>
</template>

<style scoped>
.composer {
  position: relative;
  width: 100%;
  border-radius: 17px;
  transition: box-shadow 160ms ease;
}

.composer__mention-hint {
  margin: 0 0 8px;
  color: var(--dsh-color-warning, #b54708);
  font-size: var(--dsh-font-size-caption);
}

.composer__surface {
  overflow: hidden;
  border: 1px solid #dedfdd;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 10px 30px rgb(24 25 24 / 6%);
  transition: border-color 160ms ease, box-shadow 160ms ease;
}

/* @Agent 提及浮层：悬浮在输入框上方的弹出面板（见模板注释）。 */
.composer__mentions {
  position: absolute;
  z-index: 6;
  bottom: calc(100% + 8px);
  left: 0;
  display: flex;
  width: min(300px, calc(100% - 16px));
  max-height: 264px;
  flex-direction: column;
  padding: 6px;
  overflow-y: auto;
  border: 1px solid #e4e6e3;
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 14px 38px rgb(24 25 24 / 14%), 0 2px 8px rgb(24 25 24 / 6%);
}

.composer__mention-option {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 9px;
  border: 0;
  border-radius: 9px;
  color: #2c302c;
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
  text-align: left;
}

.composer__mention-option:hover,
.composer__mention-option--active {
  color: #175e4d;
  background: #f0f7f4;
}

.composer__mention-icon {
  display: grid;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 8px;
  color: #176750;
  background: #e8f5f0;
  font-size: var(--dsh-font-size-caption);
}

.composer__mention-icon--member {
  color: #3d5a99;
  background: #ebf0fa;
}

.composer__mention-name {
  overflow: hidden;
  min-width: 0;
  flex: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer__mention-kind {
  flex: 0 0 auto;
  color: #a4aaa5;
  font-size: var(--dsh-font-size-micro);
}

.composer__mention-blocked {
  display: flex;
  flex-direction: column;
}

.composer__mention-blocked > p {
  margin: 0;
  padding: 8px 9px 4px;
  color: #6c736d;
  font-size: var(--dsh-font-size-badge);
}

.composer__mention-option[aria-disabled='true'] {
  color: #2c302c;
  background: transparent;
  cursor: default;
  opacity: 0.4;
}

.composer__mention-empty {
  margin: 0;
  padding: 9px 11px;
  color: #969a96;
  font-size: var(--dsh-font-size-micro);
}

.composer:focus-within .composer__surface {
  border-color: #b8bbb7;
  box-shadow: 0 0 0 3px rgb(55 92 79 / 5%), 0 12px 34px rgb(24 25 24 / 7%);
}

.composer--compact .composer__surface {
  border-radius: 12px;
  box-shadow: none;
}

.composer--dragging .composer__surface {
  border-color: #4ba98c;
  box-shadow: 0 0 0 4px rgb(75 169 140 / 10%);
}

.composer__drop-hint {
  position: absolute;
  z-index: 4;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border-radius: 16px;
  color: #18715a;
  background: rgb(244 250 248 / 96%);
  font-size: var(--dsh-font-size-subheading);
  font-weight: 650;
}

.composer__input {
  display: block;
  width: 100%;
  min-height: 116px;
  padding: 18px 17px 8px;
  resize: none;
  border: 0;
  outline: 0;
  color: #222522;
  background: transparent;
  font-size: var(--dsh-font-size-body);
  line-height: 1.7;
}

.composer--compact .composer__input {
  min-height: 72px;
  padding: 15px 15px 7px;
}

.composer__editor {
  position: relative;
}

.composer__preview {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  color: transparent;
}

.composer__input::placeholder,
.composer__suffix {
  opacity: 1;
  color: #969a96;
}

.composer__files {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  padding: 13px 13px 0;
}

.composer__files + .composer__editor .composer__input {
  padding-top: 8px;
}

.composer--compact .composer__files {
  padding: 11px 11px 0;
}

.composer--compact .composer__files + .composer__editor .composer__input {
  padding-top: 7px;
}

.composer__skill-reference {
  display: inline-flex;
  align-items: center;
  max-width: calc(100% - 26px);
  gap: 5px;
  margin: 12px 13px 0;
  padding: 5px 6px 5px 11px;
  border: 1px solid #c9e6d9;
  border-radius: 999px;
  color: #23644f;
  background: #f0faf5;
  font-size: var(--dsh-font-size-caption);
  line-height: 1.35;
}

.composer__skill-reference > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer__skill-reference button {
  display: grid;
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 50%;
  color: #5f8b7b;
  background: transparent;
  cursor: pointer;
}

.composer__skill-reference button:hover {
  color: #23644f;
  background: #d9efe5;
}

.composer__skill-reference + .composer__editor .composer__input {
  padding-top: 8px;
}

.composer--compact .composer__skill-reference {
  margin: 10px 11px 0;
}

.file-chip {
  display: inline-flex;
  align-items: center;
  max-width: 280px;
  min-height: 29px;
  gap: 6px;
  padding: 3px 5px 3px 8px;
  border: 1px solid #dedfdd;
  border-radius: 7px;
  color: #4e554f;
  background: #f7f8f6;
  font-size: var(--dsh-font-size-caption);
}

.file-chip > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-chip button {
  display: grid;
  width: 20px;
  height: 20px;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 5px;
  color: #818681;
  background: transparent;
  cursor: pointer;
}

.file-chip button:hover {
  color: #a6313e;
  background: #ffedef;
}

.composer__action-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 50px;
  gap: 12px;
  padding: 7px 10px 10px 11px;
}

.composer__leading-actions,
.composer__trailing-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.composer__leading-actions { min-width: 0; }

.composer__agent-reference {
  display: inline-flex;
  min-width: 0;
  max-width: min(260px, 46vw);
  align-items: center;
  gap: 7px;
  margin-left: 4px;
  padding: 4px 6px 4px 5px;
  border: 1px solid #dedfdd;
  border-radius: 9px;
  color: #4a4d4a;
  background: #fafafa;
  font-size: var(--dsh-font-size-caption);
  font-weight: 620;
}

.composer__agent-avatar {
  display: grid;
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 50%;
  color: #17674f;
  background: #ddf2e8;
}

.composer__agent-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer__agent-reference button {
  display: grid;
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 50%;
  color: #8a8d8a;
  background: transparent;
  cursor: pointer;
}

.composer__agent-reference button:hover { color: #a6313e; background: #ffedef; }

.composer__file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.composer__icon-action,
.composer__send,
.context-control {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  color: #4f544f;
  background: transparent;
  cursor: pointer;
}

.composer__icon-action {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  font-size: var(--dsh-font-size-section);
}

.composer__icon-action:hover,
.context-control:hover {
  color: #202320;
  background: #f0f1ef;
}

.composer__file-count,
.composer__shortcut-hint {
  margin-left: 3px;
  color: #858a85;
  font-size: var(--dsh-font-size-badge);
}

.composer__chevron {
  font-size: var(--dsh-font-size-badge);
}

.composer__enhance {
  color: #5f6b57;
}

.composer__enhance--active {
  color: #8a5a1f;
  background: #fff7e8;
}

.composer__undo-enhance {
  padding: 2px 6px;
  border: 0;
  border-radius: 6px;
  color: #6b6f6b;
  background: #f3f3f1;
  cursor: pointer;
  font-size: var(--dsh-font-size-micro);
}

.composer__prediction-status {
  display: block;
  margin: 8px 15px 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.composer__enhance-result {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 2px;
  padding: 7px 10px;
  border: 1px solid #eadfca;
  border-radius: 8px;
  color: #6b5736;
  background: #fffaf0;
  font-size: var(--dsh-font-size-caption);
}

.composer__enhance-result button {
  border: 0;
  color: #8a5a1f;
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
  text-decoration: underline;
}
.composer__send {
  width: 33px;
  height: 33px;
  margin-left: 2px;
  border-radius: 50%;
  color: #fff;
  background: #242724;
  font-size: var(--dsh-font-size-section);
  transition: transform 140ms ease, background 140ms ease;
}

.composer__mic--active {
  color: #fff;
  background: #176750;
}

.composer__mic--active:hover {
  color: #fff;
  background: #12543f;
}

.composer__voice-overlay {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid #c9e6d9;
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 8px 24px rgb(0 0 0 / 10%);
}

.composer__voice-overlay--canceling {
  border-color: #f5c2c7;
  background: #fff5f6;
}

.composer__voice-meter {
  display: flex;
  align-items: center;
  gap: 10px;
}

.composer__voice-wave {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
}

.composer__voice-wave > span {
  width: 3px;
  height: 6px;
  border-radius: 99px;
  background: #176750;
  animation: composer-voice-wave 0.9s ease-in-out infinite;
}

.composer__voice-wave > span:nth-child(2) { animation-delay: 0.12s; }
.composer__voice-wave > span:nth-child(3) { animation-delay: 0.24s; }
.composer__voice-wave > span:nth-child(4) { animation-delay: 0.36s; }
.composer__voice-wave > span:nth-child(5) { animation-delay: 0.48s; }

.composer__voice-overlay--canceling .composer__voice-wave > span {
  height: 5px;
  background: #b42318;
  animation-play-state: paused;
}

@keyframes composer-voice-wave {
  0%, 100% { height: 5px; }
  50% { height: 17px; }
}

.composer__voice-timer {
  color: #176750;
  font-size: var(--dsh-font-size-badge);
  font-variant-numeric: tabular-nums;
  font-weight: 650;
}

.composer__voice-overlay--canceling .composer__voice-timer {
  color: #b42318;
}

.composer__voice-transcript {
  min-height: 22px;
  margin: 0;
  color: #222522;
  line-height: 1.55;
}

.composer__voice-partial {
  color: #6c736d;
}

@media (prefers-reduced-motion: reduce) {
  .composer__voice-wave > span { animation: none; }
}

.composer__blocked {
  margin: 6px 0 0;
  color: var(--dsh-color-warning, #b88230);
  font-size: var(--dsh-font-size-badge);
}

.composer__send:not(:disabled):hover {
  transform: translateY(-1px);
  background: #0f5f4c;
}

.composer__send--stop {
  background: #a63d48;
}

.composer__send--stop:not(:disabled):hover {
  background: #8f2f3a;
}

.composer__send:disabled {
  color: #f7f7f6;
  background: #b7bab7;
  cursor: not-allowed;
}

.composer__context-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 38px;
  gap: 14px;
  margin: -2px 1px 0;
  padding: 5px 11px 4px;
  border-radius: 0 0 15px 15px;
  color: #777c77;
  background: #f4f5f3;
}

.composer__context-controls {
  display: flex;
  min-width: 0;
  align-items: center;
}

.context-control {
  min-width: 0;
  min-height: 28px;
  gap: 6px;
  padding: 0 7px;
  border-radius: 7px;
  color: #747974;
  font-size: var(--dsh-font-size-badge);
}

.context-control span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.context-control--locked {
  color: #315f52;
  background: #eaf5f1;
  cursor: default;
}

.context-control--locked:hover {
  color: #315f52;
  background: #eaf5f1;
}

.composer__trust-note {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  color: #8b8f8b;
  font-size: var(--dsh-font-size-micro);
}

@media (max-width: 640px) {
  .composer__input {
    min-height: 104px;
  }

  .composer__context-bar {
    align-items: flex-start;
    flex-direction: column;
    gap: 2px;
    padding: 7px 8px;
  }

  .composer__context-controls {
    width: 100%;
  }

  .composer__context-controls > * {
    min-width: 0;
  }

  .context-control {
    max-width: 160px;
  }

  .composer__trust-note {
    margin-left: 7px;
  }

  .composer__shortcut-hint {
    display: none;
  }
}

/* 窄屏（与协作模式底部标签栏同一断点）：对话中的输入框为胶囊，宽屏不受影响。 */
@media (max-width: 820px) {
  /* 对话中的输入框（compact）是胶囊卡片：大圆角、无描边、浮起阴影。 */
  .composer--compact .composer__surface {
    border: 0;
    border-radius: 24px;
    box-shadow: 0 6px 24px rgb(0 0 0 / 7%), 0 1px 3px rgb(0 0 0 / 5%);
  }

  .composer--compact:focus-within .composer__surface {
    box-shadow: 0 6px 24px rgb(0 0 0 / 9%), 0 1px 3px rgb(0 0 0 / 6%);
  }

  /* 收起：一行胶囊，只留草稿 /“发消息…”与上传本地文件；执行中再留停止按钮。 */
  .composer--pill .composer__surface {
    display: flex;
    align-items: center;
    min-height: 56px;
    padding: 0 6px 0 4px;
    border-radius: 28px;
  }

  .composer--pill .composer__editor,
  .composer--pill .composer__leading-actions > :not(.composer__upload),
  .composer--pill .composer__blocked,
  .composer--pill .composer__collapse {
    display: none;
  }

  .composer--pill:not(.composer--running) .composer__trailing-actions:not(.composer__trailing-actions--switch) {
    display: none;
  }

  /* 收起且未执行时右侧只留模式切换（语音可用时）。 */
  .composer--pill:not(.composer--running) .composer__trailing-actions--switch > :not(.composer__mode-toggle) {
    display: none;
  }

  /* 语音模式：一行胶囊，整条“按住说话”，右侧上传本地文件与切回文字。 */
  .composer--voice .composer__surface {
    border-radius: 28px;
  }

  .composer--voice .composer__editor,
  .composer--voice .composer__leading-actions > :not(.composer__upload) {
    display: none;
  }

  .composer__voice-context {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    padding: 10px 14px 0;
  }

  .composer__voice-context .composer__blocked {
    margin: 0;
  }

  .composer--compact.composer--voice .composer__action-row {
    min-height: 56px;
    gap: 0;
    padding: 6px 6px 6px 4px;
  }

  .composer--voice .composer__icon-action,
  .composer--pill .composer__mode-toggle {
    width: 44px;
    height: 44px;
    border-radius: 50%;
  }

  .composer__mode-toggle {
    color: #3c403c;
  }

  /* 与文字模式的收起胶囊一致：左侧整条按住说话，右侧上传与切换。 */
  .composer__hold {
    order: -1;
    height: 44px;
    flex: 1;
    min-width: 0;
    border: 0;
    border-radius: 22px;
    color: #222522;
    background: transparent;
    font-size: var(--dsh-font-size-subheading);
    font-weight: 600;
    user-select: none;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
  }

  .composer__hold {
    touch-action: none;
    transition: background 120ms ease, color 120ms ease;
  }

  .composer__hold--active {
    color: #fff;
    background: #176750;
  }

  .composer__hold--canceling {
    color: #fff;
    background: #b42318;
  }

  .composer--pill .composer__action-row {
    min-height: 0;
    padding: 0;
  }

  .composer--pill .composer__icon-action {
    width: 44px;
    height: 44px;
    border-radius: 50%;
  }

  .composer__pill-label {
    overflow: hidden;
    min-width: 0;
    height: 44px;
    flex: 1;
    padding: 0 14px;
    border: 0;
    color: #969a96;
    background: transparent;
    cursor: text;
    font-size: var(--dsh-font-size-subheading);
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .composer__pill-label--draft {
    color: #222522;
  }

  .composer--compact .composer__send {
    width: 40px;
    height: 40px;
  }

  /* 展开后：输入一行起步，随内容增高到约三分之一屏后框内滚动；操作行收紧。 */
  .composer--compact .composer__input {
    min-height: 44px;
    max-height: 35vh;
    overflow-y: auto;
    padding: 14px 16px 2px;
    line-height: 1.5;
  }

  .composer--compact .composer__action-row {
    min-height: 40px;
    gap: 6px;
    padding: 2px 6px 6px 7px;
  }
}
</style>
