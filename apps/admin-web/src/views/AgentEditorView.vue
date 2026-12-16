<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'

import { ApiError, StatusTag } from '@dsh-work/ui-core'
import { adminApi } from '@/api/client'
import AgentRoutinePanel from '@/components/AgentRoutinePanel.vue'
import AgentExperiencePanel from '@/components/agent-detail/AgentExperiencePanel.vue'
import AgentReleasePanel from '@/components/agent-detail/AgentReleasePanel.vue'
import AgentRunsPanel from '@/components/agent-detail/AgentRunsPanel.vue'
import AgentVersionsPanel from '@/components/agent-detail/AgentVersionsPanel.vue'
import AgentAudienceStep from '@/components/agent-editor/AgentAudienceStep.vue'
import AgentBasicStep from '@/components/agent-editor/AgentBasicStep.vue'
import AgentCapabilityStep from '@/components/agent-editor/AgentCapabilityStep.vue'
import AgentSoulStep from '@/components/agent-editor/AgentSoulStep.vue'
import {
  BASIC_FIELDS, allCapabilitiesOn, emptyAgentDraftForm, ensureAgentLimits, initialSoul, provideAgentDraftEditor, validateAgentDraft,
  type AgentDraftField,
} from '@/composables/use-agent-draft'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type { AgentAccess, AgentVersionRecord } from '@/types/domain'
import {
  AGENT_CONFIG_SECTIONS, AGENT_OPS_SECTIONS, activeVersionOf, agentEntrySection, availabilityOf, normalizeAgentSection,
  pendingVersionOf, type AgentConfigSection, type AgentSection,
} from '@/utils/agent-status'
import { hasVisibility, toVisibilityInput } from '@/utils/visibility'
import { workbenchAgentUrl } from '@/utils/workbench-url'

/**
 * Agent 配置页：新建与管理同一个页面，上下结构。
 * 配置五步（基本信息 → 人格与规程 → 能力 → 谁能用 → 发布）在顶部横排；从未发布时带序号和“下一步”，
 * 发布过的 Agent 显示为标签，有未发布修改的标签带蓝点，右侧接运营分区（主动任务、经验、版本、运行记录）。
 * 版本内容在停止输入后自动保存到工作草稿；“谁能用”属于 Agent，保存后立即生效。
 */
const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const contentStore = useContentStore()

const agentId = computed(() => String(route.params.agentId ?? ''))
const creating = computed(() => agentId.value === 'new')
const agent = computed(() => (creating.value ? undefined : contentStore.agentDetails[agentId.value]))
const canManage = computed(() => authStore.canWrite('agent'))
const editor = provideAgentDraftEditor(agent, { canEdit: canManage })

const ready = ref(false)
const detailError = ref('')
const notFound = ref(false)
const busy = ref(false)
const statusSaving = ref(false)

const activeVersion = computed(() => activeVersionOf(agent.value))
const pendingVersion = computed(() => pendingVersionOf(agent.value))
/** 从未发布（含新建）：按步骤推进。 */
const fresh = computed(() => creating.value || !activeVersion.value)
const sections = computed(() => [...AGENT_CONFIG_SECTIONS, ...(fresh.value ? [] : AGENT_OPS_SECTIONS)])

const currentSection = computed<AgentSection>(() => {
  if (creating.value) return 'basic'
  const value = normalizeAgentSection(route.query.section ?? route.query.step)
  if (value && sections.value.some(section => section.id === value)) return value
  return agentEntrySection(pendingVersion.value)
})
const visited = ref(new Set<AgentSection>())
watch(currentSection, section => visited.value.add(section), { immediate: true })

const configIds = AGENT_CONFIG_SECTIONS.map(section => section.id)
const currentIndex = computed(() => configIds.indexOf(currentSection.value as AgentConfigSection))
const previousStep = computed(() => (currentIndex.value > 0 ? AGENT_CONFIG_SECTIONS[currentIndex.value - 1] : undefined))
const nextStep = computed(() => (currentIndex.value >= 0 && currentIndex.value < configIds.length - 1 ? AGENT_CONFIG_SECTIONS[currentIndex.value + 1] : undefined))

// ---- 已发布 Agent：标签上的改动蓝点（工作草稿相对当前版本） ----
const activeRecord = ref<AgentVersionRecord>()
async function loadActiveRecord() {
  activeRecord.value = undefined
  const current = agent.value
  const version = activeVersion.value
  if (!current || !version || !pendingVersion.value) return
  try {
    const record = await adminApi.getAgentVersion(current.id, version)
    if (agent.value?.id === current.id) activeRecord.value = record
  } catch {
    // 蓝点只是提示：读取失败时不显示。
  }
}
watch(() => `${agent.value?.id}:${activeVersion.value}:${pendingVersion.value?.version ?? ''}`, () => { void loadActiveRecord() })

const sectionFields: Partial<Record<AgentConfigSection, AgentDraftField[]>> = {
  basic: ['name', 'description', 'welcomeMessage', 'examplePrompts'],
  soul: ['systemPrompt', 'workInstructions'],
  capabilities: ['skills', 'capabilities', 'mcpScope', 'timeoutSeconds', 'maxToolCalls', 'maxOutputBytes'],
}
function normalized(field: AgentDraftField, value: unknown) {
  if (field === 'examplePrompts') return JSON.stringify((value as string[]).map(item => item.trim()).filter(Boolean))
  if (field === 'capabilities') return JSON.stringify(Object.entries(value as Record<string, boolean>).filter(([, on]) => on).map(([key]) => key).sort())
  if (field === 'mcpScope') {
    const scope = value as { mode?: string; connectorIds?: string[] } | undefined
    return scope?.mode === 'selected' ? JSON.stringify([...(scope.connectorIds ?? [])].sort()) : '[]'
  }
  if (field === 'skills') return JSON.stringify([...(value as string[])].sort())
  return typeof value === 'string' ? value.trim() : JSON.stringify(value ?? null)
}
const audienceStep = ref<InstanceType<typeof AgentAudienceStep>>()
const changed = computed(() => {
  const record = activeRecord.value
  const result = new Set<AgentSection>()
  if (fresh.value) return result
  if (record) {
    for (const [section, fields] of Object.entries(sectionFields) as Array<[AgentConfigSection, AgentDraftField[]]>) {
      if (fields.some(field => normalized(field, editor.form[field]) !== normalized(field, (record as unknown as Record<string, unknown>)[field] ?? (field === 'workInstructions' ? '' : undefined)))) result.add(section)
    }
  }
  if (audienceStep.value?.dirty) result.add('access')
  if (pendingVersion.value) result.add('release')
  return result
})

// ---- 从未发布：步骤完成状态 ----
const draftErrors = computed(() => validateAgentDraft(editor.form))
const accessSnapshot = ref<AgentAccess>()
const audienceSet = computed(() => Boolean(accessSnapshot.value && hasVisibility(accessSnapshot.value.visibility)))
/** 打过勾的步骤：来过（或在当前步骤之前）且没有错误。 */
function stepDone(section: AgentConfigSection) {
  if (creating.value || section === 'release') return false
  if (!visited.value.has(section) && configIds.indexOf(section) > currentIndex.value) return false
  const fields = sectionFields[section]
  if (fields) return !fields.some(field => draftErrors.value[field])
  if (section === 'access') return audienceSet.value
  return false
}
function stepError(section: AgentConfigSection) {
  const fields = sectionFields[section]
  return Boolean(!creating.value && fields?.some(field => editor.errors[field]))
}

async function loadAccessSnapshot() {
  if (!agent.value || !fresh.value) return
  try {
    accessSnapshot.value = await adminApi.getAgentAccess(agent.value.id)
  } catch {
    accessSnapshot.value = undefined
  }
}
function onAccessUpdated(value: AgentAccess) {
  accessSnapshot.value = value
  void refreshAgent()
}

// ---- 保存状态 ----
const saveStatus = computed(() => {
  switch (editor.state.value) {
    case 'pending': return { tone: 'info', text: '未保存' }
    case 'saving': return { tone: 'info', text: '保存中…' }
    case 'invalid': return { tone: 'warning', text: '内容不完整，未保存' }
    case 'conflict': return { tone: 'danger', text: '已被其他操作修改' }
    case 'error': return { tone: 'danger', text: '保存失败' }
    default: return { tone: 'success', text: editor.savedAt.value ? '已保存' : '' }
  }
})

// ---- 新建 ----
async function createAgent(): Promise<string | undefined> {
  const errors = validateAgentDraft({ ...editor.form, systemPrompt: initialSoul(editor.form.name, editor.form.description) })
  for (const field of BASIC_FIELDS) {
    if (errors[field]) editor.errors[field] = errors[field]
    else delete editor.errors[field]
  }
  if (BASIC_FIELDS.some(field => errors[field])) return undefined
  busy.value = true
  try {
    let registry: Array<{ apiField: string }> = []
    try {
      registry = await adminApi.getAgentCapabilities()
    } catch {
      registry = []
    }
    const { capabilities, ...defaults } = emptyAgentDraftForm()
    const form = editor.form
    const created = await contentStore.createAgentDraft({
      ...defaults,
      ...capabilities,
      // 新建的能力开关默认全部开启（开启即批准）。
      ...allCapabilitiesOn(registry),
      id: createAgentId(),
      name: form.name.trim(),
      description: form.description.trim(),
      welcomeMessage: form.welcomeMessage.trim(),
      examplePrompts: form.examplePrompts.map(prompt => prompt.trim()).filter(Boolean),
      systemPrompt: initialSoul(form.name, form.description),
      owner: authStore.user.name,
      department: authStore.user.department,
      changeSummary: '创建 Agent 初始版本',
    })
    return created.id
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : 'Agent 创建失败')
    return undefined
  } finally {
    busy.value = false
  }
}

function createAgentId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `agent-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

// ---- 切换分区 ----
async function goTo(section: AgentSection) {
  if (section === currentSection.value || busy.value) return
  if (creating.value) {
    const id = await createAgent()
    if (id) await router.replace({ name: 'agent-detail', params: { agentId: id }, query: { section } })
    return
  }
  const order = sections.value.map(item => item.id)
  const forward = order.indexOf(section) > order.indexOf(currentSection.value)
  // 谁能用：从未发布时离开这一步就保存（向后前进先检查必填）；已发布时用自己的保存条。
  if (currentSection.value === 'access' && fresh.value && canManage.value && audienceStep.value) {
    if (forward && !audienceStep.value.validateRequired()) return
    busy.value = true
    try {
      if (!await audienceStep.value.save({ confirm: false, discardIfEmpty: !forward })) return
    } finally {
      busy.value = false
    }
  }
  if (sectionFields[currentSection.value as AgentConfigSection] && canManage.value) {
    await editor.flush()
    if (forward && fresh.value && ['error', 'invalid', 'conflict'].includes(editor.state.value)) {
      ElMessage.error(editor.message.value || '当前步骤未能保存，请修正后再继续')
      return
    }
  }
  // 从未发布的 Agent 要先选好谁能用，才能进入发布。
  if (section === 'release' && fresh.value && canManage.value && currentSection.value !== 'access') {
    await loadAccessSnapshot()
    if (accessSnapshot.value && !audienceSet.value) {
      ElMessage.warning('请先选择谁能用它')
      await router.replace({ query: { section: 'access' } })
      return
    }
  }
  await router.replace({ query: { section } })
}

// 进入人格与规程时，SOUL.md 为空就按基本信息起草一份。
watch(currentSection, section => {
  if (section === 'soul' && canManage.value && agent.value && !editor.form.systemPrompt.trim()) {
    editor.form.systemPrompt = initialSoul(editor.form.name, editor.form.description)
  }
})

/** WAI-ARIA tabs 键盘导航（已发布时的标签）。 */
function onTabKeydown(event: KeyboardEvent, index: number) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const list = sections.value
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1
    : event.key === 'ArrowLeft' ? (index - 1 + list.length) % list.length : (index + 1) % list.length
  const target = list[next]!
  void goTo(target.id)
  void nextTick(() => document.getElementById(`agent-tab-${target.id}`)?.focus())
}

// ---- 读取 ----
async function refreshAgent() {
  if (creating.value) return
  detailError.value = ''
  notFound.value = false
  try {
    await contentStore.loadAgent(agentId.value)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) notFound.value = true
    else detailError.value = cause instanceof Error ? cause.message : 'Agent 加载失败'
  }
}
const loadFailed = computed(() => Boolean(detailError.value) && !agent.value)
async function reload() {
  contentStore.error = ''
  await Promise.all([contentStore.load(true), refreshAgent()])
}

// ---- 启用与停用 ----
async function changeAvailability() {
  const current = agent.value
  if (!current) return
  const disabling = current.status !== 'disabled'
  const label = disabling ? '停用' : '启用'
  try {
    await ElMessageBox.confirm(
      disabling ? '停用后员工不能再使用它，已开始的任务允许完成。' : '启用后恢复当前版本的员工可见范围。',
      `${label}“${current.name}”？`,
      { confirmButtonText: label, cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  statusSaving.value = true
  try {
    await contentStore.setAgentStatus(current.id, disabling ? 'disabled' : 'published', current.revision)
    ElMessage.success(`已${label}`)
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : `${label}失败`)
  } finally {
    statusSaving.value = false
  }
}

// ---- 发布 ----
const publishedResult = ref<{ version: string; audience: string; includesActor: boolean }>()
async function onPublished(version: string) {
  let audience = ''
  let includesActor = false
  try {
    const [current] = await Promise.all([adminApi.getAgentAccess(agentId.value), refreshAgent()])
    if (agent.value?.status === 'disabled' || current.principalStatus === 'disabled') {
      audience = '它已停用，员工端暂时看不到。'
    } else if (hasVisibility(current.visibility)) {
      const preview = await adminApi.previewVisibilityAudience(toVisibilityInput(current.visibility))
      includesActor = preview.includesActor
      audience = `${preview.userCount} 人可以使用${preview.includesActor ? '，包含你' : '，不包含你'}`
    }
  } catch {
    audience = ''
  }
  publishedResult.value = { version, audience, includesActor }
}
function closePublished() {
  if (!publishedResult.value) return
  publishedResult.value = undefined
  void router.replace({ query: { section: 'versions' } })
}

// ---- 离开前保存 ----
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (creatingDirty.value || editor.hasUnsavedChanges.value || audienceStep.value?.dirty) event.preventDefault()
}
/** 新建时还没有 Agent，填过的基本信息只在本地。 */
const creatingDirty = computed(() => {
  if (!creating.value) return false
  const empty = emptyAgentDraftForm()
  return BASIC_FIELDS.some(field => JSON.stringify(editor.form[field]) !== JSON.stringify(empty[field]))
})

async function guardLeave() {
  if (creating.value) {
    if (!creatingDirty.value || busy.value) return true
    try {
      await ElMessageBox.confirm('填写的内容还没有创建成 Agent。', '放弃新建？', { confirmButtonText: '放弃', cancelButtonText: '继续填写', type: 'warning' })
      return true
    } catch {
      return false
    }
  }
  if (fresh.value && currentSection.value === 'access' && audienceStep.value && !await audienceStep.value.save({ confirm: false, discardIfEmpty: true })) return false
  await editor.flush()
  const unsavedAccess = !fresh.value && audienceStep.value?.dirty
  if (editor.state.value !== 'invalid' && editor.state.value !== 'error' && !unsavedAccess) return true
  try {
    await ElMessageBox.confirm(
      unsavedAccess ? '“谁能用”的修改还没有保存。' : editor.state.value === 'invalid' ? '有内容不符合要求，离开后不会保存。' : '最近的修改保存失败，离开后不会保存。',
      '放弃未保存的修改？',
      { confirmButtonText: '放弃修改', cancelButtonText: '继续编辑', type: 'warning' },
    )
    return true
  } catch {
    return false
  }
}
onBeforeRouteLeave(guardLeave)
onBeforeRouteUpdate(async (to, from) => {
  if (to.params.agentId === from.params.agentId || from.params.agentId === 'new') return true
  return guardLeave()
})

watch(agentId, async (next, previous) => {
  if (!ready.value || next === previous) return
  visited.value = new Set([currentSection.value])
  if (next === 'new') {
    editor.reload()
    return
  }
  await refreshAgent()
  await loadAccessSnapshot()
})

onMounted(async () => {
  window.addEventListener('beforeunload', warnBeforeUnload)
  void ensureAgentLimits()
  await Promise.all([contentStore.load(), refreshAgent()])
  await loadAccessSnapshot()
  void loadActiveRecord()
  ready.value = true
})
onBeforeUnmount(() => window.removeEventListener('beforeunload', warnBeforeUnload))

const title = computed(() => (creating.value ? (editor.form.name.trim() || '新建 Agent') : agent.value?.name ?? ''))
const mark = computed(() => title.value.slice(0, 1) || 'A')
</script>

<template>
  <div class="ops-page agent-editor">
    <el-alert v-if="contentStore.error" :title="contentStore.error" type="error" show-icon @close="contentStore.error = ''" />

    <section v-if="!ready" class="content-panel editor-placeholder"><el-skeleton :rows="6" animated /></section>

    <section v-else-if="loadFailed" class="content-panel editor-placeholder">
      <el-result icon="error" title="Agent 加载失败" :sub-title="detailError">
        <template #extra>
          <el-button type="primary" @click="reload">重试</el-button>
          <el-button @click="router.push('/agents')">返回列表</el-button>
        </template>
      </el-result>
    </section>

    <section v-else-if="!creating && !agent" class="content-panel editor-placeholder">
      <el-result icon="warning" title="未找到 Agent" data-testid="agent-not-found">
        <template #extra><el-button type="primary" @click="router.push('/agents')">返回列表</el-button></template>
      </el-result>
    </section>

    <template v-else>
      <header class="editor-head">
        <div class="editor-head__top">
          <button type="button" class="editor-head__back" aria-label="返回 Agent 列表" data-action="back-to-agents" @click="router.push('/agents')">‹</button>
          <span class="editor-head__mark" aria-hidden="true">{{ mark }}</span>
          <h2 class="editor-head__title">{{ title }}</h2>
          <StatusTag v-if="agent" v-bind="availabilityOf(agent)" />
          <span v-if="activeVersion" class="editor-head__version">v{{ activeVersion }}</span>
          <span v-if="saveStatus.text && canManage && !creating" class="editor-head__save" :class="`is-${saveStatus.tone}`" role="status" aria-live="polite" data-testid="draft-save-status">{{ saveStatus.text }}</span>
          <el-button v-if="editor.state.value === 'conflict'" size="small" @click="refreshAgent().then(editor.reload)">重新载入</el-button>
          <span class="editor-head__spacer" />
          <el-button
            v-if="canManage && activeVersion && agent"
            :loading="statusSaving" :data-action="agent.status === 'disabled' ? 'enable-agent' : 'disable-agent'"
            :type="agent.status === 'disabled' ? 'primary' : 'default'" @click="changeAvailability"
          >{{ agent.status === 'disabled' ? '启用' : '停用' }}</el-button>
        </div>

        <nav v-if="fresh" class="editor-steps" aria-label="配置步骤">
          <template v-for="(step, index) in AGENT_CONFIG_SECTIONS" :key="step.id">
            <span v-if="index" class="editor-steps__line" :class="{ 'is-done': stepDone(AGENT_CONFIG_SECTIONS[index - 1]!.id) }" aria-hidden="true" />
            <button
              type="button" class="editor-step"
              :class="{ 'is-current': currentSection === step.id, 'is-done': stepDone(step.id) && currentSection !== step.id, 'is-error': stepError(step.id) }"
              :aria-current="currentSection === step.id ? 'step' : undefined" :disabled="creating && step.id !== 'basic' && busy"
              :data-step="step.id" @click="goTo(step.id)"
            >
              <span class="editor-step__index" aria-hidden="true">{{ stepDone(step.id) && currentSection !== step.id ? '✓' : index + 1 }}</span>
              {{ step.label }}
            </button>
          </template>
        </nav>

        <nav v-else class="editor-tabs" role="tablist" aria-label="Agent 分区">
          <template v-for="(section, index) in sections" :key="section.id">
            <span v-if="section.id === AGENT_OPS_SECTIONS[0].id" class="editor-tabs__divider" aria-hidden="true" />
            <button
              :id="`agent-tab-${section.id}`" type="button" role="tab" class="editor-tab"
              :class="{ 'is-active': currentSection === section.id, 'is-ops': index >= AGENT_CONFIG_SECTIONS.length }"
              :aria-selected="currentSection === section.id" :tabindex="currentSection === section.id ? 0 : -1"
              @click="goTo(section.id)" @keydown="onTabKeydown($event, index)"
            >
              {{ section.label }}
              <span v-if="changed.has(section.id)" class="editor-tab__dot" :aria-label="section.id === 'release' ? '有待发布的修改' : '有修改'" data-testid="tab-changed" />
            </button>
          </template>
        </nav>
      </header>

      <el-alert
        v-if="canManage && editor.message.value && ['conflict', 'error', 'invalid'].includes(editor.state.value)"
        :type="editor.state.value === 'invalid' ? 'warning' : 'error'" :closable="false" show-icon :title="editor.message.value"
      />

      <main class="editor-body">
        <div v-if="visited.has('basic')" v-show="currentSection === 'basic'"><AgentBasicStep /></div>
        <div v-if="visited.has('soul') && agent" v-show="currentSection === 'soul'"><AgentSoulStep /></div>
        <div v-if="visited.has('capabilities') && agent" v-show="currentSection === 'capabilities'"><AgentCapabilityStep :agent-id="agent.id" /></div>
        <div v-if="visited.has('access') && agent" v-show="currentSection === 'access'">
          <AgentAudienceStep ref="audienceStep" :agent="agent" :can-manage="canManage" :embedded="fresh" @updated="onAccessUpdated" />
        </div>
        <AgentReleasePanel
          v-if="visited.has('release') && agent" v-show="currentSection === 'release'"
          :agent-id="agent.id" :active="currentSection === 'release'"
          @goto="goTo" @published="onPublished" @changed="refreshAgent()"
        />
        <section v-if="currentSection === 'routines' && agent" class="content-panel ops-card" aria-label="主动任务">
          <AgentRoutinePanel :agent-id="agent.id" :can-manage="canManage" />
        </section>
        <section v-if="currentSection === 'experience' && agent" class="content-panel ops-card">
          <AgentExperiencePanel :agent-id="agent.id" :can-manage="canManage" />
        </section>
        <section v-if="currentSection === 'versions' && agent" class="content-panel ops-card">
          <AgentVersionsPanel :agent-id="agent.id" :can-manage="canManage" />
        </section>
        <section v-if="currentSection === 'runs' && agent" class="content-panel ops-card">
          <AgentRunsPanel :agent-id="agent.id" />
        </section>

        <footer v-if="fresh && canManage && (previousStep || nextStep)" class="editor-footer">
          <el-button v-if="previousStep" data-action="previous-step" @click="goTo(previousStep.id)">上一步</el-button>
          <span class="editor-footer__spacer" />
          <el-button v-if="nextStep" type="primary" :loading="busy" data-action="next-step" @click="goTo(nextStep.id)">下一步：{{ nextStep.label }}</el-button>
        </footer>
      </main>

      <el-dialog
        :model-value="Boolean(publishedResult)" title="发布完成" width="min(440px, calc(100vw - 32px))" append-to-body
        data-testid="publish-result" @close="closePublished"
      >
        <div class="publish-result">
          <span class="publish-result__check" aria-hidden="true">✓</span>
          <strong>v{{ publishedResult?.version }} 已成为当前版本</strong>
          <span v-if="publishedResult?.audience">{{ publishedResult.audience }}</span>
        </div>
        <template #footer>
          <a v-if="publishedResult?.includesActor" class="el-button el-button--primary is-plain publish-result__open" :href="workbenchAgentUrl(agentId)" target="_blank" rel="noopener">在员工端打开</a>
          <el-button type="primary" data-action="close-publish-result" @click="closePublished">完成</el-button>
        </template>
      </el-dialog>
    </template>
  </div>
</template>

<style scoped>
.agent-editor { width: 100%; gap: 12px; }
.editor-placeholder { min-height: 320px; padding: 24px; }
.editor-head { position: sticky; top: var(--dsh-topbar-height); z-index: 5; margin: -10px -14px 0; padding: 14px 24px 0; border-bottom: 1px solid var(--color-border); background: var(--color-bg-base); }
.editor-head__top { display: flex; align-items: center; gap: 10px; min-height: 40px; }
.editor-head__back { display: grid; width: 28px; height: 28px; place-items: center; border: 0; border-radius: var(--radius-button); color: var(--color-text-secondary); background: transparent; cursor: pointer; font-size: 22px; line-height: 1; }
.editor-head__back:hover { background: var(--color-bg-subtle); }
.editor-head__back:focus-visible { outline: 2px solid var(--color-primary); }
.editor-head__mark { display: grid; width: 34px; height: 34px; flex: 0 0 auto; place-items: center; border-radius: var(--radius-button); color: var(--color-bg-base); background: var(--color-primary); font-weight: var(--font-weight-heading); }
.editor-head__title { min-width: 0; margin: 0; overflow: hidden; color: var(--color-text-heading); font-size: var(--font-size-title); text-overflow: ellipsis; white-space: nowrap; }
.editor-head__version { color: var(--color-text-muted); font-family: monospace; font-size: var(--font-size-caption); }
.editor-head__save { font-size: var(--font-size-badge); }
.editor-head__save.is-success { color: var(--color-success); }
.editor-head__save.is-info { color: var(--color-text-muted); }
.editor-head__save.is-warning { color: var(--color-warning-strong); }
.editor-head__save.is-danger { color: var(--color-danger); }
.editor-head__spacer { flex: 1; }
.editor-steps { display: flex; align-items: center; gap: 0; padding: 12px 0 14px 38px; }
.editor-steps__line { width: 36px; height: 1px; flex: 0 1 36px; margin: 0 8px; background: var(--color-border); }
.editor-steps__line.is-done { background: var(--color-success); }
.editor-step { display: inline-flex; align-items: center; gap: 8px; padding: 4px 6px; border: 0; border-radius: var(--radius-button); color: var(--color-text-secondary); background: transparent; cursor: pointer; font-size: var(--font-size-caption); white-space: nowrap; }
.editor-step:hover:not(:disabled) { color: var(--color-text-heading); }
.editor-step:focus-visible { outline: 2px solid var(--color-primary); }
.editor-step:disabled { cursor: not-allowed; opacity: 0.6; }
.editor-step__index { display: inline-grid; width: 22px; height: 22px; place-items: center; border: 1px solid var(--color-border-strong); border-radius: 50%; font-size: var(--font-size-badge); font-weight: var(--font-weight-title); }
.editor-step.is-current { color: var(--color-text-heading); font-weight: var(--font-weight-title); }
.editor-step.is-current .editor-step__index { border-color: var(--color-primary); color: var(--color-bg-base); background: var(--color-primary); }
.editor-step.is-done .editor-step__index { border-color: var(--color-success); color: var(--color-success); }
.editor-step.is-error .editor-step__index { border-color: var(--color-danger); color: var(--color-danger); }
.editor-tabs { display: flex; align-items: center; gap: 4px; margin-top: 6px; padding-left: 38px; overflow-x: auto; }
.editor-tabs__divider { width: 1px; height: 16px; flex: 0 0 auto; margin: 0 10px; background: var(--color-border-strong); }
.editor-tab { position: relative; display: inline-flex; align-items: center; gap: 6px; padding: 10px 10px 11px; border: 0; border-bottom: 2px solid transparent; color: var(--color-text-secondary); background: transparent; cursor: pointer; font-size: var(--font-size-body); white-space: nowrap; }
.editor-tab.is-ops { color: var(--color-text-muted); font-size: var(--font-size-caption); }
.editor-tab:hover { color: var(--color-text-heading); }
.editor-tab:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.editor-tab.is-active { border-bottom-color: var(--color-primary); color: var(--color-text-heading); font-weight: var(--font-weight-title); }
.editor-tab__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-primary); }
.editor-body { display: flex; min-width: 0; flex-direction: column; gap: 12px; }
.ops-card { padding: 18px; }
.editor-footer { position: sticky; bottom: 0; z-index: 4; display: flex; align-items: center; gap: 8px; margin: 0 -14px -18px; padding: 12px 24px; border-top: 1px solid var(--color-border); background: var(--color-bg-base); }
.editor-footer__spacer { flex: 1; }
.publish-result { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 8px 0; color: var(--color-text-secondary); text-align: center; }
.publish-result strong { color: var(--color-text-heading); font-size: var(--font-size-heading); }
.publish-result__check { display: grid; width: 44px; height: 44px; place-items: center; border-radius: 50%; color: var(--color-success-strong); background: var(--color-success-light); font-size: 22px; }
.publish-result__open { text-decoration: none; }
@media (max-width: 860px) {
  .editor-steps { overflow-x: auto; padding-left: 0; }
  .editor-tabs { padding-left: 0; }
}
</style>

<style>
/* 运营分区的面板共用的标题样式（子组件不带作用域前缀）。 */
.agent-editor .detail-section__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.agent-editor .detail-section__head h3 { margin: 0; color: var(--color-text-heading); font-size: var(--font-size-heading); }
.agent-editor .detail-section__head p { max-width: 760px; margin: 6px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-caption); line-height: 1.6; }
</style>
