<script setup lang="ts">
import { computed, reactive } from 'vue'
import { QuestionFilled } from '@element-plus/icons-vue'

import type { AgentUserQuestion, AgentUserQuestionItem } from '@/types/domain'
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

function response(cardId: string, questionId: string): UserQuestionResponse {
  const key = keyOf(cardId, questionId)
  responses[key] ??= { selected: [], custom: '' }
  return responses[key]
}

function isSelected(cardId: string, question: AgentUserQuestionItem, label: string) {
  return responses[keyOf(cardId, question.id)]?.selected.includes(label) ?? false
}

function toggle(cardId: string, question: AgentUserQuestionItem, label: string) {
  if (!props.answerable) return
  const current = response(cardId, question.id)
  if (question.multiSelect) {
    current.selected = current.selected.includes(label)
      ? current.selected.filter(item => item !== label)
      : [...current.selected, label]
  } else {
    current.selected = current.selected[0] === label ? [] : [label]
  }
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
    <fieldset
      v-for="{ card, question } in items"
      :key="keyOf(card.id, question.id)"
      class="user-question"
      :disabled="!answerable"
    >
      <legend class="user-question__text">
        <span v-if="question.header" class="user-question__header">{{ question.header }}</span>{{ question.question }}
      </legend>
      <div
        v-if="question.options?.length"
        class="user-question__options"
        :role="question.multiSelect ? 'group' : 'radiogroup'"
        :aria-label="question.question"
      >
        <button
          v-for="option in question.options"
          :key="option.label"
          type="button"
          class="user-question__option"
          :class="{ 'is-selected': isSelected(card.id, question, option.label) }"
          :role="question.multiSelect ? 'checkbox' : 'radio'"
          :aria-checked="isSelected(card.id, question, option.label)"
          :disabled="!answerable"
          @click="toggle(card.id, question, option.label)"
        >
          <span class="user-question__label">{{ option.label }}</span>
          <small v-if="option.description" class="user-question__description">{{ option.description }}</small>
        </button>
      </div>
      <el-input
        v-if="answerable"
        v-model="response(card.id, question.id).custom"
        class="user-question__custom"
        :placeholder="question.options?.length ? '补充说明（可选）' : '填写你的回答'"
        :aria-label="`${question.question} 的${question.options?.length ? '补充说明' : '回答'}`"
        maxlength="500"
        @keydown.enter.prevent="submit"
      />
    </fieldset>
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
.user-questions { display: flex; flex-direction: column; gap: 12px; margin-top: 14px; padding: 14px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel); }
.user-questions__title { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); font-weight: 600; }
.user-questions__title .el-icon { color: var(--dsh-color-brand); }
.user-question { display: flex; flex-direction: column; gap: 8px; min-width: 0; margin: 0; padding: 0; border: 0; }
.user-question__text { padding: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); line-height: 1.6; overflow-wrap: anywhere; }
.user-question__header { display: inline-block; margin-right: 8px; padding: 0 8px; border-radius: var(--dsh-radius-sm); background: var(--dsh-color-brand-soft); color: var(--dsh-color-brand-dark); font-size: var(--dsh-font-size-badge); line-height: 22px; vertical-align: 1px; }
.user-question__options { display: flex; flex-wrap: wrap; gap: 8px; }
.user-question__option { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-height: 40px; max-width: 100%; padding: 8px 12px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-canvas); color: var(--dsh-color-text); font: inherit; text-align: left; cursor: pointer; }
.user-question__option:hover:not(:disabled) { border-color: var(--dsh-color-brand); }
.user-question__option:focus-visible { outline: 2px solid var(--dsh-color-brand-dark); outline-offset: 2px; }
.user-question__option.is-selected { border-color: var(--dsh-color-brand); background: var(--dsh-color-brand-soft); color: var(--dsh-color-brand-dark); }
.user-question__option:disabled { cursor: default; opacity: 0.75; }
.user-question__label { font-size: var(--dsh-font-size-caption); overflow-wrap: anywhere; }
.user-question__description { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); line-height: 1.5; overflow-wrap: anywhere; }
.user-questions__submit { align-self: flex-start; min-height: 40px; }
</style>
