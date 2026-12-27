<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { adminApi } from '@/api/client'
import type { AgentModelOption, AgentModelSetting } from '@/types/domain'

/** Agent 使用的模型：属于 Agent 而非版本，确认后立即对新运行生效，不进入草稿。 */
const props = defineProps<{ agentId: string; readonly: boolean; webSearchOn: boolean }>()

/** 下拉框里“跟随平台默认”的值；接口中为 null。 */
const FOLLOW_DEFAULT = ''

const setting = ref<AgentModelSetting>()
const loadError = ref(false)
const saving = ref(false)

async function load() {
  const agentId = props.agentId
  loadError.value = false
  try {
    const value = await adminApi.getAgentModel(agentId)
    if (props.agentId === agentId) setting.value = value
  } catch {
    if (props.agentId !== agentId) return
    setting.value = undefined
    loadError.value = true
  }
}
watch(() => props.agentId, () => { setting.value = undefined; void load() }, { immediate: true })

const defaultLabel = computed(() => `跟随平台默认${setting.value?.defaultModel ? `（${setting.value.defaultModel.name}）` : ''}`)
const current = computed(() => effective(setting.value?.modelId ?? null))
/** 指定的模型不可用或缺少能力时提示；跟随平台默认时不提示。 */
const warnings = computed(() => {
  if (!setting.value?.modelId) return []
  if (!current.value?.available) return ['该模型已不可用，新运行会失败，请改用其他模型']
  return limitations(current.value)
})

function effective(modelId: string | null): AgentModelOption | null {
  if (!setting.value) return null
  return modelId ? setting.value.options.find(item => item.id === modelId) ?? null : setting.value.defaultModel
}

function limitations(model: AgentModelOption) {
  return [
    ...(props.webSearchOn && !model.webSearch ? ['不支持联网搜索'] : []),
    ...(model.imageInput ? [] : ['不能看图']),
  ]
}

async function change(value: string) {
  const modelId = value === FOLLOW_DEFAULT ? null : value
  if (!setting.value || saving.value || modelId === setting.value.modelId) return
  const target = effective(modelId)
  const limits = target ? limitations(target) : []
  try {
    await ElMessageBox.confirm(
      `立即生效，之后的新运行使用该模型。${limits.length ? `该模型${limits.join('、')}。` : ''}`,
      `改为“${modelId ? target?.name : defaultLabel.value}”？`,
      { confirmButtonText: '更换', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  const agentId = props.agentId
  saving.value = true
  try {
    const updated = await adminApi.setAgentModel(agentId, modelId)
    if (props.agentId === agentId) setting.value = updated
    ElMessage.success('已更换，立即生效')
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '更换模型失败')
    await load()
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="agent-model" aria-label="模型">
    <h4>模型</h4>
    <p v-if="loadError" class="agent-model__warning" role="alert">
      模型读取失败。<el-button link type="primary" @click="load">重试</el-button>
    </p>
    <template v-else-if="setting">
      <el-select
        class="agent-model__select" :model-value="setting.modelId ?? FOLLOW_DEFAULT" :empty-values="[null, undefined]" :disabled="readonly" :loading="saving"
        filterable aria-label="模型" data-testid="agent-model-select" @update:model-value="change"
      >
        <el-option :label="defaultLabel" :value="FOLLOW_DEFAULT" />
        <el-option v-for="item in setting.options" :key="item.id" :label="item.name" :value="item.id" :disabled="!item.available">
          <span class="agent-model__option"><span>{{ item.name }}</span><small>{{ item.providerName }}</small></span>
        </el-option>
      </el-select>
      <span v-if="warnings.length" class="agent-model__warning" data-testid="agent-model-warning">{{ warnings.join(' · ') }}</span>
    </template>
  </section>
</template>

<style scoped>
.agent-model { display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; margin-bottom: 20px; }
.agent-model h4 { flex: 0 0 100%; margin: 4px 0 10px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.agent-model__select { width: min(360px, 100%); }
.agent-model__option { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.agent-model__option small { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.agent-model__warning { margin: 0; color: var(--color-warning-strong); font-size: var(--font-size-badge); }
</style>
