<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { AgentCapabilityDescriptor, AgentVersionRecord } from '@/types/domain'

/**
 * 查看某个版本的完整定义，并与当前版本逐项对比：有差异的字段高亮显示。
 * 选中的就是当前版本（或从未发布）时只展示内容，不做对比。
 */
const props = defineProps<{
  agentId: string
  /** 要查看的版本号；为空时对话框关闭。 */
  version: string | null
  /** 当前版本号；为空表示从未发布。 */
  activeVersion: string | null
}>()
const emit = defineEmits<{ close: [] }>()

const contentStore = useContentStore()
const selected = ref<AgentVersionRecord>()
const active = ref<AgentVersionRecord>()
const capabilities = ref<AgentCapabilityDescriptor[]>([])
const loading = ref(false)
const error = ref('')
const onlyChanges = ref(false)

const open = computed({
  get: () => Boolean(props.version),
  set: value => { if (!value) emit('close') },
})
const comparing = computed(() => Boolean(active.value && selected.value && active.value.id !== selected.value.id))

watch(() => [props.agentId, props.version, props.activeVersion] as const, async ([agentId, version, activeVersion]) => {
  selected.value = undefined
  active.value = undefined
  error.value = ''
  onlyChanges.value = false
  if (!version) return
  loading.value = true
  try {
    const [record, current, descriptors] = await Promise.all([
      adminApi.getAgentVersion(agentId, version),
      activeVersion && activeVersion !== version ? adminApi.getAgentVersion(agentId, activeVersion) : Promise.resolve(undefined),
      capabilities.value.length ? Promise.resolve(capabilities.value) : adminApi.getAgentCapabilities(),
    ])
    if (props.version !== version || props.agentId !== agentId) return
    selected.value = record
    active.value = current
    capabilities.value = descriptors
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取版本内容'
  } finally {
    loading.value = false
  }
}, { immediate: true })

function skillLabel(reference: string) {
  const [id, version] = reference.split('@')
  const skill = contentStore.skills.find(item => item.id === id)
  return `${skill?.name ?? id}${version ? ` v${version}` : ''}`
}

function describe(record: AgentVersionRecord) {
  const mcp = record.mcpScope?.mode === 'selected'
    ? record.mcpScope.connectorIds.map(id => contentStore.connectors.find(item => item.id === id)?.name ?? id).join('、') || '仅选定（未选择）'
    : '不使用 MCP'
  const enabled = capabilities.value.filter(item => record.capabilities?.[item.apiField]).map(item => item.label)
  return {
    name: record.name,
    description: record.description,
    welcomeMessage: record.welcomeMessage || '（按名称和说明自动生成）',
    examplePrompts: record.examplePrompts.join('\n') || '—',
    systemPrompt: record.systemPrompt,
    workInstructions: record.workInstructions || '—',
    skills: record.skills.map(skillLabel).join('\n') || '—',
    capabilities: enabled.join('、') || '均未开启',
    mcpScope: mcp,
    limits: `${record.timeoutSeconds} 秒 · ${record.maxToolCalls} 次工具调用 · ${record.maxOutputBytes.toLocaleString()} 字节输出`,
  }
}

const fieldLabels: Array<[keyof ReturnType<typeof describe>, string]> = [
  ['name', '名称'],
  ['description', '说明'],
  ['welcomeMessage', '欢迎语'],
  ['examplePrompts', '示例问题'],
  ['systemPrompt', 'SOUL.md'],
  ['workInstructions', 'AGENTS.md'],
  ['skills', 'Skill'],
  ['capabilities', '能力'],
  ['mcpScope', 'MCP 范围'],
  ['limits', '运行限制'],
]

const rows = computed(() => {
  if (!selected.value) return []
  const left = describe(selected.value)
  const right = active.value ? describe(active.value) : undefined
  return fieldLabels
    .map(([key, label]) => ({ key, label, value: left[key], current: right?.[key], changed: Boolean(right) && left[key] !== right?.[key] }))
    .filter(row => !onlyChanges.value || row.changed)
})
const changedCount = computed(() => {
  if (!selected.value || !active.value) return 0
  const left = describe(selected.value)
  const right = describe(active.value)
  return fieldLabels.filter(([key]) => left[key] !== right[key]).length
})
</script>

<template>
  <el-dialog v-model="open" :title="version ? `v${version} 的内容` : ''" width="min(960px, 96vw)" append-to-body data-testid="agent-version-compare">
    <el-skeleton v-if="loading" :rows="6" animated />
    <el-alert v-else-if="error" type="error" :closable="false" :title="error" />
    <template v-else-if="selected">
      <div class="compare-head">
        <p v-if="comparing" class="hint">与当前版本 v{{ activeVersion }} 对比：{{ changedCount ? `${changedCount} 项不同，已高亮` : '内容完全相同' }}。</p>
        <p v-else class="hint">{{ activeVersion === version ? '这是当前版本。' : '尚无当前版本可对比。' }}{{ selected.summary ? ` 变更说明：${selected.summary}` : '' }}</p>
        <el-checkbox v-if="comparing && changedCount" v-model="onlyChanges" data-action="only-changes">只看不同</el-checkbox>
      </div>
      <table class="compare-table">
        <thead>
          <tr>
            <th scope="col">字段</th>
            <th scope="col">v{{ selected.version }}</th>
            <th v-if="comparing" scope="col">当前 v{{ activeVersion }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key" :class="{ 'compare-table__row--changed': row.changed }" :data-field="row.key" :data-changed="row.changed || undefined">
            <th scope="row">{{ row.label }}</th>
            <td><pre>{{ row.value }}</pre></td>
            <td v-if="comparing"><pre>{{ row.current }}</pre></td>
          </tr>
        </tbody>
      </table>
    </template>
  </el-dialog>
</template>

<style scoped>
.compare-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
.hint { margin: 0; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.compare-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--font-size-caption); }
.compare-table th, .compare-table td { padding: 8px 10px; border-bottom: 1px solid var(--color-border); text-align: left; vertical-align: top; }
.compare-table thead th { color: var(--color-text-muted); font-weight: var(--font-weight-badge); }
.compare-table tbody th { width: 110px; color: var(--color-text-secondary); font-weight: var(--font-weight-badge); }
.compare-table pre { max-height: 240px; margin: 0; overflow: auto; font-family: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.compare-table__row--changed td, .compare-table__row--changed th { background: var(--color-warning-light); }
@media (max-width: 700px) { .compare-table tbody th { width: 72px; } }
</style>
