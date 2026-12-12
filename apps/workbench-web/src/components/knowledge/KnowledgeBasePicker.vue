<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowRight, Notebook } from '@element-plus/icons-vue'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase, SessionKnowledgeBase } from '@/types/knowledge'

/**
 * 对话输入框旁的“添加知识库”（功能规则第 11 节 / 知识库层级方案 D2 §6.4、§6.6）：
 * 只列出本人当前可见的知识库，提供树形浏览与直选——父库仍可作为独立知识库选择，但 D2 服务端会
 * 同时展开其可见子库（最多 20 个可见知识库）；前端不自动归一化、不丢弃用户直选，归一化由服务端保存时完成。
 */
const props = defineProps<{ selected: SessionKnowledgeBase[] }>()
const emit = defineEmits<{ change: [items: SessionKnowledgeBase[]] }>()

interface PickerRow {
  base: KnowledgeBase
  level: number
}

const open = ref(false)
const loading = ref(false)
const error = ref('')
const bases = ref<KnowledgeBase[]>([])
const checked = ref<string[]>([])
const keyword = ref('')
const expanded = ref(new Set<string>())
const loadingChildren = ref(new Set<string>())
const childrenCache = ref(new Map<string, KnowledgeBase[]>())

const knownIds = computed(() => {
  const ids = new Set(bases.value.map(base => base.id))
  for (const list of childrenCache.value.values()) for (const child of list) ids.add(child.id)
  return ids
})
const unavailable = computed(() => props.selected.filter(item => !knownIds.value.has(item.id)))

function collectRows(list: KnowledgeBase[], level: number, rows: PickerRow[]) {
  for (const base of list) {
    rows.push({ base, level })
    if (!expanded.value.has(base.id)) continue
    const children = childrenCache.value.get(base.id)
    if (children) collectRows(children, level + 1, rows)
  }
  return rows
}

const rows = computed(() => {
  const all = collectRows(bases.value, 0, [])
  const text = keyword.value.trim().toLowerCase()
  if (!text) return all
  return all.filter(row => row.base.name.toLowerCase().includes(text))
})

async function show() {
  open.value = true
  checked.value = props.selected.map(item => item.id)
  expanded.value = new Set()
  childrenCache.value = new Map()
  loadingChildren.value = new Set()
  keyword.value = ''
  loading.value = true
  error.value = ''
  try {
    bases.value = await workbenchApi.listKnowledgeBases({ stats: false })
  } catch (cause) {
    bases.value = []
    error.value = cause instanceof Error ? cause.message : '知识库服务暂不可用，请稍后重试'
  } finally {
    loading.value = false
  }
}

async function toggleChildren(base: KnowledgeBase) {
  if (expanded.value.has(base.id)) {
    expanded.value.delete(base.id)
    return
  }
  expanded.value.add(base.id)
  if (childrenCache.value.has(base.id) || loadingChildren.value.has(base.id)) return
  loadingChildren.value.add(base.id)
  try {
    const children = await workbenchApi.listKnowledgeBaseChildren(base.id)
    childrenCache.value.set(base.id, children)
  } catch (cause) {
    expanded.value.delete(base.id)
    error.value = cause instanceof Error ? cause.message : '子库读取失败，请稍后重试'
  } finally {
    loadingChildren.value.delete(base.id)
  }
}

function confirm() {
  const chosen = new Set(checked.value)
  const byId = new Map<string, KnowledgeBase>()
  for (const base of bases.value) byId.set(base.id, base)
  for (const list of childrenCache.value.values()) for (const child of list) byId.set(child.id, child)
  // D2 只做直选提交：父库与子库同时选中时都保留，归一化（祖先覆盖后代）由服务端保存时完成，前端不自动丢弃用户选择。
  const items: SessionKnowledgeBase[] = [
    ...unavailable.value.filter(item => chosen.has(item.id)),
    ...checked.value
      .map(id => byId.get(id))
      .filter((base): base is KnowledgeBase => Boolean(base))
      .map(base => ({
        id: base.id,
        name: base.name,
        available: true,
        includedCount: typeof base.includedCount === 'number' ? base.includedCount : 1,
      })),
  ]
  open.value = false
  emit('change', items)
}
</script>

<template>
  <button class="knowledge-picker__trigger" type="button" aria-label="添加知识库" title="添加知识库" @click="show">
    <el-icon aria-hidden="true"><Notebook /></el-icon>
    <span class="knowledge-picker__label">添加知识库</span>
  </button>
  <el-dialog v-model="open" title="添加知识库" width="520px" append-to-body>
    <p class="knowledge-picker__hint" data-testid="knowledge-picker-hint">
      只列出你当前可以查看的知识库，可按树展开浏览并直接选择。<strong>选择父库时将同时检索其可见子库（最多 20 个可见知识库）</strong>。
    </p>
    <p class="knowledge-picker__hint">扫描件需完成文字识别后才能检索，可在知识库文档列表查看提示。</p>
    <el-input v-model="keyword" clearable placeholder="搜索知识库名称" aria-label="搜索知识库名称" class="knowledge-picker__search" />
    <el-skeleton v-if="loading" :rows="3" animated />
    <el-empty v-else-if="error" :description="error" :image-size="64" />
    <el-empty v-else-if="!bases.length" description="还没有你可以查看的知识库" :image-size="64" />
    <el-empty v-else-if="!rows.length" description="没有匹配的知识库" :image-size="64" />
    <el-checkbox-group v-else v-model="checked" class="knowledge-picker__list" aria-label="可选知识库">
      <div v-for="row in rows" :key="row.base.id" class="knowledge-picker__row" :style="{ paddingLeft: `${row.level * 20}px` }">
        <button
          v-if="row.base.visibleChildCount > 0"
          type="button"
          class="knowledge-picker__expand"
          :aria-label="expanded.has(row.base.id) ? `收起 ${row.base.name} 的子库` : `展开 ${row.base.name} 的子库`"
          :aria-expanded="expanded.has(row.base.id)"
          @click="toggleChildren(row.base)"
        >
          <el-icon :class="{ 'is-expanded': expanded.has(row.base.id) }"><ArrowRight /></el-icon>
        </button>
        <span v-else class="knowledge-picker__expand knowledge-picker__expand--empty" aria-hidden="true" />
        <el-checkbox :value="row.base.id" :aria-label="row.base.name" class="knowledge-picker__item">
          <span class="knowledge-picker__name">{{ row.base.name }}</span>
          <span class="knowledge-picker__meta">
            <template v-if="row.base.hasHiddenParent">上级库不可见 · 可作为独立知识库选择</template>
            <template v-else-if="row.base.scope === 'personal'">我的个人库 · 仅自己可见</template>
            <template v-else>归属 {{ row.base.ownerDepartmentName }}</template>
          </span>
        </el-checkbox>
      </div>
    </el-checkbox-group>
    <template #footer>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :disabled="loading" @click="confirm">确定</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.knowledge-picker__trigger {
  display: inline-flex;
  min-height: 30px;
  align-items: center;
  gap: 5px;
  padding: 0 10px;
  border: 1px solid var(--dsh-color-border);
  border-radius: 8px;
  background: var(--dsh-color-panel);
  color: var(--dsh-color-text);
  cursor: pointer;
  font-size: var(--dsh-font-size-caption);
}

.knowledge-picker__trigger:hover {
  border-color: var(--dsh-color-border-strong);
  background: var(--dsh-color-canvas);
}

.knowledge-picker__hint {
  margin: 0 0 12px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
}

.knowledge-picker__hint strong {
  color: var(--dsh-color-text);
}

.knowledge-picker__search {
  margin-bottom: 10px;
}

.knowledge-picker__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 46vh;
  overflow: auto;
}

.knowledge-picker__row {
  display: flex;
  align-items: center;
  gap: 2px;
}

.knowledge-picker__expand {
  display: inline-grid;
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsh-color-muted);
  cursor: pointer;
  font-size: var(--dsh-font-size-badge);
}

.knowledge-picker__expand:hover {
  background: var(--dsh-color-canvas);
}

.knowledge-picker__expand .el-icon {
  transition: transform 120ms ease;
}

.knowledge-picker__expand .el-icon.is-expanded {
  transform: rotate(90deg);
}

.knowledge-picker__expand--empty {
  pointer-events: none;
}

.knowledge-picker__item {
  width: 100%;
  height: auto;
  min-height: 46px;
  margin-right: 0;
  padding: 6px 12px;
}

.knowledge-picker__item :deep(.el-checkbox__label) {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.knowledge-picker__name {
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-body);
}

.knowledge-picker__meta {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

/* 窄屏（与对话输入框胶囊同一断点）：输入框旁只显示图标，名称在可访问名称与提示中。 */
@media (max-width: 820px) {
  .knowledge-picker__trigger { width: 32px; height: 32px; padding: 0; justify-content: center; border-color: transparent; background: transparent; font-size: var(--dsh-font-size-section); }
  .knowledge-picker__label { display: none; }
}
</style>
