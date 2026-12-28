<script setup lang="ts">
import CollabAvatar from '@/components/collab/CollabAvatar.vue'
import type { AgentUserQuestionItem } from '@/types/domain'
import type { UserQuestionResponse } from '@/utils/user-question-answer'

/** 提问卡片中的一个问题：选项与补充说明（功能规则 2.5），个人对话与群聊共用。 */
const props = defineProps<{
  question: AgentUserQuestionItem
  answerable: boolean
  /** 群聊里已有回答时作答的人，写在选中的选项上（多选只写在第一个上）；没有选项时写在补充说明前。 */
  answeredBy?: string
}>()
const response = defineModel<UserQuestionResponse>({ required: true })
const emit = defineEmits<{ submit: [] }>()

/** 回车发送；输入法正在选词时的回车只是确认文字，与对话输入框一致。 */
function submitOnEnter(event: Event | KeyboardEvent) {
  const { isComposing, keyCode } = event as KeyboardEvent
  if (isComposing || keyCode === 229) return
  event.preventDefault()
  emit('submit')
}

function isSelected(label: string) {
  return response.value.selected.includes(label)
}

/** 选中的第一个选项，按选项的顺序。 */
function isFirstSelected(label: string) {
  return props.question.options?.find(option => isSelected(option.label))?.label === label
}

function toggle(label: string) {
  if (!props.answerable) return
  const { selected } = response.value
  const next = props.question.multiSelect
    ? selected.includes(label) ? selected.filter(item => item !== label) : [...selected, label]
    : selected[0] === label ? [] : [label]
  response.value = { ...response.value, selected: next }
}
</script>

<template>
  <fieldset class="user-question" :disabled="!answerable">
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
        :class="{ 'is-selected': isSelected(option.label), 'has-answerer': answeredBy && isFirstSelected(option.label) }"
        :role="question.multiSelect ? 'checkbox' : 'radio'"
        :aria-checked="isSelected(option.label)"
        :disabled="!answerable"
        @click="toggle(option.label)"
      >
        <span class="user-question__label">{{ option.label }}</span>
        <small v-if="option.description" class="user-question__description">{{ option.description }}</small>
        <span v-if="answeredBy && isFirstSelected(option.label)" class="user-question__answerer">
          <CollabAvatar kind="person" :names="[answeredBy]" :size="20" /><span>{{ answeredBy }}</span>
        </span>
        <span class="user-question__mark" :class="{ 'is-multi': question.multiSelect }" aria-hidden="true" />
      </button>
    </div>
    <el-input
      v-if="answerable"
      :model-value="response.custom"
      class="user-question__custom"
      :placeholder="question.options?.length ? '补充说明（可选）' : '填写你的回答'"
      :aria-label="`${question.question} 的${question.options?.length ? '补充说明' : '回答'}`"
      maxlength="500"
      @update:model-value="(custom: string) => { response = { ...response, custom } }"
      @keydown.enter="submitOnEnter"
    />
    <p v-else-if="answeredBy && response.custom" class="user-question__note">{{ response.selected.length ? '' : `${answeredBy}：` }}{{ response.custom }}</p>
  </fieldset>
</template>

<style scoped>
.user-question { display: flex; flex-direction: column; gap: 10px; min-width: 0; margin: 0; padding: 0; border: 0; }
.user-question__text { float: left; width: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); font-weight: 600; line-height: 1.6; overflow-wrap: anywhere; }
.user-question__header { padding: 0 6px; border-radius: var(--dsh-radius-sm); background: var(--dsh-color-canvas); color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); font-weight: 500; line-height: 20px; }
.user-question__options { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 8px; }
.user-question__option { position: relative; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; min-width: 0; min-height: 44px; padding: 10px 36px 10px 12px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-panel); color: var(--dsh-color-ink); font: inherit; text-align: left; cursor: pointer; transition: border-color 0.15s, background-color 0.15s; }
.user-question__option:hover:not(:disabled, .is-selected) { border-color: var(--dsh-color-brand); background: var(--dsh-color-canvas); }
.user-question__option:focus-visible { outline: 2px solid var(--dsh-color-brand-dark); outline-offset: 2px; }
.user-question__option.is-selected { border-color: var(--dsh-color-brand); background: var(--dsh-color-brand-soft); }
.user-question__option:disabled { cursor: default; }
.user-question__option:disabled:not(.is-selected) { background: var(--dsh-color-canvas); }
.user-question__option:disabled:not(.is-selected) .user-question__label { color: var(--dsh-color-text); }
.user-question__label { font-size: var(--dsh-font-size-caption); font-weight: 500; line-height: 1.5; overflow-wrap: anywhere; }
.user-question__option.is-selected .user-question__label { color: var(--dsh-color-brand-dark); }
.user-question__description { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); line-height: 1.5; overflow-wrap: anywhere; }
.user-question__mark { position: absolute; top: 50%; right: 12px; width: 16px; height: 16px; margin-top: -8px; border: 1.5px solid var(--dsh-color-border-strong); border-radius: 50%; background: var(--dsh-color-panel); transition: border-color 0.15s, box-shadow 0.15s; }
.user-question__mark.is-multi { border-radius: 4px; }
.user-question__option:disabled .user-question__mark { display: none; }
.user-question__option.is-selected .user-question__mark { border-color: var(--dsh-color-brand); box-shadow: inset 0 0 0 3px var(--dsh-color-panel); background: var(--dsh-color-brand); }
.user-question__option.is-selected .user-question__mark.is-multi { box-shadow: none; background: var(--dsh-color-brand) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M4 8.2 6.8 11 12 5.5' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / 12px no-repeat; }
.user-question__option.has-answerer { flex-direction: row; flex-wrap: wrap; align-items: center; justify-content: space-between; padding-right: 8px; }
.user-question__option.has-answerer .user-question__description { order: 1; width: 100%; }
.user-question__answerer { display: inline-flex; min-width: 0; align-items: center; gap: 5px; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-badge); }
.user-question__answerer > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.user-question__answerer .collab-avatar { font-size: var(--dsh-font-size-micro); }
.user-question__note { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-caption); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-line; }
</style>
