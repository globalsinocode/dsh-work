<script setup lang="ts">
import { computed } from 'vue'
import { Close, Notebook } from '@element-plus/icons-vue'

import type { SessionKnowledgeBase } from '@/types/knowledge'

/**
 * 输入框上方“本对话检索”的知识库标签（功能规则第 11 节 / 知识库层级方案 D2 §6.4、§6.6）：
 * - 服务端返回的 `includedCount` 含所选库自身，芯片“含 N 个可见子库”取 `includedCount - 1`，不把自身计为子库。
 * - 不在前端聚合或去重不同芯片的子库数：每个选中库只展示自己的数量；重复的同一选中库只展示一次，避免重复文案。
 * - `truncated` / `hiddenParentSkipped` 只做可见提醒，不阻止已有选择、移除或继续提问；隐藏祖先名称不进入界面。
 */
const props = defineProps<{ items: SessionKnowledgeBase[] }>()
const emit = defineEmits<{ remove: [id: string] }>()

/** D1 直选语义下服务端可能重复返回同一库；按选中库去重展示，不做任何“子库已包含”合并。 */
const displayItems = computed(() => {
  const seen = new Set<string>()
  return props.items.filter(item => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
})

const truncated = computed(() => props.items.some(item => item.truncated === true))
const hiddenParentSkipped = computed(() => props.items.some(item => item.hiddenParentSkipped === true))

/** 子库数 = includedCount - 1；自身不算子库，旧服务端缺失该字段时不承诺包含关系。 */
function visibleChildCount(item: SessionKnowledgeBase): number {
  const included = item.includedCount
  if (typeof included !== 'number' || !Number.isFinite(included)) return 0
  return Math.max(0, Math.trunc(included) - 1)
}
</script>

<template>
  <div v-if="items.length" class="knowledge-chips" aria-label="本对话检索的知识库">
    <span class="knowledge-chips__label">本对话检索：</span>
    <span
      v-for="item in displayItems"
      :key="item.id"
      class="knowledge-chip"
      :class="{ 'knowledge-chip--unavailable': !item.available }"
      data-testid="knowledge-chip"
    >
      <el-icon aria-hidden="true"><Notebook /></el-icon>
      <span class="knowledge-chip__name">{{ item.name }}<template v-if="!item.available">（已无权查看）</template></span>
      <span
        v-if="item.available && visibleChildCount(item) > 0"
        class="knowledge-chip__included"
        data-testid="knowledge-chip-included-count"
      >含 {{ visibleChildCount(item) }} 个可见子库</span>
      <button type="button" :aria-label="`移除知识库 ${item.name}`" @click="emit('remove', item.id)">
        <el-icon><Close /></el-icon>
      </button>
    </span>
    <p v-if="truncated" class="knowledge-chips__notice" role="status" data-testid="knowledge-truncated-notice">
      选择范围超过 20 个可见知识库，仅检索前 20 个；可减少选择或改选子库
    </p>
    <p v-if="hiddenParentSkipped" class="knowledge-chips__notice knowledge-chips__notice--warning" role="alert" data-testid="knowledge-hidden-parent-notice">
      父库已不可见，已跳过其子库，请重新选择
    </p>
  </div>
</template>

<style scoped>
.knowledge-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  /* 与输入框文字对齐（TaskComposer 的输入区左右内边距约 13～17px）。 */
  padding: 12px 15px 0;
}

.knowledge-chips__label {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.knowledge-chip {
  display: inline-flex;
  min-height: 26px;
  align-items: center;
  gap: 4px;
  padding: 0 2px 0 9px;
  border-radius: 999px;
  background: var(--dsh-color-brand-soft);
  color: var(--dsh-color-brand-dark);
  font-size: var(--dsh-font-size-caption);
}

.knowledge-chip__included {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.knowledge-chip--unavailable {
  background: var(--dsh-color-canvas);
  color: var(--dsh-color-muted);
  text-decoration: line-through;
}

.knowledge-chip button {
  display: inline-grid;
  width: 22px;
  height: 22px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.knowledge-chip button:hover {
  background: rgb(53 100 232 / 12%);
}

/* 截断与失权提示独占一行，但不禁用标签、选择器或输入框。 */
.knowledge-chips__notice {
  flex-basis: 100%;
  margin: 2px 0 0;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
  line-height: 1.6;
}

.knowledge-chips__notice--warning {
  color: var(--dsh-color-warning);
}
</style>
