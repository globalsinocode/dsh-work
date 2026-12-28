<script setup lang="ts">
import { computed } from 'vue'
import { Paperclip } from '@element-plus/icons-vue'
import { AssistantMessageContent } from '@dsh-work/ui-core'

import '@/styles/conversation-thread.css'

/** 消息展示所需的字段：Run 消息（ChatMessage）与共享线程消息（SessionThreadMessage）都满足。 */
export interface ConversationMessageView {
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  senderName?: string | null
  agentName?: string | null
  runRequesterName?: string | null
  /** 用户消息随发送附带的文件名。 */
  attachments?: string[] | null
  /** 输入预检拦截，未发送给模型（数据防护 D7）。 */
  notSentToModel?: boolean
}

/**
 * 一条对话消息（S5b 从 ConversationView 拆出）：人员消息与 Agent 回复共用「身份行 + 卡片」，
 * 本人消息镜像到右侧。A 的对话详情、任务对话与 B 的对话页共用。
 */
const props = withDefaults(defineProps<{
  message: ConversationMessageView
  /** 本人发送的消息（右侧）；由调用方按发送者与会话类型判定。 */
  own?: boolean
  /** 替换身份行下方的时间说明（例如本轮回复的业务结论与耗时）。 */
  meta?: string
  /** 身份行右侧的标签（任务对话中的“补充要求”等）。 */
  tag?: string
  /** Agent 回复是否显示“由某人发起”。 */
  showRequester?: boolean
  /** 名称旁的结论标记（如“目标已达成”）。 */
  badge?: string
  /**
   * 一对一对话（员工与 AI 同事）中本人的消息只显示气泡，不显示头像与名字，时间在悬停或聚焦时出现；
   * 多人对话（群聊、团队与任务对话）不传，每条消息都显示发送人。
   */
  compactOwn?: boolean
}>(), { own: false, meta: undefined, tag: undefined, showRequester: true, badge: undefined, compactOwn: false })

const isUser = computed(() => props.message.role === 'user')
const name = computed(() => isUser.value ? props.message.senderName ?? '我' : props.message.agentName ?? 'dsh-work')
const compact = computed(() => props.compactOwn && props.own && isUser.value)
</script>

<template>
  <article
    class="conversation-message"
    :class="[`conversation-message--${message.role}`, { 'conversation-message--own': own, 'conversation-message--compact': compact }]"
    :aria-label="compact ? `我的消息，${message.createdAt}` : undefined"
  >
    <div v-if="!compact" class="assistant-identity">
      <span class="assistant-avatar" :class="{ 'assistant-avatar--user': isUser }">{{ name.slice(0, 1) }}</span>
      <div>
        <strong>{{ name }}</strong>
        <span v-if="meta !== undefined">{{ meta }}</span>
        <span v-else>
          {{ message.createdAt }}
          <template v-if="!isUser && showRequester && message.runRequesterName"> · 由 {{ message.runRequesterName }} 发起</template>
        </span>
      </div>
      <span v-if="badge" class="message-badge" data-testid="message-badge">{{ badge }}</span>
      <span v-if="tag" class="task-conversation-tag" data-testid="task-conversation-tag">{{ tag }}</span>
      <!-- 身份行末尾的操作（群聊的“回复”）。 -->
      <slot name="identity-actions" />
    </div>
    <slot v-if="!isUser" name="before" />
    <div v-if="isUser" class="assistant-answer user-message message-bubble">
      <!-- 正文上方的引用（群聊）。 -->
      <slot name="quote" />
      <p>{{ message.content }}</p>
      <ul v-if="message.attachments?.length" class="message-attachments" aria-label="附带文件">
        <li v-for="(fileName, index) in message.attachments" :key="`${index}:${fileName}`" class="message-attachment" :title="fileName">
          <el-icon><Paperclip /></el-icon>
          <span>{{ fileName }}</span>
        </li>
      </ul>
      <p v-if="message.notSentToModel" class="message-not-sent" role="note" data-testid="message-not-sent">
        <strong>未发送给模型</strong>：这条消息包含 <strong>密钥</strong>，按公司数据防护策略未发送给模型。请删除后重新发送。
      </p>
    </div>
    <div v-if="compact" class="own-actions">
      <span class="message-time">{{ message.createdAt }}</span>
      <slot name="own-actions" />
    </div>
    <div v-else-if="!isUser" class="assistant-answer assistant-reply">
      <slot name="quote" />
      <AssistantMessageContent :text="message.content" />
      <slot />
    </div>
  </article>
</template>
