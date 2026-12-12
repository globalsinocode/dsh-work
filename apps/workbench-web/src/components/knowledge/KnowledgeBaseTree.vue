<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'

const props = defineProps<{ currentBase: KnowledgeBase; revision: number }>()
const emit = defineEmits<{ select: [id: string] }>()
const roots = ref<KnowledgeBase[]>([])
const children = ref<Record<string, KnowledgeBase[]>>({})
const expanded = ref<Set<string>>(new Set())
const loading = ref<Set<string>>(new Set())
const errors = ref<Record<string, string>>({})
const error = ref('')
const busy = ref(false)
const tree = ref<HTMLElement>()
let generation = 0
const rows = computed(() => {
  const result: Array<{ base: KnowledgeBase; depth: number }> = []
  const seen = new Set<string>()
  function visit(items: KnowledgeBase[], depth: number) {
    for (const base of items) {
      if (seen.has(base.id)) continue
      seen.add(base.id)
      result.push({ base, depth })
      if (expanded.value.has(base.id)) visit(children.value[base.id] ?? [], depth + 1)
    }
  }
  visit(roots.value, 0)
  return result
})

async function expand(base: KnowledgeBase, version = generation) {
  if (!base.visibleChildCount || loading.value.has(base.id)) return
  if (!children.value[base.id]) {
    loading.value = new Set(loading.value).add(base.id)
    try {
      const items = await workbenchApi.listKnowledgeBaseChildren(base.id, { stats: false })
      if (version !== generation) return
      children.value = { ...children.value, [base.id]: items }
      delete errors.value[base.id]
    } catch (cause) {
      if (version === generation) errors.value[base.id] = cause instanceof Error ? cause.message : '子库读取失败'
      return
    } finally {
      if (version === generation) { const next = new Set(loading.value); next.delete(base.id); loading.value = next }
    }
  }
  if (version === generation) expanded.value = new Set(expanded.value).add(base.id)
}
function toggle(base: KnowledgeBase) {
  if (expanded.value.has(base.id)) { const next = new Set(expanded.value); next.delete(base.id); expanded.value = next }
  else void expand(base)
}
async function reload() {
  const version = ++generation
  busy.value = true
  error.value = ''
  roots.value = []
  children.value = {}
  errors.value = {}
  expanded.value = new Set()
  loading.value = new Set()
  try {
    const items = await workbenchApi.listKnowledgeBases({ stats: false })
    if (version !== generation) return
    roots.value = items
    for (const ancestor of props.currentBase.hasHiddenParent ? [] : props.currentBase.ancestors) {
      const row = rows.value.find(item => item.base.id === ancestor.id)
      if (row) await expand(row.base, version)
      if (version !== generation) return
    }
  } catch (cause) {
    if (version === generation) error.value = cause instanceof Error ? cause.message : '知识库目录读取失败'
  } finally { if (version === generation) busy.value = false }
}
function keydown(event: KeyboardEvent, index: number) {
  const row = rows.value[index]
  if (!row) return
  if (event.key === 'ArrowRight') { event.preventDefault(); void expand(row.base); return }
  if (event.key === 'ArrowLeft') { event.preventDefault(); if (expanded.value.has(row.base.id)) toggle(row.base); return }
  const target = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? rows.value.length - 1 : undefined
  if (target !== undefined) {
    event.preventDefault()
    tree.value?.querySelectorAll<HTMLButtonElement>('.knowledge-tree__select')[Math.max(0, Math.min(rows.value.length - 1, target))]?.focus()
  }
}
onBeforeUnmount(() => { generation += 1 })
watch(() => [props.currentBase.id, props.revision], () => { void reload() }, { immediate: true })
</script>

<template>
  <nav class="knowledge-tree" aria-label="知识库目录">
    <h2>知识库目录</h2>
    <p>选择知识库，查看其中的直属文档</p>
    <div v-if="error" role="alert">{{ error }} <el-button link @click="reload">重试目录</el-button></div>
    <p v-if="busy" role="status">正在定位知识库…</p>
    <ul ref="tree" aria-label="知识库层级">
      <li v-for="(row, index) in rows" :key="row.base.id" :style="{ paddingLeft: `${row.depth * 16}px` }">
        <button v-if="row.base.visibleChildCount" class="knowledge-tree__expand" type="button" :aria-label="`${expanded.has(row.base.id) ? '收起' : '展开'} ${row.base.name}`" :aria-expanded="expanded.has(row.base.id)" :disabled="loading.has(row.base.id)" @click="toggle(row.base)">{{ expanded.has(row.base.id) ? '▾' : '▸' }}</button>
        <span v-else class="knowledge-tree__leaf" aria-hidden="true">·</span>
        <button class="knowledge-tree__select" :class="{ 'is-current': row.base.id === currentBase.id }" type="button" :aria-current="row.base.id === currentBase.id ? 'page' : undefined" :aria-label="`选择知识库 ${row.base.name}`" @keydown="keydown($event, index)" @click="emit('select', row.base.id)">
          <span>{{ row.base.name }}</span><small v-if="row.base.hasHiddenParent">上级库不可见</small>
        </button>
        <span v-if="errors[row.base.id]" class="knowledge-tree__error" role="alert">{{ errors[row.base.id] }} <el-button link @click="expand(row.base)">重试</el-button></span>
      </li>
    </ul>
  </nav>
</template>

<style scoped>
.knowledge-tree { padding: 20px 12px; }
.knowledge-tree h2 { margin: 0 8px 8px; font-size: var(--dsh-font-size-body); }
.knowledge-tree p { margin: 8px; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
.knowledge-tree ul { margin: 16px 0; padding: 0; list-style: none; }
.knowledge-tree li { display: flex; flex-wrap: wrap; align-items: center; margin: 2px 0; }
.knowledge-tree__expand, .knowledge-tree__leaf { width: 24px; flex: 0 0 24px; text-align: center; }
.knowledge-tree__expand { min-height: 32px; border: 0; border-radius: 4px; background: transparent; cursor: pointer; }
.knowledge-tree__select { display: flex; flex: 1; min-width: 0; flex-direction: column; align-items: flex-start; padding: 9px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dsh-color-text); text-align: left; font: inherit; font-size: var(--dsh-font-size-body); cursor: pointer; overflow-wrap: anywhere; }
.knowledge-tree__select:hover, .knowledge-tree__expand:hover { background: #f0f4f1; }
.knowledge-tree__select.is-current { background: #e7f2ec; color: #1f5a49; font-weight: 600; }
.knowledge-tree__select:focus-visible, .knowledge-tree__expand:focus-visible { outline: 2px solid #7bb8a6; }
.knowledge-tree small, .knowledge-tree__error { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
</style>
