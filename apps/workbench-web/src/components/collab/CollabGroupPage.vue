<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import CollabGroupHeader from './CollabGroupHeader.vue'
import CollabGroupTimeline from './CollabGroupTimeline.vue'
import type { WorkspaceFile } from '@/types/domain'
import WorkspaceEntryView from '@/views/WorkspaceEntryView.vue'

/**
 * 协作模式群组（S5d，D20 / D30）：群组即项目空间。内容区就是 A 的项目空间详情（同一组件，
 * collab 布局）——任务、文件、成果、档案页签、任务详情、执行详情、信息栏与各弹窗没有第二份
 * 实现；本组件只提供 B 的头部与“对话”页签的群聊时间线。
 */
const props = defineProps<{ workspaceId: string }>()
const emit = defineEmits<{ back: [] }>()
const route = useRoute()
const router = useRouter()

const infoOpen = computed(() => route.query.info === '1')
const addMembersRequest = ref(0)
const createTaskRequest = ref(0)
/** “拆解项目”：切到对话页签，在群聊输入框填好 @群助手 的请求，由人发送（方案 14.4）。 */
const draftRequest = ref<{ seq: number; text: string } | null>(null)
let draftSeq = 0
const pendingFile = ref<WorkspaceFile | null>(null)
const focusSessionId = computed(() => typeof route.query.session === 'string' ? route.query.session : undefined)
/** 通知带来的执行与消息：时间线定位后清掉参数，再点同一条通知仍会定位（GC-S2、GC-S5）。 */
const focusMessageId = computed(() => typeof route.query.message === 'string' ? route.query.message : undefined)
const focusRunId = computed(() => typeof route.query.run === 'string' ? route.query.run : undefined)

function withQuery(patch: Record<string, string | undefined>) {
  const query = { ...route.query }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete query[key]
    else query[key] = value
  }
  return query
}

function setInfoOpen(open: boolean) {
  if (open === infoOpen.value) return
  void router.replace({ query: withQuery({ info: open ? '1' : undefined }) })
}

/** 切换页签回到群组首页（离开任务详情或执行详情），对话页签不写参数。 */
function selectTab(tab: string) {
  return router.replace({
    name: 'collab-group-chat',
    params: { id: props.workspaceId },
    query: withQuery({ tab: tab === 'chat' ? undefined : tab, session: undefined }),
  })
}

/** 先切到对话页签，群聊输入框可见后再填入草稿（隐藏时无法聚焦）。 */
async function planProject(plannerName: string) {
  await selectTab('chat')
  await nextTick()
  draftSeq += 1
  draftRequest.value = { seq: draftSeq, text: `@${plannerName} 按项目目标拆解任务，直接加到任务列表` }
}

function useFile(file: WorkspaceFile) {
  pendingFile.value = file
  void selectTab('chat')
}
</script>

<template>
  <div class="collab-group-page">
    <WorkspaceEntryView
      :key="workspaceId"
      :info-open="infoOpen"
      :add-members-request="addMembersRequest"
      :create-task-request="createTaskRequest"
      @update:info-open="setInfoOpen"
      @use-file="useFile"
    >
      <template #header="scope">
        <CollabGroupHeader
          v-bind="scope"
          :info-open="infoOpen"
          @select-tab="tab => void selectTab(tab)"
          @add-member="addMembersRequest += 1"
          @create-task="createTaskRequest += 1"
          @plan-project="planProject"
          @toggle-info="setInfoOpen(!infoOpen)"
          @back="emit('back')"
        />
      </template>
      <template #chat="scope">
        <CollabGroupTimeline
          :workspace-id="workspaceId"
          :can-write="scope.canWrite"
          :archived="scope.archived"
          :mention-options="scope.mentionOptions"
          :planner-member-id="scope.plannerMemberId"
          :colleague-options="scope.colleagueOptions"
          :focus-session-id="focusSessionId"
          :focus-run-id="focusRunId"
          :focus-message-id="focusMessageId"
          :pending-file="pendingFile"
          :draft-request="draftRequest"
          :refresh-request="scope.refreshRequest"
          @clear-file="pendingFile = null"
          @draft-applied="draftRequest = null"
          @focused="router.replace({ query: withQuery({ run: undefined, message: undefined }) })"
          @open-brief="setInfoOpen(true)"
        />
      </template>
    </WorkspaceEntryView>
  </div>
</template>

<style scoped>
.collab-group-page {
  height: 100%;
  min-height: 0;
}
</style>
