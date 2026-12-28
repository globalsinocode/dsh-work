<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import MemberPicker, { type MemberPickerItem, type MemberPickerLoader } from '@/components/MemberPicker.vue'
import { useContentStore } from '@/stores/content'
import type { Workspace } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 创建项目空间 / 新建群组（A、B 共用，方案 12.8 #4）：AI 同事与同事都可以先不选（GC-S4）。
 * 成员选择器与群组“添加成员”共用（MemberPicker）。
 */
const props = defineProps<{ modelValue: boolean; mode: 'work' | 'collab' }>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  created: [workspace: Workspace]
}>()

const PEOPLE_PAGE_SIZE = 30
const contentStore = useContentStore()
const name = ref('')
const description = ref('')
const selectedAgents = ref<MemberPickerItem[]>([])
const selectedPeople = ref<MemberPickerItem[]>([])
/** 群助手自动回复，默认开启（GC-S5）。 */
const autoReply = ref(true)
const submitting = ref(false)
let agentsFetch: Promise<void> | null = null

const visible = computed({
  get: () => props.modelValue,
  set: value => emit('update:modelValue', value),
})
const noun = computed(() => (props.mode === 'collab' ? '群组' : '项目空间'))
const title = computed(() => (props.mode === 'collab' ? '新建群组' : '创建项目空间'))
const trimmedName = computed(() => name.value.trim())
const nameValid = computed(() => trimmedName.value.length >= 2 && trimmedName.value.length <= 60)

/** AI 同事：员工可用的全部 AI 同事（每次打开刷新一次），按关键词在本地过滤。 */
const loadAgents: MemberPickerLoader = async ({ query }) => {
  agentsFetch ??= contentStore.refreshAgents().then(() => undefined)
  try {
    await agentsFetch
  } catch (cause) {
    agentsFetch = null
    throw cause instanceof Error ? cause : new Error('AI 同事加载失败')
  }
  const text = query?.toLowerCase() ?? ''
  const items = contentStore.agents
    .filter(agent => !text || `${agent.name} ${agent.description}`.toLowerCase().includes(text))
    .map(agent => ({ id: agent.id, name: agent.name, description: agent.description }))
  return { items, nextCursor: null }
}

/** 同事：服务端按关键词检索并分页，不含本人。 */
const loadPeople: MemberPickerLoader = async ({ query, cursor }) => {
  const page = await workbenchApi.listNewSpaceMemberCandidates({ query, cursor, limit: PEOPLE_PAGE_SIZE })
  return {
    items: page.items.map(person => ({ id: person.id, name: person.displayName, description: person.department })),
    nextCursor: page.nextCursor,
  }
}

/** 只有一位 AI 同事时默认选中。 */
function onAgentsLoaded(items: MemberPickerItem[]) {
  if (items.length === 1 && selectedAgents.value.length === 0) selectedAgents.value = [items[0]!]
}

function resetForm() {
  name.value = ''
  description.value = ''
  selectedAgents.value = []
  selectedPeople.value = []
  autoReply.value = true
}

watch(() => props.modelValue, open => {
  if (!open) return
  agentsFetch = null
}, { immediate: true })

async function submit() {
  if (!nameValid.value || submitting.value) return
  submitting.value = true
  const finalName = trimmedName.value
  const agentIds = selectedAgents.value.map(agent => agent.id)
  const memberUserIds = selectedPeople.value.map(person => person.id)
  try {
    const workspace = await contentStore.createTeamWorkspace({
      name: finalName,
      description: description.value.trim(),
      agentIds,
      memberUserIds,
      autoReply: autoReply.value,
    })
    ElMessage.success(`已创建${noun.value}“${finalName}”`)
    resetForm()
    visible.value = false
    emit('created', workspace)
  } catch (cause) {
    notifyActionFailure('创建', `${noun.value}“${finalName}”`, cause, '检查所选 AI 同事与同事是否仍可加入后重试。')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <el-dialog v-model="visible" :title="title" width="min(880px, calc(100vw - 32px))" append-to-body>
    <el-form label-position="top" @submit.prevent="submit">
      <el-form-item :label="`${noun}名称`" required>
        <el-input v-model="name" maxlength="60" show-word-limit :aria-label="`${noun}名称`" placeholder="例如：九月交付风险分析" />
      </el-form-item>
      <el-form-item label="说明">
        <el-input
          v-model="description"
          type="textarea"
          :rows="2"
          maxlength="120"
          show-word-limit
          aria-label="说明"
          placeholder="说明这个项目的目标与范围"
        />
      </el-form-item>
      <el-form-item label="成员">
        <MemberPicker
          v-model:agents="selectedAgents"
          v-model:people="selectedPeople"
          :active="modelValue"
          :load-agents="loadAgents"
          :load-people="loadPeople"
          @agents-loaded="onAgentsLoaded"
        />
      </el-form-item>
      <div class="create-space-auto-reply">
        <span id="create-space-auto-reply">群助手自动回复</span>
        <el-switch v-model="autoReply" aria-labelledby="create-space-auto-reply" />
      </div>
    </el-form>
    <template #footer>
      <el-button @click="visible = false">取消</el-button>
      <el-button type="primary" :disabled="!nameValid" :loading="submitting" @click="submit">
        {{ mode === 'collab' ? '创建群组' : '创建项目空间' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.create-space-auto-reply { display: flex; align-items: center; justify-content: space-between; color: var(--dsh-color-text); font-size: var(--dsh-font-size-body); }
</style>
