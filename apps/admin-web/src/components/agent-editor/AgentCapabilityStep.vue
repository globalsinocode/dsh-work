<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { adminApi } from '@/api/client'
import { AGENT_DRAFT_BOUNDS, useAgentDraftEditor } from '@/composables/use-agent-draft'
import { useContentStore } from '@/stores/content'
import type { AgentAccess, AgentCapabilityDescriptor, ConnectorDefinition, RuntimeLimit } from '@/types/domain'
import { recommendByText } from '@/utils/capability-recommend'
import { toVisibilityInput } from '@/utils/visibility'
import AgentModelSelect from './AgentModelSelect.vue'
import CapabilityPicker, { type FixedPickerItem, type PickerItem } from './CapabilityPicker.vue'

/**
 * 能力：Skill、MCP 连接、高级配置（能力开关、运行限制）与模型四块切换。
 * 开启即批准（RO6 修订）：保存草稿时服务端直接批准编辑人自己能用的能力；其余显示“待批准”，由平台管理员在这里批准。
 */
const props = defineProps<{ agentId: string }>()

type Pane = 'skills' | 'mcp' | 'advanced' | 'model'
const pane = ref<Pane>('skills')

const editor = useAgentDraftEditor()
const form = editor.form
const contentStore = useContentStore()
const readonly = computed(() => !editor.canEdit.value)

const capabilities = ref<AgentCapabilityDescriptor[]>([])
const capabilityError = ref(false)
async function loadCapabilities() {
  capabilityError.value = false
  try {
    capabilities.value = await adminApi.getAgentCapabilities()
  } catch {
    capabilityError.value = true
  }
}

const access = ref<AgentAccess>()
const approving = ref('')
async function loadAccess() {
  if (!props.agentId) return
  try {
    access.value = await adminApi.getAgentAccess(props.agentId)
  } catch {
    access.value = undefined
  }
}
const approvals = computed(() => new Map((access.value?.capabilities ?? []).map(item => [item.key, item.approved])))
/** 已声明但未批准的能力；未出现在清单中（还没保存）的不算待批准。 */
function pending(key: string) {
  return approvals.value.get(key) === false
}

async function setApproval(key: string, approved: boolean) {
  const current = access.value
  if (!current || approving.value) return
  if (!approved) {
    // 撤销批准立即生效：推进执行身份的授权版本，排队中的执行在执行前复核。
    const label = current.capabilities.find(item => item.key === key)?.label ?? key
    try {
      await ElMessageBox.confirm(`立即生效，之后的执行不再${key === 'knowledge' ? '检索企业知识库' : `使用“${label}”`}。`, `关闭“${label}”？`,
        { confirmButtonText: '关闭', cancelButtonText: '取消', type: 'warning' })
    } catch {
      return
    }
  }
  const keys = current.capabilities.filter(item => item.approved && item.key !== key).map(item => item.key)
  approving.value = key
  try {
    access.value = await adminApi.updateAgentAccess(props.agentId, {
      expectedRevision: current.revision,
      visibility: toVisibilityInput(current.visibility),
      approvedCapabilities: approved ? [...keys, key] : keys,
      principalStatus: current.principalStatus,
    })
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '批准失败')
    await loadAccess()
  } finally {
    approving.value = ''
  }
}

const runtimeLimit = ref<RuntimeLimit | null>(null)
onMounted(async () => {
  void loadCapabilities()
  void loadAccess()
  try {
    const limits = await adminApi.getRuntimeLimits()
    runtimeLimit.value = limits.reduce<RuntimeLimit | null>((shortest, item) => !shortest || item.timeoutSeconds < shortest.timeoutSeconds ? item : shortest, null)
  } catch {
    runtimeLimit.value = null
  }
})
// 草稿保存后服务端可能已批准新开启的能力：重新读取批准状态。
watch(() => editor.savedAt.value, () => { void loadAccess() })
watch(() => props.agentId, () => { void loadAccess() })

const agentText = computed(() => `${form.name} ${form.description}`)

// ---- Skill ----
const publishedSkills = computed(() => contentStore.skills.filter(skill => Boolean(skill.activeVersion) && skill.status !== 'disabled'))
const skillItems = computed<PickerItem[]>(() => publishedSkills.value.map(skill => {
  const pinned = form.skills.find(ref => ref.split('@')[0] === skill.id)
  const pinnedVersion = pinned?.split('@')[1]
  return {
    value: pinned ?? `${skill.id}@${skill.activeVersion}`,
    label: skill.name,
    category: skill.category || '其他',
    description: skill.description,
    tag: pinnedVersion && pinnedVersion !== skill.activeVersion ? `v${pinnedVersion}` : undefined,
  }
}))
const skillRecommended = computed(() => recommendByText(agentText.value, skillItems.value,
  item => `${item.label} ${item.description ?? ''} ${item.category}`).map(item => item.value))
const restrictedSkills = computed(() => new Set(publishedSkills.value
  .filter(skill => skill.visibility && !skill.visibility.all).map(skill => skill.id)))
/** 只为这个 Agent 装配的平台内置 Skill（如应用开发专家的 Ferry 方法）：运行时自动带上，不在 Skill 库里。 */
const dedicatedBuiltinSkills = computed<FixedPickerItem[]>(() => {
  const status = contentStore.builtinSkills
  if (!status || !props.agentId) return []
  const disabled = new Set(status.disabledBuiltinSkills)
  return status.skills
    .filter(skill => skill.agentId === props.agentId && !disabled.has(skill.id))
    .map(skill => ({
      value: skill.id,
      label: skill.name,
      category: status.scenarios.find(item => item.id === skill.scenario)?.label ?? skill.scenario,
    }))
})
function skillLabel(value: string) {
  const id = value.split('@')[0]
  return contentStore.skills.find(skill => skill.id === id)?.name ?? value
}

// ---- MCP ----
const mcpConnectors = computed(() => contentStore.connectors.filter(connector => connector.protocol === 'mcp'))
const statusLabel: Record<ConnectorDefinition['status'], string> = { healthy: '', degraded: '异常', offline: '离线', disabled: '已停用' }
const mcpItems = computed<PickerItem[]>(() => mcpConnectors.value.map(connector => ({
  value: connector.id,
  label: connector.name,
  category: connector.system || '其他',
  description: connector.scopeDescription,
  disabled: connector.status !== 'healthy',
  tag: statusLabel[connector.status] || undefined,
})))
const mcpRecommended = computed(() => recommendByText(agentText.value, mcpItems.value.filter(item => !item.disabled),
  item => `${item.label} ${item.description ?? ''} ${item.category}`).map(item => item.value))
const selectedMcp = computed({
  get: () => (form.mcpScope.mode === 'selected' ? form.mcpScope.connectorIds : []),
  set: (ids: string[]) => {
    const next = [...new Set(ids)]
    form.mcpScope = next.length ? { mode: 'selected', connectorIds: next } : { mode: 'none', connectorIds: [] }
  },
})
function mcpConnector(id: string) {
  return mcpConnectors.value.find(connector => connector.id === id)
}
const inspectingMcp = ref<ConnectorDefinition | null>(null)
const mcpToolsOpen = ref(false)
function showMcpTools(id: string) {
  const connector = mcpConnector(id)
  if (!connector) return
  inspectingMcp.value = connector
  mcpToolsOpen.value = true
}

// ---- 高级配置 ----
function setCapability(field: string, enabled: boolean) {
  if ((form.capabilities[field] === true) === enabled) return
  form.capabilities = { ...form.capabilities, [field]: enabled }
}
const knowledgeApproved = computed(() => approvals.value.get('knowledge') === true)
const switchesOn = computed(() => capabilities.value.filter(item => form.capabilities[item.apiField] === true).length
  + (knowledgeApproved.value ? 1 : 0))
const switchesTotal = computed(() => capabilities.value.length + (access.value ? 1 : 0))
const effectiveTimeout = computed(() => runtimeLimit.value && form.timeoutSeconds > runtimeLimit.value.timeoutSeconds
  ? runtimeLimit.value : null)
const advancedSummary = computed(() => {
  const switches = switchesTotal.value && switchesOn.value === switchesTotal.value ? '能力全部开启' : `开启 ${switchesOn.value}/${switchesTotal.value}`
  return `${switches} · ${form.timeoutSeconds} 秒 · ${form.maxToolCalls} 次调用 · ${Math.round(form.maxOutputBytes / 1024)} KB`
})
const outputKb = computed({
  get: () => Math.round(form.maxOutputBytes / 1024),
  set: (value: number | undefined) => { form.maxOutputBytes = Math.round((value ?? 0) * 1024) },
})
const advancedError = computed(() => Boolean(editor.errors.timeoutSeconds || editor.errors.maxToolCalls || editor.errors.maxOutputBytes))

const panes = computed(() => [
  { id: 'skills' as const, label: 'Skill', count: form.skills.length + dedicatedBuiltinSkills.value.length },
  { id: 'mcp' as const, label: 'MCP 连接', count: selectedMcp.value.length },
  { id: 'advanced' as const, label: '高级配置', count: null, error: advancedError.value },
  { id: 'model' as const, label: '模型', count: null },
])

const recommendationsToAdd = computed(() => {
  if (pane.value === 'skills') return skillRecommended.value.filter(value => !form.skills.includes(value))
  if (pane.value === 'mcp') return mcpRecommended.value.filter(value => !selectedMcp.value.includes(value))
  return []
})
function addRecommendations() {
  if (pane.value === 'skills') form.skills = [...form.skills, ...recommendationsToAdd.value]
  else if (pane.value === 'mcp') selectedMcp.value = [...selectedMcp.value, ...recommendationsToAdd.value]
}

function kebab(key: string) {
  return key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
}
</script>

<template>
  <section class="content-panel cap-step" aria-label="能力">
    <header class="cap-step__head">
      <div class="cap-seg" role="tablist" aria-label="能力分类">
        <button
          v-for="item in panes" :id="`cap-tab-${item.id}`" :key="item.id" type="button" role="tab" class="cap-seg__item"
          :class="{ 'is-active': pane === item.id }" :aria-selected="pane === item.id" :aria-controls="`cap-pane-${item.id}`"
          @click="pane = item.id"
        >
          {{ item.label }}
          <span v-if="item.count !== null" class="cap-seg__count" :class="{ 'is-zero': !item.count }">{{ item.count }}</span>
          <span v-if="item.error" class="cap-seg__dot" aria-label="有错误" />
        </button>
      </div>
      <el-button v-if="!readonly && recommendationsToAdd.length" link type="primary" data-action="add-recommended" @click="addRecommendations">+ 添加推荐 {{ recommendationsToAdd.length }}</el-button>
      <span v-else-if="pane === 'advanced'" class="cap-step__summary" data-testid="advanced-summary">{{ advancedSummary }}</span>
    </header>

    <div v-show="pane === 'skills'" id="cap-pane-skills" role="tabpanel" aria-labelledby="cap-tab-skills">
      <CapabilityPicker v-model="form.skills" name="Skill" :items="skillItems" :recommended="skillRecommended" :fixed="dedicatedBuiltinSkills" :readonly="readonly" search-placeholder="搜索 Skill" :missing-label="skillLabel">
        <template #selected-extra="{ value }">
          <el-tooltip v-if="restrictedSkills.has(value.split('@')[0]!)" content="这个 Skill 只对部分员工可见；能用这个 Agent 的员工都会间接用到它" placement="top">
            <span class="cap-tag is-info">部分可见</span>
          </el-tooltip>
          <template v-if="pending(`skill:${value.split('@')[0]}`)">
            <span class="cap-tag is-warning">待批准</span>
            <el-button v-if="!readonly" link type="primary" size="small" :loading="approving === `skill:${value.split('@')[0]}`" @click="setApproval(`skill:${value.split('@')[0]}`, true)">批准</el-button>
          </template>
        </template>
      </CapabilityPicker>
    </div>

    <div v-show="pane === 'mcp'" id="cap-pane-mcp" role="tabpanel" aria-labelledby="cap-tab-mcp">
      <CapabilityPicker v-model="selectedMcp" name="MCP" :items="mcpItems" :recommended="mcpRecommended" :readonly="readonly" search-placeholder="搜索 MCP 或系统名">
        <template #selected-extra="{ value }">
          <span v-if="mcpConnector(value) && mcpConnector(value)!.status !== 'healthy'" class="cap-tag is-danger">{{ statusLabel[mcpConnector(value)!.status] }}</span>
          <template v-if="pending(`mcp:${value}`)">
            <span class="cap-tag is-warning">待批准</span>
            <el-button v-if="!readonly" link type="primary" size="small" :loading="approving === `mcp:${value}`" @click="setApproval(`mcp:${value}`, true)">批准</el-button>
          </template>
          <el-button v-if="mcpConnector(value) && !['user_token', 'user_oauth'].includes(mcpConnector(value)!.authType)" link size="small" :aria-label="`查看 ${mcpConnector(value)!.name} 的工具`" @click="showMcpTools(value)">工具 {{ mcpConnector(value)!.mcp?.capabilityCount ?? 0 }}</el-button>
        </template>
      </CapabilityPicker>
    </div>

    <div v-show="pane === 'model'" id="cap-pane-model" role="tabpanel" aria-labelledby="cap-tab-model">
      <AgentModelSelect v-if="agentId" :agent-id="agentId" :readonly="readonly" :web-search-on="form.capabilities['webSearchEnabled'] === true" />
    </div>

    <div v-show="pane === 'advanced'" id="cap-pane-advanced" role="tabpanel" aria-labelledby="cap-tab-advanced" class="cap-advanced">
      <h4>能力开关</h4>
      <p v-if="capabilityError" class="cap-error" role="alert">
        能力开关读取失败。<el-button link type="primary" @click="loadCapabilities">重试</el-button>
      </p>
      <div class="cap-switches">
        <label v-for="item in capabilities" :key="item.key" class="cap-switch" :class="{ 'is-on': form.capabilities[item.apiField] === true }">
          <el-tooltip :content="item.description" placement="top" :show-after="300" popper-class="cap-switch__tip">
            <span class="cap-switch__label">{{ item.label }}</span>
          </el-tooltip>
          <template v-if="form.capabilities[item.apiField] === true && pending(`switch:${item.key}`)">
            <span class="cap-tag is-warning">待批准</span>
            <el-button v-if="!readonly" link type="primary" size="small" :loading="approving === `switch:${item.key}`" @click.prevent="setApproval(`switch:${item.key}`, true)">批准</el-button>
          </template>
          <el-switch
            :model-value="form.capabilities[item.apiField] === true" :disabled="readonly" :aria-label="item.switchLabel"
            :data-testid="`agent-capability-${kebab(item.key)}-switch`"
            @update:model-value="(value: string | number | boolean) => setCapability(item.apiField, value === true)"
          />
        </label>
        <label v-if="access" class="cap-switch" :class="{ 'is-on': knowledgeApproved }">
          <span class="cap-switch__label">检索企业知识库</span>
          <el-switch
            :model-value="knowledgeApproved" :disabled="readonly" :loading="approving === 'knowledge'" aria-label="检索企业知识库"
            data-testid="agent-capability-knowledge-switch"
            @update:model-value="(value: string | number | boolean) => setApproval('knowledge', value === true)"
          />
        </label>
      </div>

      <h4>运行限制</h4>
      <el-form label-position="top" class="cap-limits" @submit.prevent>
        <el-form-item label="超时（秒）" :error="editor.errors.timeoutSeconds">
          <el-input-number v-model="form.timeoutSeconds" :min="AGENT_DRAFT_BOUNDS.timeoutSeconds.min" :max="AGENT_DRAFT_BOUNDS.timeoutSeconds.max" :step="30" :disabled="readonly" controls-position="right" aria-label="超时（秒）" />
          <small v-if="effectiveTimeout" class="cap-warning" data-testid="agent-effective-timeout">实际 {{ effectiveTimeout.timeoutSeconds }} 秒（Runtime“{{ effectiveTimeout.name }}”上限）</small>
        </el-form-item>
        <el-form-item label="工具调用上限" :error="editor.errors.maxToolCalls">
          <el-input-number v-model="form.maxToolCalls" :min="AGENT_DRAFT_BOUNDS.maxToolCalls.min" :max="AGENT_DRAFT_BOUNDS.maxToolCalls.max" :disabled="readonly" controls-position="right" aria-label="工具调用上限" />
        </el-form-item>
        <el-form-item label="输出上限（KB）" :error="editor.errors.maxOutputBytes">
          <el-input-number v-model="outputKb" :min="Math.ceil(AGENT_DRAFT_BOUNDS.maxOutputBytes.min / 1024)" :max="Math.floor(AGENT_DRAFT_BOUNDS.maxOutputBytes.max / 1024)" :step="16" :disabled="readonly" controls-position="right" aria-label="输出上限（KB）" />
        </el-form-item>
      </el-form>
    </div>
  </section>

  <el-dialog v-model="mcpToolsOpen" :title="`工具清单 · ${inspectingMcp?.name ?? ''}`" width="min(680px, calc(100vw - 40px))" append-to-body>
    <el-empty v-if="!inspectingMcp?.mcp?.capabilities.length" description="暂无已发现工具" />
    <div v-for="tool in inspectingMcp?.mcp?.capabilities ?? []" :key="tool.name" class="mcp-tool">
      <strong>{{ tool.name }}</strong><p>{{ tool.description || '无描述' }}</p>
      <details><summary>输入 Schema</summary><pre>{{ JSON.stringify(tool.inputSchema, null, 2) }}</pre></details>
    </div>
  </el-dialog>
</template>

<style scoped>
.cap-step { padding: 16px 18px 18px; }
.cap-step__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.cap-step__summary { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.cap-seg { display: inline-flex; gap: 2px; padding: 3px; border-radius: var(--radius-button); background: var(--color-bg-subtle); }
.cap-seg__item { position: relative; display: inline-flex; align-items: center; gap: 6px; padding: 5px 14px; border: 0; border-radius: calc(var(--radius-button) - 2px); color: var(--color-text-secondary); background: transparent; cursor: pointer; font-size: var(--font-size-caption); }
.cap-seg__item:hover { color: var(--color-text-primary); }
.cap-seg__item:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
.cap-seg__item.is-active { color: var(--color-text-heading); background: var(--color-bg-base); box-shadow: 0 1px 2px rgb(0 0 0 / 8%); font-weight: var(--font-weight-title); }
.cap-seg__count { min-width: 18px; padding: 0 5px; border-radius: 999px; color: var(--color-primary); background: var(--color-primary-light); font-size: var(--font-size-micro); font-weight: var(--font-weight-title); line-height: 16px; text-align: center; }
.cap-seg__count.is-zero { color: var(--color-text-muted); background: var(--color-border); }
.cap-seg__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-danger); }
.cap-tag { flex: 0 0 auto; padding: 0 6px; border-radius: var(--radius-tag); font-size: var(--font-size-micro); line-height: 18px; }
.cap-tag.is-warning { color: var(--color-warning-strong); background: var(--color-warning-light); }
.cap-tag.is-danger { color: var(--color-danger-strong); background: var(--color-danger-light); }
.cap-tag.is-info { color: var(--color-text-secondary); background: var(--color-bg-subtle); }
.cap-advanced h4 { margin: 4px 0 10px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.cap-advanced h4 + .cap-error { margin-top: 0; }
.cap-switches { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 20px; }
.cap-switch { display: flex; align-items: center; gap: 8px; min-height: 42px; padding: 0 12px; border: 1px solid var(--color-border); border-radius: var(--radius-button); background: var(--color-bg-base); cursor: pointer; }
.cap-switch.is-on { border-color: var(--color-primary-light); background: var(--color-bg-subtle); }
.cap-switch__label { min-width: 0; flex: 1; overflow: hidden; color: var(--color-text-primary); font-size: var(--font-size-caption); text-overflow: ellipsis; white-space: nowrap; }
.cap-limits { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0 12px; }
.cap-limits :deep(.el-input-number) { width: 100%; }
.cap-limits :deep(.el-form-item__label) { color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.cap-warning { display: block; width: 100%; margin-top: 4px; color: var(--color-warning-strong); font-size: var(--font-size-badge); line-height: 1.4; }
.cap-error { color: var(--color-warning-strong); font-size: var(--font-size-caption); }
.mcp-tool { padding: 12px 0; border-bottom: 1px solid var(--color-border); }
.mcp-tool p { color: var(--color-text-secondary); }
.mcp-tool pre { max-height: 220px; overflow: auto; padding: 10px; background: var(--color-bg-subtle); }
@media (max-width: 860px) {
  .cap-switches, .cap-limits { grid-template-columns: 1fr; }
  .cap-step__head { flex-wrap: wrap; }
}
</style>

<style>
.cap-switch__tip { max-width: 360px; line-height: 1.6; }
</style>
