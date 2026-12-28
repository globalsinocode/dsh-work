<script setup lang="ts">
import { computed, nextTick, reactive, ref } from 'vue'
import { QuestionFilled } from '@element-plus/icons-vue'

import UserQuestionField from '@/components/conversation/UserQuestionField.vue'
import type { AgentUserQuestionItem, GroupQuestion, QuestionResponse } from '@/types/domain'
import type { UserQuestionResponse } from '@/utils/user-question-answer'

/**
 * 群聊里 Agent 的提问（GC-S3，功能规则 2.5）：全体成员可见。原提问者直接作答，其他人先点“我来回答”再替对方确认；
 * 受理后不显示标题，选项旁是作答的人。没点发送的内容只留在本组件里，时间线刷新不丢。
 */
const props = defineProps<{
  question: GroupQuestion
  viewerId: string
  /** 提问的 Agent；直接回复的正文开头有对它的 @，显示时去掉。 */
  agentName: string | null
  /** 能在群里发言且能使用提问的 Agent；否则只显示问题。 */
  canAnswer: boolean
  sending: boolean
}>()
const emit = defineEmits<{ answer: [responses: QuestionResponse[]] }>()

const root = ref<HTMLElement>()
const opened = ref(false)
const drafts = reactive<Record<string, UserQuestionResponse>>({})

const mine = computed(() => props.question.askedUserId === props.viewerId)
const answer = computed(() => props.question.answer)
const editing = computed(() => !answer.value && props.canAnswer && (mine.value || opened.value))
const directText = computed(() => {
  const text = answer.value?.text
  return text ? (props.agentName && text.replace(`@${props.agentName}`, '').trim()) || text : ''
})

function response(item: AgentUserQuestionItem): UserQuestionResponse {
  if (!answer.value) return drafts[item.id] ?? { selected: [], custom: '' }
  const given = answer.value.responses.find(entry => entry.id === item.id)
  return { selected: given?.selected ?? [], custom: given?.note ?? '' }
}

const responses = computed<QuestionResponse[]>(() => props.question.questions.flatMap((item) => {
  const draft = drafts[item.id]
  const note = draft?.custom.trim() ?? ''
  return draft && (draft.selected.length || note) ? [{ id: item.id, selected: draft.selected, note }] : []
}))

async function open() {
  opened.value = true
  await nextTick()
  root.value?.querySelector<HTMLElement>('.user-question button, .user-question input')?.focus()
}

function submit() {
  if (editing.value && !props.sending && responses.value.length) emit('answer', responses.value)
}
</script>

<template>
  <section ref="root" class="group-question" :aria-label="answer ? '已回答的提问' : 'Agent 的提问'" data-testid="group-question">
    <h3 v-if="!answer" class="group-question__title">
      <el-icon aria-hidden="true"><QuestionFilled /></el-icon>{{ mine ? '需要你确认' : `等${question.askedUserName}确认` }}
    </h3>
    <template v-if="answer || editing">
      <UserQuestionField
        v-for="item in question.questions"
        :key="item.id"
        :question="item"
        :answerable="editing"
        :answered-by="answer?.userName"
        :model-value="response(item)"
        @update:model-value="value => { drafts[item.id] = value }"
        @submit="submit"
      />
      <p v-if="answer && directText" class="group-question__text">{{ answer.userName }}：{{ directText }}</p>
      <el-button
        v-if="editing"
        class="group-question__submit"
        type="primary"
        :loading="sending"
        :disabled="!responses.length"
        @click="submit"
      >{{ mine ? '发送回答' : `替${question.askedUserName}确认` }}</el-button>
    </template>
    <template v-else>
      <strong v-for="item in question.questions" :key="item.id" class="group-question__closed">{{ item.question }}</strong>
      <el-button v-if="canAnswer" class="group-question__open" @click="open">我来回答</el-button>
    </template>
  </section>
</template>

<style scoped>
.group-question { display: flex; max-width: 760px; flex-direction: column; gap: 12px; margin-top: 14px; padding: 16px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel); }
.group-question__title { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); font-weight: 500; }
.group-question__title .el-icon { color: var(--dsh-color-brand); font-size: var(--dsh-font-size-caption); }
.group-question__closed { color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); font-weight: 600; line-height: 1.6; overflow-wrap: anywhere; }
.group-question__text { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-caption); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-line; }
.group-question__open { align-self: flex-start; min-height: 40px; }
.group-question__submit { align-self: flex-end; min-height: 40px; }
.group-question .user-question + .user-question { padding-top: 12px; border-top: 1px solid var(--dsh-color-border); }
</style>
