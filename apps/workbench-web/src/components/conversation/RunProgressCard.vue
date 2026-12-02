<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { AssistantMessageContent } from '@dsh-work/ui-core'

import RunProgressSteps from './RunProgressSteps.vue'
import type { TaskRun } from '@/types/domain'
import { elapsedMs, formatElapsed, projectRunProgress } from '@/utils/run-progress-steps'
import { runAgentName } from '@/utils/run-agent-name'

/**
 * EX-PROGRESS-01：执行中（排队或运行）的“正在处理”卡片——逐条列出已完成的步骤与耗时，
 * 当前步骤带每秒走动的计时，让员工看到任务仍在推进。时钟只在本卡片存在时运行。
 * 计时不放进读屏播报区，读屏只在当前步骤变化时播报。
 */
const props = withDefaults(defineProps<{
  task: TaskRun
  /** 本轮执行中已收到的回答文字（含模型对进展的说明），显示在步骤下方；结束后作为正常回复显示。 */
  liveText?: string
}>(), { liveText: '' })
const emit = defineEmits<{ 'open-details': [] }>()

const now = ref(Date.now())
const timer = setInterval(() => { now.value = Date.now() }, 1000)
onBeforeUnmount(() => clearInterval(timer))

const progress = computed(() => projectRunProgress(props.task))
const offset = computed(() => props.task.clockOffsetMs ?? 0)
const totalLabel = computed(() => formatElapsed(elapsedMs(progress.value.startMs, now.value, offset.value)))
/** 多个步骤，或唯一的步骤不是从本轮开头开始（如重新执行后），步骤计时不等于总用时，需显示总用时。 */
const showTotal = computed(() => {
  const rows = progress.value.rows
  if (rows.length !== 1) return rows.length > 1
  const [only] = rows
  return only!.startMs === undefined || progress.value.startMs === undefined || only!.startMs - progress.value.startMs > 2000
})
const activeLabels = computed(() => progress.value.rows.filter(row => row.state === 'active').map(row => row.label).join('，'))
/**
 * 已结束的步骤默认收起为一行（与结束后的步骤摘要同一写法），点击展开；当前步骤与计时始终显示。
 * 长任务的步骤有几十条，全部展开会占满手机屏幕，看不到正在做什么。
 */
const finishedRows = computed(() => progress.value.rows.filter(row => row.state !== 'active'))
const activeRows = computed(() => progress.value.rows.filter(row => row.state === 'active'))
const failedCount = computed(() => finishedRows.value.filter(row => row.state === 'failed').length)
/** 只数已结束的工具调用；正在调用的工具显示在下方，不计入收起行。 */
const finishedToolCount = computed(() => finishedRows.value.filter(row => row.kind === 'tool').length)
/** 执行中的 AI 同事名称与完成后的回复、标题栏一致（runAgentName）。 */
const agentName = computed(() => runAgentName(props.task))
</script>

<template>
  <article
    class="conversation-message conversation-message--assistant conversation-message--working"
    data-testid="run-progress-card"
  >
    <div class="assistant-identity">
      <span class="assistant-avatar">{{ agentName.slice(0, 1) }}</span>
      <div>
        <strong>{{ agentName }}</strong>
        <!-- 只有一个步骤且从本轮开头算起时，它的计时就是总用时，不在标题旁重复。 -->
        <span>正在处理<template v-if="totalLabel && showTotal"> · 已用 {{ totalLabel }}</template></span>
      </div>
    </div>
    <div class="run-progress">
      <details v-if="finishedRows.length" class="run-progress__finished" data-testid="run-progress-finished">
        <summary>
          已完成 {{ finishedRows.length }} 个步骤<template v-if="finishedToolCount">（调用工具 {{ finishedToolCount }} 次）</template><span v-if="failedCount" class="run-progress__failed">，{{ failedCount }} 个失败</span>
        </summary>
        <RunProgressSteps :rows="finishedRows" :now="now" :clock-offset-ms="offset" aria-label="已完成的步骤" />
      </details>
      <RunProgressSteps v-if="activeRows.length" :rows="activeRows" :now="now" :clock-offset-ms="offset" aria-label="当前步骤" />
      <p class="run-progress-sr" role="status" data-testid="current-step">{{ activeLabels }}</p>
      <!-- 不放进读屏播报区：文字随执行不断增加，逐段播报会打断员工；结束后的回复可正常阅读。 -->
      <div v-if="liveText.trim()" class="run-progress__live" data-testid="run-progress-live-text">
        <AssistantMessageContent :text="liveText" />
      </div>
      <button type="button" class="run-progress__details" @click="emit('open-details')">查看执行过程</button>
    </div>
  </article>
</template>
