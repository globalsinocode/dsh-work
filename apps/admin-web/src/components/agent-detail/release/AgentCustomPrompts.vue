<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { adminApi } from '@/api/client'
import { AGENT_RELEASE_LIMITS } from '@/composables/use-agent-draft'
import type { AgentReleaseOverview } from '@/types/domain'

/** 自定义测试问题：属于 Agent、跨版本复用；有未保存修改时不能开始验证（通过 v-model:dirty 告知父组件）。 */
const props = defineProps<{
  agentId: string
  saved: Array<{ id: string; prompt: string }>
  canEdit: boolean
}>()
const emit = defineEmits<{ saved: [overview: AgentReleaseOverview] }>()
const dirty = defineModel<boolean>('dirty', { default: false })

const prompts = ref<string[]>(props.saved.map(item => item.prompt))
const saving = ref(false)

const isDirty = computed(() => props.saved.length !== prompts.value.length
  || props.saved.some((item, index) => item.prompt !== prompts.value[index]))
const valid = computed(() => prompts.value.length <= AGENT_RELEASE_LIMITS.maxTestCases
  && prompts.value.every(prompt => prompt.trim() && prompt.length <= AGENT_RELEASE_LIMITS.maxTestCaseChars))

watch(isDirty, value => { dirty.value = value }, { immediate: true })
// 服务端内容变化时只在本地没有未保存修改时覆盖输入框；用户把问题删空但未保存时不回填旧值。
watch(() => props.saved, (next, previous) => {
  const wasDirty = previous ? previous.length !== prompts.value.length
    || previous.some((item, index) => item.prompt !== prompts.value[index]) : false
  if (!wasDirty) prompts.value = next.map(item => item.prompt)
})

function add() {
  if (prompts.value.length < AGENT_RELEASE_LIMITS.maxTestCases) prompts.value.push('')
}

async function save() {
  if (!valid.value) return
  saving.value = true
  try {
    const overview = await adminApi.replaceAgentTestCases(props.agentId, prompts.value.map(prompt => prompt.trim()))
    prompts.value = overview.testCases.map(item => item.prompt)
    emit('saved', overview)
    ElMessage.success('自定义测试问题已保存，下一次验证生效')
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '自定义测试问题保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="custom-prompts">
    <h4>自定义测试问题 <small class="hint">{{ prompts.length }}/{{ AGENT_RELEASE_LIMITS.maxTestCases }} · 属于 Agent，跨版本复用</small></h4>
    <div v-for="(_, index) in prompts" :key="index" class="custom-prompts__row">
      <el-input v-model="prompts[index]" type="textarea" :rows="2" :maxlength="AGENT_RELEASE_LIMITS.maxTestCaseChars" :disabled="!canEdit" :aria-label="`自定义测试问题 ${index + 1}`" />
      <el-button v-if="canEdit" text type="danger" @click="prompts.splice(index, 1)">删除</el-button>
    </div>
    <div v-if="canEdit" class="custom-prompts__actions">
      <el-button size="small" :disabled="prompts.length >= AGENT_RELEASE_LIMITS.maxTestCases" @click="add">添加问题</el-button>
      <el-button size="small" type="primary" plain :loading="saving" :disabled="!isDirty || !valid" @click="save">保存测试问题</el-button>
    </div>
  </div>
</template>

<style scoped src="./release-card.css"></style>
<style scoped>
.custom-prompts { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--color-border); }
.custom-prompts h4 { margin: 0 0 8px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.custom-prompts__row { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
.custom-prompts__actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
