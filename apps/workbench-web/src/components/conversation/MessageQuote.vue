<script setup lang="ts">
import { computed } from 'vue'

import type { TimelineMessageQuote } from '@/types/domain'

/**
 * 群聊里的一行引用（GC-S2）：“发送者：原文”，点击回到原消息。原消息已删除或不能再看时只说明不可用，
 * 不能点；输入框里的引用（`plain`）同样不能点。
 */
const props = defineProps<{ quote: Pick<TimelineMessageQuote, 'senderName' | 'text'>; plain?: boolean }>()
defineEmits<{ jump: [] }>()

const label = computed(() => props.quote.text === null ? '原消息不可用' : `${props.quote.senderName}：${props.quote.text}`)
</script>

<template>
  <span v-if="plain || quote.text === null" class="message-quote" data-testid="message-quote"><span>{{ label }}</span></span>
  <button v-else type="button" class="message-quote message-quote--link" data-testid="message-quote" @click="$emit('jump')"><span>{{ label }}</span></button>
</template>

<style scoped>
.message-quote {
  display: flex;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  margin: 0 0 6px;
  padding: 1px 0 1px 10px;
  border: 0;
  border-left: 2px solid #c9cdc9;
  border-radius: 0;
  color: #646a65;
  background: transparent;
  font: inherit;
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
  text-align: left;
}

.message-quote > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.message-quote--link { cursor: pointer; }

.message-quote--link:hover {
  border-left-color: var(--el-color-primary);
  color: var(--dsh-color-ink);
}
</style>
