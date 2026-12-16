<script setup lang="ts">
import type { AgentReleaseCheck } from '@/types/domain'

/** 发布清单中的验证前检查：每项一行；不阻断验证的提示（MCP、企业知识）跟在后面。 */
defineProps<{
  checks: AgentReleaseCheck[]
  usesMcp: boolean
  knowledgeEnabled: boolean
}>()
const emit = defineEmits<{ fix: [id: string] }>()
</script>

<template>
  <ul class="check-list" aria-label="验证前检查">
    <li v-for="check in checks" :key="check.id" :class="check.passed ? 'is-passed' : 'is-failed'" :data-check="check.id">
      <span class="check-list__mark" aria-hidden="true">{{ check.passed ? '✓' : '!' }}</span>
      <div class="check-list__text">
        <strong>{{ check.label }}</strong>
        <small :title="check.detail">{{ check.detail }}</small>
        <small v-if="check.warning" class="check-list__warning" data-testid="release-check-warning">{{ check.warning }}</small>
      </div>
      <el-button v-if="!check.passed && (check.id === 'audience' || check.id === 'capabilities')" link type="primary" size="small" @click="emit('fix', check.id)">去设置</el-button>
    </li>
    <li v-if="usesMcp" class="is-note" title="MCP 的上游权限由连接器凭据决定；发布时会复核连接范围，正式运行才会调用。">
      <span class="check-list__mark" aria-hidden="true">i</span>
      <div class="check-list__text"><small>验证运行不调用 MCP 连接器</small></div>
    </li>
    <li v-if="knowledgeEnabled" class="is-note" title="员工在对话中添加知识库后，回答会引用知识库内容，这部分效果需要在员工端实际对话中确认。">
      <span class="check-list__mark" aria-hidden="true">i</span>
      <div class="check-list__text"><small>验证运行不检索企业知识库</small></div>
    </li>
  </ul>
</template>

<style scoped>
.check-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.check-list li { display: flex; align-items: flex-start; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--color-border); }
.check-list li:last-child { border-bottom: 0; }
.check-list__mark { display: inline-grid; width: 18px; height: 18px; flex: 0 0 auto; place-items: center; margin-top: 1px; border-radius: 50%; font-size: var(--font-size-micro); font-weight: var(--font-weight-heading); }
.is-passed .check-list__mark { color: var(--color-success-strong); background: var(--color-success-light); }
.is-failed .check-list__mark { color: var(--color-danger-strong); background: var(--color-danger-light); }
.is-note .check-list__mark { color: var(--color-text-muted); background: var(--color-bg-subtle); font-style: italic; }
.check-list__text { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.check-list__text strong { color: var(--color-text-primary); font-size: var(--font-size-caption); font-weight: var(--font-weight-title); }
.check-list__text small { overflow: hidden; color: var(--color-text-muted); font-size: var(--font-size-badge); line-height: 1.5; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.is-failed .check-list__text small { color: var(--color-danger); }
.check-list__warning { color: var(--color-warning-strong) !important; }
</style>
