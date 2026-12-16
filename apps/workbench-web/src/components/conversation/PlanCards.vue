<script setup lang="ts">
import { ref } from 'vue'
import { List } from '@element-plus/icons-vue'

import type { AgentPlan } from '@/types/domain'

/**
 * Agent 提出的执行计划（功能规则 2.6）。员工“按此计划执行”或填写修改意见后“调整计划”，
 * 都作为同一对话的下一条消息发出（只发事件，由调用方走既有发送入口）。
 * 只有最新一轮、本人可继续对话时可以操作；之后的轮次中卡片只读。
 */
const props = withDefaults(defineProps<{
  plans: AgentPlan[]
  answerable?: boolean
  sending?: boolean
}>(), { answerable: false, sending: false })

const emit = defineEmits<{ answer: [prompt: string] }>()

const feedback = ref('')

function confirm() {
  if (!props.answerable || props.sending) return
  emit('answer', '按这个计划执行。')
}

function revise() {
  const text = feedback.value.trim()
  if (!props.answerable || props.sending || !text) return
  emit('answer', `请按以下意见调整计划：${text}`)
}
</script>

<template>
  <section v-if="plans.length" class="agent-plans" aria-labelledby="agent-plans-title" data-testid="agent-plans">
    <h3 id="agent-plans-title" class="agent-plans__title">
      <el-icon aria-hidden="true"><List /></el-icon>执行计划
    </h3>
    <article v-for="plan in plans" :key="plan.id" class="agent-plan">
      <p class="agent-plan__summary">{{ plan.summary }}</p>
      <ol class="agent-plan__steps">
        <li v-for="(step, index) in plan.steps" :key="index">
          <span class="agent-plan__step-title">{{ step.title }}</span>
          <small v-if="step.detail" class="agent-plan__step-detail">{{ step.detail }}</small>
        </li>
      </ol>
    </article>
    <div v-if="answerable" class="agent-plans__actions">
      <el-button type="primary" :loading="sending" @click="confirm">按此计划执行</el-button>
      <div class="agent-plans__revise">
        <el-input
          v-model="feedback"
          placeholder="修改意见"
          aria-label="计划的修改意见"
          maxlength="500"
          @keydown.enter.prevent="revise"
        />
        <el-button :disabled="!feedback.trim() || sending" @click="revise">调整计划</el-button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.agent-plans { display: flex; flex-direction: column; gap: 12px; margin-top: 14px; padding: 14px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel); }
.agent-plans__title { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); font-weight: 600; }
.agent-plans__title .el-icon { color: var(--dsh-color-brand); }
.agent-plan { display: flex; flex-direction: column; gap: 8px; }
.agent-plan__summary { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); line-height: 1.6; overflow-wrap: anywhere; }
.agent-plan__steps { display: flex; flex-direction: column; gap: 6px; margin: 0; padding-left: 22px; color: var(--dsh-color-text); }
.agent-plan__steps li { line-height: 1.6; }
.agent-plan__step-title { font-size: var(--dsh-font-size-caption); overflow-wrap: anywhere; }
.agent-plan__step-detail { display: block; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); line-height: 1.5; overflow-wrap: anywhere; }
.agent-plans__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.agent-plans__actions .el-button { min-height: 40px; }
.agent-plans__revise { display: flex; flex: 1 1 260px; gap: 8px; min-width: 0; }
</style>
