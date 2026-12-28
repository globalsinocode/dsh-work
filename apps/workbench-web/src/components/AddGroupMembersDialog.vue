<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import MemberPicker, { type MemberPickerItem, type MemberPickerLoader } from '@/components/MemberPicker.vue'
import { notifyActionFailure } from '@/utils/feedback'
import { knowledgePauseNotice } from '@/utils/knowledge-pause'

/**
 * 群组 / 项目空间“添加成员”：与新建群组同一个成员选择器。候选来自本空间（已加入的不出现）；
 * 成员权限相同，任一成员都可添加 AI 同事与同事。逐个加入，部分失败时列出未加入的对象。
 */
const props = defineProps<{
  workspaceId: string
  workspaceName: string
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ added: [] }>()

const PAGE_SIZE = 30
const selectedAgents = ref<MemberPickerItem[]>([])
const selectedPeople = ref<MemberPickerItem[]>([])
const submitting = ref(false)

const selectedCount = computed(() => selectedAgents.value.length + selectedPeople.value.length)

const loadAgents: MemberPickerLoader = async ({ query, cursor }) => {
  const page = await workbenchApi.listWorkspaceAgentCandidates(props.workspaceId, { query, cursor, limit: PAGE_SIZE })
  return {
    items: page.items.map(agent => ({ id: agent.agentId, name: agent.name, description: agent.description })),
    nextCursor: page.nextCursor,
  }
}

const loadPeople: MemberPickerLoader = async ({ query, cursor }) => {
  const page = await workbenchApi.listMemberCandidates(props.workspaceId, { query, cursor, limit: PAGE_SIZE })
  return {
    items: page.items.map(person => ({ id: person.id, name: person.displayName, description: person.department })),
    nextCursor: page.nextCursor,
  }
}

/** 选中的同事加入后会暂停检索的知识库：确认前列出，仍可继续添加。 */
const pauseNotice = ref('')
const checkingPause = ref(false)
let pauseCheck = 0
watch(() => selectedPeople.value.map(person => person.id).sort().join(), async () => {
  const check = ++pauseCheck
  checkingPause.value = true
  const notice = await knowledgePauseNotice(props.workspaceId, selectedPeople.value.map(person => person.id))
  if (check !== pauseCheck) return
  pauseNotice.value = notice
  checkingPause.value = false
})

watch(open, value => {
  if (!value) return
  selectedAgents.value = []
  selectedPeople.value = []
})

async function submit() {
  if (!selectedCount.value || submitting.value) return
  submitting.value = true
  const agents = [...selectedAgents.value]
  const people = [...selectedPeople.value]
  try {
    const failed: string[] = []
    let firstError: unknown
    for (const agent of agents) {
      try {
        await workbenchApi.addWorkspaceAgentMember(props.workspaceId, { agentId: agent.id })
      } catch (cause) {
        failed.push(agent.name)
        firstError ??= cause
      }
    }
    for (const person of people) {
      try {
        await workbenchApi.addWorkspaceMember(props.workspaceId, { userId: person.id, role: 'member' })
      } catch (cause) {
        failed.push(person.name)
        firstError ??= cause
      }
    }
    const added = agents.length + people.length - failed.length
    if (added) emit('added')
    if (failed.length) {
      notifyActionFailure('添加成员', `“${failed.join('、')}”`, firstError, added ? `其余 ${added} 位已加入；确认未加入的成员仍可加入后重试。` : '确认所选成员仍可加入后重试。')
      // 已加入的从已选中去掉，只留下未加入的，便于重试。
      selectedAgents.value = selectedAgents.value.filter(item => failed.includes(item.name))
      selectedPeople.value = selectedPeople.value.filter(item => failed.includes(item.name))
      return
    }
    ElMessage.success(`已添加 ${added} 位成员`)
    open.value = false
  } catch (cause) {
    notifyActionFailure('添加成员', `“${props.workspaceName}”`, cause, '稍后重试。')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <el-dialog v-model="open" title="添加成员" width="min(880px, calc(100vw - 32px))" append-to-body>
    <MemberPicker
      v-model:agents="selectedAgents"
      v-model:people="selectedPeople"
      :active="open"
      :load-agents="loadAgents"
      :load-people="loadPeople"
    />
    <p v-if="pauseNotice" class="add-members__pause" role="status" data-testid="knowledge-pause-notice">{{ pauseNotice }}</p>
    <template #footer>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :disabled="!selectedCount || checkingPause" :loading="submitting" @click="submit">
        添加{{ selectedCount ? ` ${selectedCount} 位` : '' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.add-members__pause { margin: 12px 0 0; color: var(--dsh-color-warning); font-size: var(--dsh-font-size-caption); }
</style>
