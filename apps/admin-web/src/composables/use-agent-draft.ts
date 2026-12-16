import { computed, inject, onBeforeUnmount, provide, reactive, ref, watch, type InjectionKey, type Ref } from 'vue'

import { AdminApiError, adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { AgentCapabilityFlags, AgentDefinition, AgentLimits, AgentMcpScope } from '@/types/domain'

/**
 * 定义字段边界：启动时为服务端当前取值的副本，`ensureAgentLimits()` 读取 GET /agent-limits 后覆盖，
 * 服务端调整边界时前端不必同步修改。服务端仍是最终校验。
 */
export const AGENT_DRAFT_BOUNDS = reactive<AgentLimits['spec']>({
  name: { min: 2, max: 40 },
  description: { min: 10, max: 200 },
  instructions: { min: 20, max: 20000 },
  welcomeMessage: { max: 120 },
  examplePrompts: { max: 8, itemMax: 200 },
  capabilities: { max: 64 },
  timeoutSeconds: { min: 30, max: 600 },
  maxToolCalls: { min: 1, max: 100 },
  maxOutputBytes: { min: 1024, max: 1048576 },
})

/** 验证案例与判定备注的上限，同样以 GET /agent-limits 为准。 */
export const AGENT_RELEASE_LIMITS = reactive<AgentLimits['release']>({ maxTestCases: 20, maxTestCaseChars: 2000, maxNoteChars: 2000 })

let limitsRequest: Promise<void> | undefined

/** 读取一次服务端边界；失败时保留内置取值，不影响编辑（保存时服务端仍会校验）。 */
export function ensureAgentLimits(): Promise<void> {
  limitsRequest ??= adminApi.getAgentLimits().then(limits => {
    Object.assign(AGENT_DRAFT_BOUNDS, limits.spec)
    Object.assign(AGENT_RELEASE_LIMITS, limits.release)
  }).catch(() => { limitsRequest = undefined })
  return limitsRequest
}

export interface AgentDraftForm {
  name: string
  description: string
  welcomeMessage: string
  examplePrompts: string[]
  systemPrompt: string
  workInstructions: string
  skills: string[]
  /** 能力开关（API 字段名 → 是否开启）；能力页按注册表渲染，未出现的字段即关闭。 */
  capabilities: AgentCapabilityFlags
  mcpScope: AgentMcpScope
  timeoutSeconds: number
  maxToolCalls: number
  maxOutputBytes: number
}

export type AgentDraftField = keyof AgentDraftForm

/**
 * saved：与服务端一致；pending：有修改，等待自动保存；saving：保存中；
 * invalid：内容不合法，未保存；conflict：已被其他操作修改；error：保存失败。
 */
export type AgentDraftSaveState = 'saved' | 'pending' | 'saving' | 'invalid' | 'conflict' | 'error'

export interface AgentDraftEditor {
  form: AgentDraftForm
  errors: Partial<Record<AgentDraftField, string>>
  state: Ref<AgentDraftSaveState>
  message: Ref<string>
  canEdit: Ref<boolean>
  savedAt: Ref<Date | undefined>
  hasUnsavedChanges: Ref<boolean>
  flush: () => Promise<void>
  reload: () => void
}

const editorKey: InjectionKey<AgentDraftEditor> = Symbol('agent-draft-editor')

/**
 * 创建时只填名称与说明；SOUL.md 先按两者生成一份初稿，在草稿编辑流程第一步修改。
 * 初稿满足长度要求，验证与发布前管理员仍会在第一步看到并改写它。
 */
export function initialSoul(name: string, description: string) {
  return [
    `# ${name.trim()}`,
    '',
    description.trim(),
    '',
    '## 工作原则',
    '- 先确认问题和所需信息，再给出回答。',
    '- 只依据已获授权的资料作答，不编造事实。',
    '- 超出职责或无法确定时，说明原因并建议转人工处理。',
  ].join('\n')
}

export function emptyAgentDraftForm(): AgentDraftForm {
  return {
    name: '', description: '', welcomeMessage: '', examplePrompts: ['请介绍你能提供哪些帮助'],
    systemPrompt: '', workInstructions: '', skills: [], capabilities: {},
    mcpScope: { mode: 'none', connectorIds: [] },
    timeoutSeconds: 300, maxToolCalls: 20, maxOutputBytes: 65536,
  }
}

export function draftFormFromAgent(agent: AgentDefinition): AgentDraftForm {
  return {
    name: agent.name,
    description: agent.description,
    welcomeMessage: agent.welcomeMessage,
    examplePrompts: agent.examplePrompts.length ? [...agent.examplePrompts] : [''],
    systemPrompt: agent.systemPrompt,
    workInstructions: agent.workInstructions ?? '',
    skills: [...agent.skills],
    capabilities: { ...agent.capabilities },
    mcpScope: agent.mcpScope?.mode === 'selected'
      ? { mode: 'selected', connectorIds: [...agent.mcpScope.connectorIds] }
      : { mode: 'none', connectorIds: [] },
    timeoutSeconds: agent.timeoutSeconds,
    maxToolCalls: agent.maxToolCalls,
    maxOutputBytes: agent.maxOutputBytes,
  }
}

/** 新建 Agent 的能力开关默认全部开启（按服务端注册表）。 */
export function allCapabilitiesOn(registry: Array<{ apiField: string }>): AgentCapabilityFlags {
  return Object.fromEntries(registry.map(item => [item.apiField, true])) as AgentCapabilityFlags
}

/** 第一步（基本信息）的字段：新建时离开这一步前只校验这些。 */
export const BASIC_FIELDS: AgentDraftField[] = ['name', 'description', 'welcomeMessage', 'examplePrompts']

/** 返回每个字段的第一条校验错误；空对象表示可以保存。 */
export function validateAgentDraft(form: AgentDraftForm): Partial<Record<AgentDraftField, string>> {
  const bounds = AGENT_DRAFT_BOUNDS
  const errors: Partial<Record<AgentDraftField, string>> = {}
  const name = form.name.trim()
  if (name.length < bounds.name.min || name.length > bounds.name.max) errors.name = `名称长度为 ${bounds.name.min}～${bounds.name.max} 个字符`
  const description = form.description.trim()
  if (description.length < bounds.description.min || description.length > bounds.description.max) {
    errors.description = `说明长度为 ${bounds.description.min}～${bounds.description.max} 个字符`
  }
  if (form.welcomeMessage.trim().length > bounds.welcomeMessage.max) errors.welcomeMessage = `欢迎语最多 ${bounds.welcomeMessage.max} 个字符`
  const soul = form.systemPrompt.trim().length
  if (soul < bounds.instructions.min) errors.systemPrompt = `SOUL.md 内容至少需要 ${bounds.instructions.min} 个字符`
  else if (soul > bounds.instructions.max) errors.systemPrompt = `SOUL.md 最多 ${bounds.instructions.max} 个字符`
  const procedures = form.workInstructions.trim().length
  if (procedures > 0 && procedures < bounds.instructions.min) errors.workInstructions = `AGENTS.md 填写后至少需要 ${bounds.instructions.min} 个字符`
  else if (procedures > bounds.instructions.max) errors.workInstructions = `AGENTS.md 最多 ${bounds.instructions.max} 个字符`
  const prompts = form.examplePrompts.map(prompt => prompt.trim()).filter(Boolean)
  if (!prompts.length) errors.examplePrompts = '至少填写一个员工端示例问题'
  else if (prompts.length > bounds.examplePrompts.max) errors.examplePrompts = `示例问题最多 ${bounds.examplePrompts.max} 个`
  else if (prompts.some(prompt => prompt.length > bounds.examplePrompts.itemMax)) errors.examplePrompts = `每个示例问题最多 ${bounds.examplePrompts.itemMax} 个字符`
  if (form.mcpScope.mode === 'selected' && !form.mcpScope.connectorIds.length) errors.mcpScope = '仅选定模式必须选择至少一个 Connector。'
  const range = (value: number, limit: { min: number; max: number }) =>
    Number.isInteger(value) && value >= limit.min && value <= limit.max
  if (!range(form.timeoutSeconds, bounds.timeoutSeconds)) errors.timeoutSeconds = `运行超时为 ${bounds.timeoutSeconds.min}～${bounds.timeoutSeconds.max} 秒`
  if (!range(form.maxToolCalls, bounds.maxToolCalls)) errors.maxToolCalls = `工具调用上限为 ${bounds.maxToolCalls.min}～${bounds.maxToolCalls.max}`
  if (!range(form.maxOutputBytes, bounds.maxOutputBytes)) errors.maxOutputBytes = `输出上限为 ${bounds.maxOutputBytes.min}～${bounds.maxOutputBytes.max} 字节`
  return errors
}

function serialize(form: AgentDraftForm) {
  return JSON.stringify(form)
}

/**
 * 详情页的草稿编辑状态：内容合法时在停止输入后自动保存到工作草稿。
 * 已发布或已冻结待发布时，第一次保存由服务端生成新的草稿版本。
 * 修订号防止覆盖其他人的修改；冲突时停止自动保存并提示重新载入。
 */
export function provideAgentDraftEditor(agent: Ref<AgentDefinition | undefined>, options: {
  canEdit: Ref<boolean>
  delayMs?: number
}): AgentDraftEditor {
  const contentStore = useContentStore()
  void ensureAgentLimits()
  const form = reactive<AgentDraftForm>(emptyAgentDraftForm())
  const errors = reactive<Partial<Record<AgentDraftField, string>>>({})
  const state = ref<AgentDraftSaveState>('saved')
  const message = ref('')
  const savedAt = ref<Date>()
  const delay = options.delayMs ?? 800
  let snapshot = serialize(form)
  let revision: string | undefined
  let loadedId = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined

  const hasUnsavedChanges = computed(() => state.value === 'pending' || state.value === 'saving'
    || state.value === 'invalid' || state.value === 'error')

  function load(source: AgentDefinition) {
    if (timer) clearTimeout(timer)
    timer = undefined
    Object.assign(form, draftFormFromAgent(source))
    for (const key of Object.keys(errors) as AgentDraftField[]) delete errors[key]
    snapshot = serialize(form)
    revision = source.revision
    loadedId = source.id
    state.value = 'saved'
    message.value = ''
  }

  function reset() {
    if (timer) clearTimeout(timer)
    timer = undefined
    Object.assign(form, emptyAgentDraftForm())
    for (const key of Object.keys(errors) as AgentDraftField[]) delete errors[key]
    snapshot = serialize(form)
    revision = undefined
    loadedId = ''
    state.value = 'saved'
    message.value = ''
  }

  function reload() {
    if (agent.value) load(agent.value)
  }

  function refreshErrors() {
    const next = validateAgentDraft(form)
    for (const key of Object.keys(errors) as AgentDraftField[]) if (!next[key]) delete errors[key]
    Object.assign(errors, next)
    return Object.keys(next).length === 0
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; void save() }, delay)
  }

  async function save(): Promise<void> {
    if (running) {
      await running
      if (serialize(form) !== snapshot && state.value !== 'conflict') return save()
      return
    }
    const source = agent.value
    if (!source || !options.canEdit.value || state.value === 'conflict') return
    const sent = serialize(form)
    if (sent === snapshot) { state.value = 'saved'; return }
    if (!refreshErrors()) { state.value = 'invalid'; message.value = '有内容不符合要求，修正后自动保存'; return }
    state.value = 'saving'
    message.value = ''
    const value = JSON.parse(sent) as AgentDraftForm
    running = (async () => {
      try {
        const saved = await contentStore.updateAgentDraft({
          id: source.id,
          owner: source.owner,
          department: source.department,
          name: value.name.trim(),
          description: value.description.trim(),
          welcomeMessage: value.welcomeMessage.trim(),
          examplePrompts: value.examplePrompts.map(prompt => prompt.trim()).filter(Boolean),
          systemPrompt: value.systemPrompt,
          workInstructions: value.workInstructions,
          skills: value.skills,
          ...value.capabilities,
          mcpScope: value.mcpScope.mode === 'selected' ? value.mcpScope : { mode: value.mcpScope.mode, connectorIds: [] },
          timeoutSeconds: value.timeoutSeconds,
          maxToolCalls: value.maxToolCalls,
          maxOutputBytes: value.maxOutputBytes,
          changeSummary: `更新 ${value.name.trim()} 配置`,
        }, revision)
        revision = saved.revision
        snapshot = sent
        savedAt.value = new Date()
        state.value = serialize(form) === snapshot ? 'saved' : 'pending'
      } catch (cause) {
        if (cause instanceof AdminApiError && cause.status === 409) {
          state.value = 'conflict'
          message.value = 'Agent 已被其他操作修改，重新载入后再编辑'
        } else {
          state.value = 'error'
          message.value = cause instanceof Error ? cause.message : '草稿保存失败'
        }
      }
    })()
    try {
      await running
    } finally {
      running = undefined
    }
    if ((state.value as AgentDraftSaveState) === 'pending') schedule()
  }

  /** 离开页面或切换操作前调用：立即保存待保存的修改。 */
  async function flush() {
    if (timer) { clearTimeout(timer); timer = undefined }
    await save()
  }

  // 切换 Agent 时载入；没有本地修改时跟随服务端的新修订（例如发布、验证冻结、其他页面保存）。
  watch(agent, value => {
    if (!value) {
      // 从某个 Agent 切到新建：清空表单，不带上一个 Agent 的内容。
      if (loadedId) reset()
      return
    }
    if (value.id !== loadedId || (state.value === 'saved' && !running && value.revision !== revision)) load(value)
  }, { immediate: true })

  watch(form, () => {
    // 新建时还没有 Agent：表单只在本地，创建后才开始自动保存。
    if (!agent.value || !options.canEdit.value || state.value === 'conflict') return
    const changed = serialize(form) !== snapshot
    if (!changed) {
      if (state.value !== 'saving') state.value = 'saved'
      refreshErrors()
      return
    }
    if (!refreshErrors()) {
      if (timer) { clearTimeout(timer); timer = undefined }
      state.value = 'invalid'
      message.value = '有内容不符合要求，修正后自动保存'
      return
    }
    if (state.value !== 'saving') state.value = 'pending'
    message.value = ''
    schedule()
  }, { deep: true })

  onBeforeUnmount(() => { if (timer) clearTimeout(timer) })

  const editor: AgentDraftEditor = {
    form, errors, state, message, savedAt, hasUnsavedChanges, canEdit: options.canEdit, flush, reload,
  }
  provide(editorKey, editor)
  return editor
}

export function useAgentDraftEditor(): AgentDraftEditor {
  const editor = inject(editorKey)
  if (!editor) throw new Error('Agent 草稿编辑器未提供')
  return editor
}
