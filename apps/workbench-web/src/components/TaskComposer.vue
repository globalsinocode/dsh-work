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
  Microphone,
  Paperclip,
  Plus,
  Search,
  User,
  VideoPause,
} from '@element-plus/icons-vue'

import { useMediaQuery } from '@/composables/useMediaQuery'

const props = withDefaults(
  defineProps<{
    initialPrompt?: string
    initialWorkspaceId?: string
    initialWorkspaceName?: string
    workspaces?: Array<{ id: string; name: string; type: 'personal' | 'team' }>
    workspaceLocked?: boolean
    showWorkspaceContext?: boolean
    compact?: boolean
    submitting?: boolean
    running?: boolean
    stopping?: boolean
    selectedSkillName?: string
    selectedAgentName?: string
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
    /** 是否显示“增强提问”（功能规则第 2.5 节）；默认关闭，仅个人入口显式传 true。 */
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
    selectedSkillName: '',
    selectedAgentName: '',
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
  'open-files': []
}>()

const prompt = ref(props.initialPrompt)
const workspaceId = ref(props.initialWorkspaceId)
const files = ref<File[]>([])
const fileInput = ref<HTMLInputElement>()
const inputRef = ref<HTMLTextAreaElement>()
const isDragging = ref(false)

// 语音输入（功能规则第 2.5 节）：浏览器只录音，平台托管 ASR，文字回填输入框，不自动发送。
interface VoiceStatus { enabled: boolean; maxSeconds: number; maxBytes: number; supportedFormats: string[] }
const voiceStatus = ref<VoiceStatus | null>(null)
const voiceRecording = ref(false)
const voiceTranscribing = ref(false)
const voiceSeconds = ref(0)
let voiceRecorder: MediaRecorder | undefined
let voiceStream: MediaStream | undefined
let voiceChunks: Blob[] = []
let voiceTimer: ReturnType<typeof setInterval> | undefined
let voiceOperation = 0
let voiceInsertAt = 0
let voicePromptSnapshot = ''
let voiceDiscard = false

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
// 录音、转写、增强进行中或有增强结果时也保持展开：收起会把录音按钮、计时器和结果藏起来（下游同步评审）。
const mustStayOpen = computed(() => files.value.length > 0 || !!props.selectedSkillName || props.pinExpanded || !!props.blockedReason
  || props.running || voiceRecording.value || voiceTranscribing.value || enhancing.value || !!enhancementResult.value)
const collapsed = computed(() => pillCapable.value && !expanded.value && !mustStayOpen.value)
// 添加了文件或选中 Skill 即视为展开：之后移除它们时，正在输入的卡片不会突然收起。
watch(mustStayOpen, open => { if (open) expanded.value = true }, { immediate: true })

function expandComposer() {
  expanded.value = true
  void nextTick(() => {
    autosize()
    inputRef.value?.focus()
  })
}

function collapseComposer() {
  expanded.value = false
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
const appliedMentions = ref<Array<{ id: string; name: string; start: number }>>([])

const filteredMentions = computed(() => {
  const query = mentionQuery.value
  if (query === null) return []
  const normalized = query.toLowerCase()
  return props.mentionOptions.filter(option => option.name.toLowerCase().includes(normalized)).slice(0, 8)
})
const mentionOpen = computed(() => mentionQuery.value !== null && filteredMentions.value.length > 0)
/** 浮层面板本身只要有 `@` 片段就打开（含空态提示）；键盘导航仍按 mentionOpen 收敛。 */
const mentionPanelOpen = computed(() => mentionQuery.value !== null && props.mentionOptions.length > 0)

watch(filteredMentions, () => { mentionIndex.value = 0 })
const hasMemberMentions = computed(() => props.mentionOptions.some(option => option.kind === 'member'))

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
  mentionStart.value = -1
}

const MENTION_BOUNDARY = String.raw`[\s,，。！？!?；;：:]`
/** `@` 左侧若是单词字符/`.`/`@`/`-`，说明它嵌在邮箱、句柄等 token 内部，不算提及起点。 */
const MENTION_LEFT_TOKEN = /[\w.@-]/

function findMentionPositions(text: string, name: string) {
  const pattern = new RegExp(`@${escapeRegExp(name)}(?=$|${MENTION_BOUNDARY})`, 'g')
  const positions: number[] = []
  for (const match of text.matchAll(pattern)) {
    const pos = match.index ?? 0
    if (pos > 0 && MENTION_LEFT_TOKEN.test(text.charAt(pos - 1))) continue
    positions.push(pos)
  }
  return positions
}

function resolveMentions(text: string) {
  // `@名称` 后必须紧跟空白/中英文标点或结尾，避免「@助手汇总」误命中「@助手」；
  // `@` 左侧不能紧跟单词字符，避免 `user@example.com` / `@@助手` 误判。
  const resolved: Array<{ id: string; pos: number }> = []
  const retained: typeof appliedMentions.value = []
  const claimedPositions = new Set<number>()
  for (const applied of appliedMentions.value) {
    const option = props.mentionOptions.find(item => item.id === applied.id)
    if (!option || option.name !== applied.name) continue
    const positions = findMentionPositions(text, applied.name)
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
    resolved.push({ id: applied.id, pos })
    retained.push({ ...applied, start: pos })
    claimedPositions.add(pos)
  }
  appliedMentions.value = retained
  // 兜底扫描只用于未登记的提及；同名成员重名时按 mentionOptions 顺序取首个，
  // 下拉选择的提及已通过上面的位置回放/唯一位置跟随消歧到用户实际点击的成员。
  for (const option of props.mentionOptions) {
    for (const pos of findMentionPositions(text, option.name)) {
      if (claimedPositions.has(pos)) continue
      resolved.push({ id: option.id, pos })
      claimedPositions.add(pos)
    }
  }
  return [...new Set(resolved.sort((a, b) => a.pos - b.pos).map(item => item.id))]
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const canSubmit = computed(() => (
  prompt.value.trim().length > 0
  && !props.submitting
  && !props.running
  && !props.blockedReason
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
    if (files.value.length >= 5) {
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

function insertReference(reference: string) {
  const spacer = prompt.value && !prompt.value.endsWith(' ') ? ' ' : ''
  prompt.value = `${prompt.value}${spacer}${reference} `
  void nextTick(() => inputRef.value?.focus())
}

function onAddCommand(command: string | number | object) {
  const value = String(command)
  if (value !== 'upload' && collapsed.value) expandComposer()
  if (value === 'upload') openFilePicker()
  if (value === 'workspace-file') {
    if (props.showWorkspaceContext) insertReference('@工作空间文件')
    else emit('open-files')
  }
  if (value === 'enterprise-data') insertReference('@企业数据')
}

function onWorkspaceCommand(command: string | number | object) {
  workspaceId.value = String(command)
}

async function loadVoiceStatus() {
  try {
    const response = await fetch('/api/workbench/v1/speech-transcription/status', { credentials: 'include' })
    if (!response.ok) return
    const payload = await response.json() as { data?: VoiceStatus }
    if (payload.data) voiceStatus.value = payload.data
  } catch {
    voiceStatus.value = null
  }
}

function showVoiceMessage(message = '语音转写暂不可用，可继续使用文字或文件输入') {
  ElMessage.info(message)
}

async function toggleVoice() {
  if (voiceTranscribing.value) return
  if (voiceRecording.value) {
    stopVoice()
    return
  }
  await startVoice()
}

async function startVoice() {
  if (!voiceStatus.value?.enabled) {
    showVoiceMessage('语音转写尚未配置或暂不可用')
    return
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    showVoiceMessage('当前浏览器不支持录音，可继续使用文字或文件输入')
    return
  }
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch {
    showVoiceMessage('未能获得麦克风权限，可在浏览器设置中允许后重试')
    return
  }
  voiceOperation++
  voiceDiscard = false
  voiceChunks = []
  voicePromptSnapshot = prompt.value
  voiceInsertAt = inputRef.value?.selectionStart ?? prompt.value.length
  const candidates = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
  const mimeType = candidates.find(type => MediaRecorder.isTypeSupported(type))
  voiceRecorder = mimeType ? new MediaRecorder(voiceStream, { mimeType }) : new MediaRecorder(voiceStream)
  voiceRecorder.ondataavailable = event => { if (event.data.size) voiceChunks.push(event.data) }
  voiceRecorder.onstop = () => {
    const discard = voiceDiscard
    const blob = new Blob(voiceChunks, { type: voiceRecorder?.mimeType || 'audio/webm' })
    voiceChunks = []
    voiceRecorder = undefined
    if (discard) return
    if (!blob.size) {
      showVoiceMessage('没有录到音频，请重新录音')
      return
    }
    if (blob.size > (voiceStatus.value?.maxBytes ?? 10 * 1024 * 1024)) {
      showVoiceMessage('录音超过 10 MB，请缩短后重试')
      return
    }
    void transcribeVoice(blob, voiceOperation)
  }
  voiceRecording.value = true
  voiceSeconds.value = 0
  voiceRecorder.start()
  voiceTimer = setInterval(() => {
    voiceSeconds.value += 1
    if (voiceSeconds.value >= (voiceStatus.value?.maxSeconds ?? 60)) stopVoice()
  }, 1000)
}

function stopVoice(discard = false) {
  voiceDiscard = discard
  if (voiceTimer) clearInterval(voiceTimer)
  voiceTimer = undefined
  voiceRecording.value = false
  voiceStream?.getTracks().forEach(track => track.stop())
  voiceStream = undefined
  const recorder = voiceRecorder
  if (recorder && recorder.state !== 'inactive') recorder.stop()
  else if (discard) {
    voiceChunks = []
    voiceRecorder = undefined
  }
}

async function transcribeVoice(blob: Blob, operation: number) {
  voiceTranscribing.value = true
  try {
    const response = await fetch('/api/workbench/v1/speech-transcriptions', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': blob.type || 'audio/webm' },
      body: blob,
    })
    if (operation !== voiceOperation) return
    if (!response.ok) {
      let message = '语音转写失败，请重试'
      try {
        const payload = await response.json() as { error?: { message?: string } }
        if (payload.error?.message) message = payload.error.message
      } catch { /* Keep the stable fallback. */ }
      showVoiceMessage(message)
      return
    }
    const payload = await response.json() as { data?: { text?: string } }
    const text = payload.data?.text?.trim()
    if (!text) {
      showVoiceMessage('没有识别到文字，请重新录音')
      return
    }
    await insertVoiceText(text)
  } catch {
    if (operation === voiceOperation) showVoiceMessage('语音转写请求失败，请重试')
  } finally {
    if (operation === voiceOperation) voiceTranscribing.value = false
  }
}

async function insertVoiceText(text: string) {
  const current = prompt.value
  const sameDraft = current === voicePromptSnapshot
  const position = sameDraft
    ? Math.min(voiceInsertAt, current.length)
    : (inputRef.value?.selectionStart ?? current.length)
  const needsSpace = position > 0 && !/\s/.test(current[position - 1]!)
  const insertion = `${needsSpace ? ' ' : ''}${text}`
  prompt.value = current.slice(0, position) + insertion + current.slice(position)
  await nextTick()
  const caret = position + insertion.length
  inputRef.value?.setSelectionRange(caret, caret)
  inputRef.value?.focus()
  if (!sameDraft) ElMessage.info('转写完成，已插入到当前光标位置')
}

function cancelVoice() {
  voiceOperation++
  voiceDiscard = true
  voiceTranscribing.value = false
  stopVoice(true)
}

async function enhancePrompt() {
  if (!props.promptEnhancementEnabled) return
  if (enhancing.value) {
    await cancelEnhancement()
    return
  }
  const draft = prompt.value.trim()
  if (!draft) {
    ElMessage.info('先输入要增强的提问')
    return
  }
  const snapshot = prompt.value
  const revision = ++enhancementRevision
  const controller = new AbortController()
  enhancementAbort = controller
  enhancing.value = true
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
    if (revision === enhancementRevision) enhancing.value = false
    enhancementAbort = undefined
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
  enhancementUndo.value = prompt.value
  prompt.value = text
  enhancementApplied.value = text
  enhancementResult.value = ''
  void nextTick(() => inputRef.value?.focus())
}

function undoEnhancement() {
  if (!enhancementUndo.value) return
  prompt.value = enhancementUndo.value
  enhancementUndo.value = ''
  enhancementApplied.value = ''
  void nextTick(() => inputRef.value?.focus())
}

watch(prompt, value => {
  if (enhancementUndo.value && enhancementApplied.value && value !== enhancementApplied.value) {
    enhancementUndo.value = ''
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
  if (voiceRecording.value || voiceTranscribing.value) cancelVoice()
  if (enhancing.value) { enhancementRevision++; enhancementAbort?.abort(); enhancing.value = false }
  const mentions = resolveMentions(prompt.value)
  // 团队会话里带附件的消息必须 @Agent 发起执行；拦截在组件内完成，
  // 保留输入与已选文件，避免发出后才发现附件被丢弃。
  if (props.filesRequireMention && files.value.length > 0 && mentions.length === 0) {
    ElMessage.warning('带附件的消息需要 @Agent 发起执行；纯讨论消息不支持附件。')
    return
  }
  emit('submit', {
    prompt: prompt.value.trim(),
    files: [...files.value],
    workspaceId: workspaceId.value,
    mentions,
    confirm: clearComposer,
  })
}

function clearComposer() {
  cancelVoice()
  void cancelEnhancement()
  expanded.value = false
  prompt.value = ''
  files.value = []
  mentionQuery.value = null
  appliedMentions.value = []
}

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
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  if (props.running) return
  event.preventDefault()
  submit()
}

function performPrimaryAction() {
  if (props.running) {
    if (!props.stopping) emit('stop')
    return
  }
  submit()
}

onMounted(() => { void loadVoiceStatus() })
onBeforeUnmount(() => {
  cancelVoice()
  enhancementRevision++
  enhancementAbort?.abort()
})
defineExpose({
  getPrompt: () => prompt.value,
  setPrompt: (value: string) => { prompt.value = value },
})
</script>

<template>
  <section
    class="composer"
    :class="{ 'composer--compact': compact, 'composer--dragging': isDragging, 'composer--pill': collapsed, 'composer--running': running }"
    @dragenter.prevent="isDragging = true"
    @dragover.prevent="isDragging = true"
    @dragleave.prevent="isDragging = false"
    @drop.prevent="onDrop"
  >
    <div v-if="isDragging" class="composer__drop-hint">
      <el-icon><Files /></el-icon>
      松开即可添加文件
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

      <textarea
        ref="inputRef"
        v-model="prompt"
        class="composer__input"
        :rows="inputRows"
        aria-label="对话输入"
        :placeholder="
          placeholder
            || (compact
              ? '继续提问，可 @ 提及 Agent 或引用对话文件…'
              : '今天想完成什么？可 @ 提及 Agent、引用企业数据，或从左下角添加文件')
        "
        @keydown="onKeydown"
        @input="refreshMentionState"
        @keyup="refreshMentionState"
        @click="refreshMentionState"
      ></textarea>

      <div v-if="enhancementResult" class="composer__enhance-result" role="status">
        <span>增强结果已生成</span>
        <button type="button" @click="applyEnhancement(enhancementResult)">应用到输入框</button>
        <button type="button" @click="enhancementResult = ''">忽略</button>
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
          <el-dropdown class="composer__add-menu" trigger="click" placement="top-start" @command="onAddCommand">
            <button class="composer__icon-action" type="button" aria-label="添加内容">
              <el-icon><Plus /></el-icon>
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="upload">
                  <el-icon><Paperclip /></el-icon>
                  上传本地文件
                </el-dropdown-item>
                <el-dropdown-item command="workspace-file">
                  <el-icon><FolderOpened /></el-icon>
                  {{ showWorkspaceContext ? '引用团队文件' : '我的文件' }}
                </el-dropdown-item>
                <el-dropdown-item command="enterprise-data">
                  <el-icon><Search /></el-icon>
                  引用企业数据
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <!-- 调用方附加的左侧操作（如“添加知识库”）。 -->
          <slot name="leading-actions" />
          <button v-if="enhancementUndo" class="composer__undo-enhance" type="button" @click="undoEnhancement">撤销增强</button>
          <span v-if="selectedAgentName" class="composer__agent-reference" aria-label="已选择 AI 同事">
            <span class="composer__agent-avatar" aria-hidden="true"><el-icon><Cpu /></el-icon></span>
            <span class="composer__agent-name">{{ selectedAgentName }}</span>
            <button type="button" aria-label="移除已选择 AI 同事" @click="emit('clear-agent')">
              <el-icon><Close /></el-icon>
            </button>
          </span>
          <span
            v-if="compact"
            class="composer__compact-trust"
            :aria-label="showWorkspaceContext ? '按企业身份和工作空间权限执行' : '按当前企业身份与资源权限执行'"
          >
            <el-icon><Lock /></el-icon>
            <span>按企业权限执行</span>
          </span>
          <span v-if="files.length" class="composer__file-count">{{ files.length }} 个文件</span>
        </div>

        <p v-if="blockedReason" data-testid="composer-blocked" class="composer__blocked">
          {{ blockedReason }}
        </p>

        <div class="composer__trailing-actions">
          <button
            v-if="pillCapable && !mustStayOpen"
            class="composer__icon-action composer__collapse"
            type="button"
            aria-label="收起输入框"
            @click="collapseComposer"
          >
            <el-icon><ArrowDown /></el-icon>
          </button>
          <button
            v-else-if="!pillCapable"
            class="composer__icon-action composer__voice"
            :class="{ 'composer__voice--recording': voiceRecording, 'composer__voice--transcribing': voiceTranscribing }"
            type="button"
            :aria-label="voiceTranscribing ? '正在转写语音' : voiceRecording ? '停止录音' : '语音输入'"
            :disabled="voiceTranscribing"
            @click="toggleVoice"
          >
            <el-icon v-if="voiceTranscribing" class="is-loading"><Loading /></el-icon>
            <el-icon v-else-if="voiceRecording"><VideoPause /></el-icon>
            <el-icon v-else><Microphone /></el-icon>
            <span v-if="voiceRecording" class="composer__voice-timer" aria-hidden="true">{{ voiceSeconds }}s</span>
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
            class="composer__send"
            :class="{ 'composer__send--stop': running }"
            type="button"
            :aria-label="running ? (stopping ? '正在停止本轮执行' : '停止本轮执行') : '发送消息'"
            :title="running ? (stopping ? '正在停止' : '停止本轮执行') : '发送消息'"
            :aria-busy="running ? stopping : submitting"
            :disabled="running ? stopping : !canSubmit"
            @click="performPrimaryAction"
          >
            <el-icon :class="{ 'is-loading': submitting || stopping }">
              <Loading v-if="submitting || stopping" />
              <VideoPause v-else-if="running" />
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
      <template v-if="filteredMentions.length">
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

.composer__input::placeholder {
  color: #969a96;
}

.composer__files {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  padding: 13px 13px 0;
}

.composer__files + .composer__input {
  padding-top: 8px;
}

.composer--compact .composer__files {
  padding: 11px 11px 0;
}

.composer--compact .composer__files + .composer__input {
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

.composer__skill-reference + .composer__input {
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

.composer__compact-trust {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 4px;
  color: #858a85;
  font-size: var(--dsh-font-size-badge);
}

.composer__chevron {
  font-size: var(--dsh-font-size-badge);
}

.composer__voice {
  position: relative;
  color: #696e69;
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

.composer__voice--recording {
  color: #b42318;
  background: #fff1f0;
}

.composer__voice--transcribing {
  color: #6b7280;
}

.composer__voice-timer {
  position: absolute;
  top: -18px;
  right: -6px;
  padding: 1px 5px;
  border-radius: 999px;
  color: #fff;
  background: #b42318;
  font-size: var(--dsh-font-size-micro);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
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

  .composer__compact-trust span {
    display: none;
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

  .composer--compact .composer__compact-trust {
    display: none;
  }

  /* 收起：一行胶囊，只留草稿 /“发消息…”与添加；执行中再留停止按钮。 */
  .composer--pill .composer__surface {
    display: flex;
    align-items: center;
    min-height: 56px;
    padding: 0 6px 0 4px;
    border-radius: 28px;
  }

  .composer--pill .composer__input,
  .composer--pill .composer__leading-actions > :not(.composer__add-menu),
  .composer--pill .composer__blocked,
  .composer--pill .composer__collapse {
    display: none;
  }

  .composer--pill:not(.composer--running) .composer__trailing-actions {
    display: none;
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
