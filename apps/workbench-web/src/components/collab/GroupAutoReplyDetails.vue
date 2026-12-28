<script setup lang="ts">
import { ref } from 'vue'
import { Reading } from '@element-plus/icons-vue'

import { workbenchApi, WorkbenchApiError } from '@/api/client'
import KnowledgeDocumentPreview from '@/components/KnowledgeDocumentPreview.vue'
import type { AutoReplySource, TimelineAutoReply } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { saveBlobAsFile } from '@/utils/save-file'
import CollabAvatar from './CollabAvatar.vue'

/**
 * 群助手自动回复的正文下方（GC-S5）：回答的来源，点开看原文，PDF、Word 等不能预览的直接下载（都按查看者的权限核对）；答不上时提问者可以请同事协助，
 * 请过后原处变成谁请了谁。
 */
defineProps<{
  reply: TimelineAutoReply
  /** 能在群里发言。 */
  canAsk: boolean
  sending: boolean
}>()
const emit = defineEmits<{ 'ask-helper': []; 'open-brief': [] }>()

const preview = ref<{ title: string; text: string; truncated: boolean } | null>(null)
const opening = ref(false)

async function openSource(source: AutoReplySource) {
  if (source.kind === 'brief') return emit('open-brief')
  if (opening.value) return
  opening.value = true
  try {
    const content = await workbenchApi.previewKnowledgeDocument(source.knowledgeBaseId, source.documentId).catch((cause: unknown) => {
      if (cause instanceof WorkbenchApiError && cause.code === 'preview_unsupported') return null
      throw cause
    })
    if (content) preview.value = { title: source.title, ...content }
    else await saveBlobAsFile(await workbenchApi.downloadKnowledgeDocument(source.knowledgeBaseId, source.documentId), source.fileName || source.title)
  } catch (cause) {
    notifyActionFailure('打开', source.title, cause, '资料可能已删除，或你没有查看权限。')
  } finally {
    opening.value = false
  }
}
</script>

<template>
  <ul v-if="reply.sources.length" class="group-auto-reply-sources" aria-label="来源">
    <li v-for="source in reply.sources" :key="source.kind === 'brief' ? 'brief' : `${source.knowledgeBaseId}:${source.documentId}`">
      <button type="button" :disabled="opening" @click="openSource(source)">
        <el-icon><Reading /></el-icon><span>{{ source.kind === 'brief' ? '项目简报' : source.title }}</span>
      </button>
    </li>
  </ul>
  <p v-if="reply.asked" class="group-auto-reply-asked">{{ reply.asked.askerName }} 已请 {{ reply.asked.helperName }} 协助</p>
  <button v-else-if="reply.helper && canAsk" type="button" class="group-auto-reply-ask" :disabled="sending" @click="emit('ask-helper')">
    <CollabAvatar kind="person" :names="[reply.helper.name]" :size="24" />请 {{ reply.helper.name }} 协助
  </button>
  <KnowledgeDocumentPreview :preview="preview" @close="preview = null" />
</template>

<style scoped>
.group-auto-reply-sources { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 0; padding: 0; list-style: none; }
.group-auto-reply-sources li { min-width: 0; }
.group-auto-reply-sources button {
  display: inline-flex; max-width: 280px; min-height: 29px; align-items: center; gap: 6px; padding: 3px 8px;
  border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-canvas);
  color: var(--dsh-color-text); cursor: pointer; font: inherit; font-size: var(--dsh-font-size-caption); line-height: 1.4;
}
.group-auto-reply-sources button:hover:not(:disabled) { border-color: var(--dsh-color-border-strong); }
.group-auto-reply-sources span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.group-auto-reply-asked { margin: 10px 0 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
.group-auto-reply-ask {
  display: inline-flex; min-height: 36px; align-items: center; gap: 8px; margin-top: 10px; padding: 0 14px 0 6px;
  border: 1px solid var(--dsh-color-border-strong); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel);
  color: var(--dsh-color-ink); cursor: pointer; font: inherit; font-size: var(--dsh-font-size-body); font-weight: 550; text-align: left;
}
.group-auto-reply-ask:hover:not(:disabled) { border-color: var(--dsh-color-brand); background: var(--dsh-color-brand-soft); }
.group-auto-reply-sources button:focus-visible,
.group-auto-reply-ask:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
.group-auto-reply-sources button:disabled,
.group-auto-reply-ask:disabled { cursor: default; opacity: 0.6; }
</style>
