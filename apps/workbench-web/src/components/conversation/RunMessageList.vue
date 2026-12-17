<script setup lang="ts">
import { computed, ref, toRef } from 'vue'
import { Close, CopyDocument, RefreshRight, Share, Warning } from '@element-plus/icons-vue'
import { AssistantMessageContent, StatusTag } from '@dsh-work/ui-core'

import ConversationMessageItem from './ConversationMessageItem.vue'
import DeleteMoreMenu from './DeleteMoreMenu.vue'
import RunApprovalNotice from './RunApprovalNotice.vue'
import RunArtifactCards from './RunArtifactCards.vue'
import AgentRecommendationCards from './AgentRecommendationCards.vue'
import SkillDraftCards from './SkillDraftCards.vue'
import UserQuestionCards from './UserQuestionCards.vue'
import PlanCards from './PlanCards.vue'
import McpSkipNotes from './McpSkipNotes.vue'
import RunProgressCard from './RunProgressCard.vue'
import RunProgressSummary from './RunProgressSummary.vue'
import { resultOutcomeLabels, useRunProgress } from '@/composables/useRunProgress'
import { useAuthStore } from '@/stores/auth'
import type { AgentRecommendation, Artifact, ChatMessage, TaskRun } from '@/types/domain'
import { mentionsUser } from '@/utils/mentions'
import { ACTIVE_RUN_STATUSES } from '@/utils/task-conversation-timeline'
import '@/styles/conversation-thread.css'

/**
 * 一次执行（Run）的消息流（S5b 从 ConversationView 拆出）：消息、本轮成果卡片（预览 / 下载 /
 * 继续修改）、执行中状态、审批等待、失败与结论提示。A 的对话详情与 B 的对话页（每段会话）
 * 共用；操作只发事件，写权限、导航与预览右栏由调用方决定。
 *
 * 个人会话详情可能含多轮 Run 的消息：成果优先取 threadArtifacts，并按 artifact.runId
 * 挂到该 Run 最后一条助手回复下，避免只展示最新 Run 的 result.artifacts。
 */
const props = withDefaults(defineProps<{
  task: TaskRun
  /** 本人发送的消息（右侧）；由调用方按发送者与会话类型判定。 */
  isOwn: (message: ChatMessage) => boolean
  canFollowUp?: boolean
  /** 是否为对话中最新的一段；单聊里较早的会话传 false，没有使用的应用只保留当时的事实。 */
  latest?: boolean
  canRetry?: boolean
  canRetryKnowledge?: boolean
  retryingKnowledge?: boolean
  /** 已在输入区引用的成果文件，对应卡片显示“已引用”。 */
  referencedFileIds?: string[]
  /** 右栏正在预览的成果版本（`id@version`），对应卡片标为选中。 */
  previewKey?: string | null
  /** 提问卡片的回答正在发送：按钮显示加载中，避免重复发送。 */
  answeringQuestions?: boolean
  /**
   * 对话删除（方案 4.1）：本人的个人对话中，提问与回答下方显示“⋯ → 删除”，删除整轮。
   * 运行中的那一轮置灰；`removing` 时全部置灰。
   */
  removableRounds?: boolean
  removing?: boolean
}>(), {
  canFollowUp: false, latest: true, canRetry: false, referencedFileIds: () => [], previewKey: null, answeringQuestions: false,
  removableRounds: false, removing: false,
})

const authStore = useAuthStore()

const emit = defineEmits<{
  preview: [artifact: Artifact]
  download: [artifact: Artifact]
  'continue-editing': [artifact: Artifact]
  'retry-knowledge': []
  'copy-answer': [content: string]
  'copy-link': []
  retry: []
  /** 推荐卡片“去聊天”：带上推荐所在那一轮员工的问题，供目标对话预填。 */
  'open-recommended-agent': [recommendation: AgentRecommendation, prompt: string]
  /** 提问卡片“发送回答”与计划卡片的确认或修改意见：整理成的消息，由调用方作为本对话的下一条消息发送（功能规则 2.5、2.6）。 */
  'answer-questions': [prompt: string]
  /** 删除这条消息所在的一轮（由调用方确认并调用接口）。 */
  'remove-round': [message: ChatMessage]
}>()

const task = toRef(props, 'task')
const { isTerminalRun } = useRunProgress(computed(() => task.value))

/** 气泡可展示的成果：多轮线程用 threadArtifacts，否则退回本轮 result.artifacts。 */
const displayArtifacts = computed(() =>
  task.value.threadArtifacts?.length ? task.value.threadArtifacts : task.value.result.artifacts,
)

/** 每个 runId 下最后一条助手消息 id → 用于挂成果卡。 */
const lastAssistantIdByRun = computed(() => {
  const map = new Map<string, string>()
  for (const message of task.value.messages) {
    if (message.role === 'assistant' && message.runId) map.set(message.runId, message.id)
  }
  return map
})

const lastAssistantMessageId = computed(() => lastAssistantIdByRun.value.get(task.value.id))

/** EX-PROGRESS-01：本轮结束后，执行步骤摘要放在本轮第一条回复上方。 */
const firstAssistantMessageId = computed(() =>
  task.value.messages.find(message => message.role === 'assistant' && belongsToCurrentRun(message))?.id)

/**
 * EX-PROGRESS-01：执行中（排队、运行或等待审批）本次 Attempt 已收到的回答文字，不单独成为一条
 * 带身份行和复制、分享按钮的回复，避免看起来像另一位同事已经答完：运行中收进“正在处理”卡片，
 * 等待审批时显示在审批说明上方；结束后按正常回复显示。只取本次 Attempt 的实时消息
 * （`<attemptId>-streaming`），重试前的 Attempt 留下的回复照常显示。
 */
const isWorking = computed(() => ['queued', 'running'].includes(task.value.status))
const holdsLiveText = computed(() => isWorking.value || task.value.status === 'awaiting_approval')

function isLiveMessage(message: ChatMessage) {
  return holdsLiveText.value && message.role === 'assistant' && task.value.attemptId !== null
    && message.id === `${task.value.attemptId}-streaming`
}

const visibleMessages = computed(() => holdsLiveText.value
  ? task.value.messages.filter(message => !isLiveMessage(message))
  : task.value.messages)

const liveText = computed(() => task.value.messages.find(isLiveMessage)?.content ?? '')

/** 大多数消息下没有卡片：返回同一个空数组，父组件重渲染时不让每条历史消息的卡片组件都拿到“新”属性。 */
const NONE: never[] = []

function belongsToCurrentRun(message: ChatMessage) {
  return message.runId === task.value.id
}

function artifactsForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  return displayArtifacts.value.filter(artifact =>
    artifact.runId === message.runId
    || (!artifact.runId && message.runId === task.value.id),
  )
}

/** 推荐卡片与成果卡同一规则：挂在该 Run 最后一条助手回复下。 */
function recommendationsForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  return (task.value.recommendations ?? []).filter(item => item.runId === message.runId)
}

/** Skill 草稿卡片同样挂在该 Run 最后一条助手回复下（功能规则 5.6）。 */
function skillDraftsForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  return (task.value.skillDrafts ?? []).filter(item => item.runId === message.runId)
}

/** 提问卡片同样挂在该 Run 最后一条助手回复下（功能规则 2.5）。 */
function userQuestionsForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  return (task.value.userQuestions ?? []).filter(item => item.runId === message.runId)
}

/** 计划卡片同样挂在该 Run 最后一条助手回复下（功能规则 2.6）。 */
function plansForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  return (task.value.plans ?? []).filter(item => item.runId === message.runId)
}

/** 只有最新一轮结束后、本人可以继续对话时作答；员工已发出下一条消息后，旧轮次的卡片只读。 */
function canAnswerQuestions(message: ChatMessage) {
  return props.canFollowUp && belongsToCurrentRun(message) && isTerminalRun.value
}

function openRecommendedAgent(recommendation: AgentRecommendation) {
  if (recommendation.suggestedPrompt) {
    emit('open-recommended-agent', recommendation, recommendation.suggestedPrompt)
    return
  }
  const prompt = task.value.messages.find(message => message.role === 'user' && message.runId === recommendation.runId)?.content
    ?? (recommendation.runId === task.value.id ? task.value.prompt : '')
  emit('open-recommended-agent', recommendation, prompt)
}

/** 执行隔离 2b-2：本轮 output 中未登记为成果的文件及原因，列在本轮最后一条回复下。 */
function skippedArtifactsForMessage(message: ChatMessage) {
  if (message.id !== lastAssistantMessageId.value || !belongsToCurrentRun(message) || !isTerminalRun.value) return NONE
  return task.value.result.pendingItems.filter(item => item.kind === 'artifact_skipped').map(item => item.message)
}

/** 该 Run 没有加载的个人授权应用，列在最后一条助手回复下（MCP 员工个人授权方案 5.2）；本轮结束后才显示。 */
function mcpSkipsForMessage(message: ChatMessage) {
  if (message.role !== 'assistant' || !message.runId) return NONE
  if (lastAssistantIdByRun.value.get(message.runId) !== message.id) return NONE
  if (belongsToCurrentRun(message) && !isTerminalRun.value) return NONE
  return (task.value.mcpSkips ?? []).filter(item => item.runId === message.runId)
}

/**
 * 历史轮次的结果说明：停止或失败、没有任何回复的较早一轮，在其问题下留一行说明；
 * 本轮的停止与失败仍由下方的卡片说明，这里不重复。
 */
const pastRunNotes = computed(() => {
  const answered = new Set(task.value.messages.filter(message => message.role === 'assistant').map(message => message.runId))
  const byRun = new Map<string, string>()
  for (const run of task.value.threadRuns ?? []) {
    if (run.runId === task.value.id || answered.has(run.runId)) continue
    if (run.status === 'cancelled') byRun.set(run.runId, run.stoppedBy ? `已停止（${run.stoppedBy}），没有生成回复` : '已停止，没有生成回复')
    else if (run.status === 'failed') byRun.set(run.runId, '这一轮没有完成，没有生成回复')
  }
  // 每轮只在该轮最后一条员工消息下标出一次：按消息 id 记录，渲染时直接取。
  const byMessage = new Map<string, string>()
  const lastUserByRun = new Map<string, string>()
  for (const message of task.value.messages) {
    if (message.role === 'user' && message.runId && byRun.has(message.runId)) lastUserByRun.set(message.runId, message.id)
  }
  for (const [runId, messageId] of lastUserByRun) byMessage.set(messageId, byRun.get(runId)!)
  return byMessage
})

function pastRunNote(message: ChatMessage) {
  return pastRunNotes.value.get(message.id)
}

/** 一轮的标识：有 Run 时为 Run，数据防护拦下、没有 Run 的提问自成一轮。 */
function roundKey(message: ChatMessage) {
  return message.runId ?? message.id
}

/** 悬停“删除”时标出的一轮。 */
const highlightedRound = ref<string | null>(null)

function highlightRound(message: ChatMessage, on: boolean) {
  if (on) highlightedRound.value = roundKey(message)
  else if (highlightedRound.value === roundKey(message)) highlightedRound.value = null
}

/** 运行中的一轮不能删除（服务端同样拒绝），同一段的其他轮照常可删。 */
function roundRunning(message: ChatMessage) {
  if (!message.runId) return false
  const status = message.runId === task.value.id
    ? task.value.status
    : task.value.threadRuns?.find(run => run.runId === message.runId)?.status
  return Boolean(status && ACTIVE_RUN_STATUSES.includes(status))
}

/** 写入外部系统但效果未知的操作：失败说明与停止提醒共用。 */
const unknownExternalEffects = computed(() => task.value.result.pendingItems.filter(item => item.kind === 'external_effect_unknown' || item.kind === 'external_effect_applied'))

const onlyAppliedEffects = computed(() => unknownExternalEffects.value.every(item => item.kind === 'external_effect_applied'))

/** 个人对话只有本人发起，不再标“由某人发起”；团队对话保留归因。 */
const showRequester = computed(() => task.value.workspaceType === 'team')

/**
 * 本轮最后一条回复在目标已达成时，名称旁显示结论标记（I-06、EX-STYLE-01）。待核验不在消息流提示，
 * 未达成由下方说明给出，用时见回答上方的步骤摘要。
 */
function messageBadge(message: ChatMessage) {
  const achieved = message.id === lastAssistantMessageId.value && belongsToCurrentRun(message)
    && isTerminalRun.value && task.value.result.outcome === 'achieved'
  return achieved ? resultOutcomeLabels.achieved : undefined
}
</script>

<template>
  <template v-for="message in visibleMessages" :key="message.id">
    <ConversationMessageItem
      :message="message"
      :own="isOwn(message)"
      :badge="messageBadge(message)"
      :show-requester="showRequester"
      :compact-own="!showRequester"
      :class="{
        'conversation-message--latest': message.id === lastAssistantMessageId,
        'conversation-message--doomed': highlightedRound === roundKey(message),
      }"
      :tag="!isOwn(message) && mentionsUser(message, authStore.user.id) ? '@了你' : undefined"
    >
      <template v-if="removableRounds && message.role === 'user'" #own-actions>
        <button type="button" aria-label="复制提问" @click="emit('copy-answer', message.content)">
          <el-icon><CopyDocument /></el-icon>
        </button>
        <DeleteMoreMenu
          label="更多：提问"
          :disabled="removing || roundRunning(message)"
          :disabled-reason="roundRunning(message) ? '运行中' : ''"
          @highlight="highlightRound(message, $event)"
          @delete="emit('remove-round', message)"
        />
      </template>
      <template v-if="isTerminalRun && message.id === firstAssistantMessageId" #before>
        <RunProgressSummary :task="task" />
      </template>
      <RunArtifactCards
        :artifacts="artifactsForMessage(message)"
        :can-continue-editing="canFollowUp && belongsToCurrentRun(message)"
        :referenced-file-ids="referencedFileIds"
        :preview-key="previewKey"
        @preview="emit('preview', $event)"
        @download="emit('download', $event)"
        @continue-editing="emit('continue-editing', $event)"
      />
      <AgentRecommendationCards
        :recommendations="recommendationsForMessage(message)"
        @open="openRecommendedAgent"
      />
      <SkillDraftCards :drafts="skillDraftsForMessage(message)" />
      <PlanCards
        :plans="plansForMessage(message)"
        :answerable="canAnswerQuestions(message)"
        :sending="answeringQuestions"
        @answer="emit('answer-questions', $event)"
      />
      <UserQuestionCards
        :questions="userQuestionsForMessage(message)"
        :answerable="canAnswerQuestions(message)"
        :sending="answeringQuestions"
        @answer="emit('answer-questions', $event)"
      />

      <div
        v-if="skippedArtifactsForMessage(message).length"
        class="answer-skipped"
        role="note"
        aria-label="未登记为成果的文件"
        data-testid="artifact-skipped"
      >
        <p class="answer-skipped__title">以下文件未登记为成果</p>
        <ul>
          <li v-for="line in skippedArtifactsForMessage(message)" :key="line">{{ line }}</li>
        </ul>
      </div>

      <div v-if="canRetryKnowledge && task.knowledgeUnavailable && task.status === 'succeeded' && belongsToCurrentRun(message) && message.id === lastAssistantIdByRun.get(task.id)" role="note" aria-label="企业知识库重试">
        <p>可重新检索知识库并生成一轮新回答。</p>
        <el-button :loading="retryingKnowledge" :disabled="retryingKnowledge" @click="emit('retry-knowledge')">重试知识库</el-button>
      </div>
      <McpSkipNotes :skips="mcpSkipsForMessage(message)" :latest="latest && belongsToCurrentRun(message)" />

      <div class="assistant-actions">
        <button type="button" aria-label="复制回答" @click="emit('copy-answer', message.content)">
          <el-icon><CopyDocument /></el-icon>
        </button>
        <button
          type="button"
          aria-label="复制对话链接"
          @click="emit('copy-link')"
        >
          <el-icon><Share /></el-icon>
        </button>
        <DeleteMoreMenu
          v-if="removableRounds"
          label="更多：回答"
          :disabled="removing || roundRunning(message)"
          :disabled-reason="roundRunning(message) ? '运行中' : ''"
          @highlight="highlightRound(message, $event)"
          @delete="emit('remove-round', message)"
        />
        <!-- 只在有用量时显示 Token；AI 同事名称已在身份行，不再重复。 -->
        <span v-if="belongsToCurrentRun(message) && task.tokenUsage" class="assistant-run-meta">
          {{ task.tokenUsage.toLocaleString() }} Token
        </span>
      </div>
    </ConversationMessageItem>
    <p v-if="pastRunNote(message)" class="conversation-past-run" data-testid="past-run-note">{{ pastRunNote(message) }}</p>
  </template>

  <RunProgressCard
    v-if="isWorking"
    :task="task"
    :live-text="liveText"
  />

  <div
    v-if="task.status === 'awaiting_approval' && liveText.trim()"
    class="run-progress__live run-progress__live--waiting"
    data-testid="run-progress-live-text"
  >
    <AssistantMessageContent :text="liveText" />
  </div>
  <RunApprovalNotice v-if="task.status === 'awaiting_approval'" :task="task" />

  <section v-if="task.result.error" class="conversation-notice error-notice" data-testid="run-error-notice">
    <span class="conversation-notice__icon"><el-icon><Close /></el-icon></span>
    <div>
      <strong>{{ task.result.error.message }}</strong>
      <!-- 员工先看到原因与下一步；运行编号与错误码收进技术详情，排查时再展开复制给管理员。 -->
      <p>{{ task.result.error.reason }}</p>
      <p><strong>下一步：</strong>{{ task.result.error.suggestion }}</p>
      <ul v-if="unknownExternalEffects.length" class="result-pending">
        <li v-for="item in unknownExternalEffects" :key="item.message">{{ item.message }}</li>
      </ul>
      <details class="error-notice__details" data-testid="run-error-details">
        <summary>技术详情</summary>
        <dl>
          <div><dt>对象</dt><dd>{{ task.result.error.object }}</dd></div>
          <div><dt>错误码</dt><dd><code>{{ task.result.error.code }}</code></dd></div>
        </dl>
      </details>
    </div>
    <el-button
      v-if="canRetry"
      type="primary"
      plain
      :icon="RefreshRight"
      @click="emit('retry')"
    >
      重新执行本轮
    </el-button>
  </section>

  <section
    v-if="isTerminalRun && task.result.outcome === 'not_achieved' && !task.result.error && task.status !== 'cancelled'"
    class="conversation-notice verify-notice verify-notice--neutral"
    data-testid="run-result-not-achieved"
  >
    <span class="conversation-notice__icon"><el-icon><Warning /></el-icon></span>
    <div>
      <strong>{{ task.result.summary }}</strong>
    </div>
    <StatusTag :status="task.result.outcome" :label="resultOutcomeLabels[task.result.outcome]" />
  </section>

  <!-- 停止是员工的主动操作，不再另用“目标未达成”的警示卡片重复说明，只留一行。 -->
  <p v-if="task.status === 'cancelled'" class="conversation-stopped-by" data-testid="run-stopped-by">
    {{ task.stoppedBy ? `本轮执行已由 ${task.stoppedBy} 停止` : '本轮执行已停止' }}
  </p>
  <!-- 停止时正在执行的写入操作效果未知：单独提醒先核对，避免重新发送后对外部系统重复操作。 -->
  <section
    v-if="task.status === 'cancelled' && unknownExternalEffects.length"
    class="conversation-notice verify-notice"
    role="alert"
    data-testid="run-external-effect-unknown"
  >
    <span class="conversation-notice__icon"><el-icon><Warning /></el-icon></span>
    <div>
      <strong>{{ onlyAppliedEffects ? '停止前的操作已确认生效' : '停止时有操作的实际效果尚未确认' }}</strong>
      <p>{{ onlyAppliedEffects ? '不能重试本轮，避免重复操作；如需继续请发起新任务。' : '重新发送前，请先在对应系统中核对结果，避免重复操作。' }}</p>
      <ul class="result-pending">
        <li v-for="item in unknownExternalEffects" :key="item.message">{{ item.message }}</li>
      </ul>
    </div>
  </section>

</template>
