<script setup lang="ts">
/** 知识库文档的文字预览：知识库详情与群助手回复的来源（GC-S5）共用。 */
defineProps<{ preview: { title: string; text: string; truncated: boolean; location?: string } | null }>()
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <el-dialog
    :model-value="Boolean(preview)"
    :title="preview ? `预览：${preview.title}` : '预览'"
    width="min(720px, calc(100vw - 32px))"
    append-to-body
    @close="emit('close')"
  >
    <p v-if="preview?.location" class="knowledge-preview__location">所在位置：{{ preview.location }}</p>
    <pre class="knowledge-preview">{{ preview?.text }}</pre>
    <p v-if="preview?.truncated" class="knowledge-preview__hint">预览只显示前 200 KB，完整内容请下载原文件。</p>
  </el-dialog>
</template>

<style scoped>
.knowledge-preview {
  max-height: 60vh;
  margin: 0;
  overflow: auto;
  color: var(--dsh-color-text);
  font-family: inherit;
  font-size: var(--dsh-font-size-caption);
  line-height: 1.7;
  white-space: pre-wrap;
}
.knowledge-preview__location { margin: 0 0 8px; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
.knowledge-preview__hint { margin: 8px 0 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
</style>
