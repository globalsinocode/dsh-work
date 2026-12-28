<script setup lang="ts">
import CollabAvatar from './CollabAvatar.vue'
import type { GroupRecommendation } from '@/types/domain'

/**
 * 群聊里推荐的 AI 同事（GC-S4，功能规则 2.4）：在群里的可以“交给它”，点过后原处变成谁交给了谁；不在群里或只能单聊的，
 * 只有提问者看得到“单聊”。
 */
defineProps<{
  recommendations: GroupRecommendation[]
  /** 能在群里发言；归档后只剩单聊。 */
  canHandOff: boolean
  sending: boolean
}>()
const emit = defineEmits<{ handoff: [recommendation: GroupRecommendation]; chat: [recommendation: GroupRecommendation] }>()
</script>

<template>
  <div class="group-recommendations" data-testid="group-recommendations">
    <template v-for="item in recommendations" :key="item.id">
      <p v-if="item.handedOffBy" class="group-recommendations__handed">{{ item.handedOffBy.userName }} 已交给 {{ item.name }}</p>
      <button
        v-else-if="item.action === 'chat' || canHandOff"
        type="button"
        class="group-recommendations__next"
        :disabled="item.action === 'handoff' && sending"
        @click="item.action === 'chat' ? emit('chat', item) : emit('handoff', item)"
      >
        <CollabAvatar kind="agent" :size="24" />{{ item.action === 'chat' ? `和${item.name}单聊` : `交给${item.name}` }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.group-recommendations { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.group-recommendations:empty { display: none; }
.group-recommendations__handed { width: 100%; margin: 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
.group-recommendations__next {
  display: inline-flex; min-height: 36px; align-items: center; gap: 8px; padding: 0 14px 0 6px;
  border: 1px solid var(--dsh-color-border-strong); border-radius: var(--dsh-radius-md); background: var(--dsh-color-panel);
  color: var(--dsh-color-ink); cursor: pointer; font: inherit; font-size: var(--dsh-font-size-body); font-weight: 550; text-align: left;
}
.group-recommendations__next:hover:not(:disabled) { border-color: var(--dsh-color-brand); background: var(--dsh-color-brand-soft); }
.group-recommendations__next:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
.group-recommendations__next:disabled { cursor: default; opacity: 0.6; }
</style>
