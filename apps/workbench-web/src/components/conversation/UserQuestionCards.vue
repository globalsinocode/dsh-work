<script setup lang="ts">
import { computed, reactive } from 'vue'
import { QuestionFilled } from '@element-plus/icons-vue'

import UserQuestionField from '@/components/conversation/UserQuestionField.vue'
import type { AgentUserQuestion } from '@/types/domain'
import { composeUserQuestionAnswer, type UserQuestionResponse } from '@/utils/user-question-answer'

/**
 * Agent 向员工提问的卡片（功能规则 2.5）。员工点选选项或补充说明后“发送回答”，
 * 回答作为同一对话的下一条消息发出（只发事件，由调用方走既有发送入口）。
 * 只有最新一轮、本人可继续对话时可以作答；之后的轮次中卡片只读。
 */
const props = withDefaults(defineProps<{
  questions: AgentUserQuestion[]
  answerable?: boolean
  sending?: boolean
}>(), { answerable: false, sending: false })

const emit = defineEmits<{ answer: [prompt: string] }>()

const responses = reactive<Record<string, UserQuestionResponse>>({})

const items = computed(() => props.questions.flatMap(card => card.questions.map(question => ({ card, question }))))

function keyOf(cardId: string, questionId: string) {
  return `${cardId}:${questionId}`
}

const answer = computed(() => props.questions
  .map(card => composeUserQuestionAnswer(card.questions, Object.fromEntries(
    card.questions.map(question => [question.id, responses[keyOf(card.id, question.id)]]),
  )))
  .filter(Boolean)
  .join('\n'))

function submit() {
  if (!props.answerable || props.sending || !answer.value) return
  emit('answer', answer.value)
}
</script>

<template>
  <section v-if="items.length" class="user-questions" aria-labelledby="user-questions-title" data-testid="user-questions">
    <h3 id="user-questions-title" class="user-questions__title">
      <el-icon aria-hidden="true"><QuestionFilled /></el-icon>需要你确认
    </h3>
    <UserQuestionField
      v-for="{ card, question } in items"
      :key="keyOf(card.id, question.id)"
      :question="question"
      :answerable="answerable"
      :model-value="responses[keyOf(card.id, question.id)] ?? { selected: [], custom: '' }"
      @update:model-value="value => { responses[keyOf(card.id, question.id)] = value }"
      @submit="submit"
    />
    <el-button
      v-if="answerable"
      class="user-questions__submit"
      type="primary"
      :loading="sending"
      :disabled="!answer"
      @click="submit"
    >
      发送回答
    </el-button>
  </section>
</template>

<style scoped>
.user-questions { display: flex; flex-direction: column; gap: 16px; margin-top: 14px; padding: 16px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel); }
.user-questions__title { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); font-weight: 500; }
.user-questions__title .el-icon { color: var(--dsh-color-brand); font-size: var(--dsh-font-size-caption); }
.user-question + .user-question { padding-top: 16px; border-top: 1px solid var(--dsh-color-border); }
.user-questions__submit { align-self: flex-end; min-height: 40px; }
</style>
