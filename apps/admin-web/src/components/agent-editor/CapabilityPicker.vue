<script setup lang="ts">
import { computed, ref } from 'vue'

/**
 * 上百项的多选：左侧搜索、分类筛选、推荐置顶、按分类分组的勾选列表，右侧已选清单。
 * Skill 与 MCP 共用；条目额外的状态（待批准、不可用等）经 selected-extra 插槽显示在已选清单中。
 * fixed 是平台自动带上、不能取消的条目（如专用的平台内置 Skill），排在已选清单最前、不可移除。
 */
export interface FixedPickerItem {
  value: string
  label: string
  category: string
}

export interface PickerItem {
  value: string
  label: string
  category: string
  description?: string
  disabled?: boolean
  /** 不可选时的原因或补充状态（例如“离线”）。 */
  tag?: string
}

const props = withDefaults(defineProps<{
  items: PickerItem[]
  modelValue: string[]
  recommended?: string[]
  readonly?: boolean
  name: string
  searchPlaceholder?: string
  /** 已选但不在候选中的条目（例如已下线）的显示名。 */
  missingLabel?: (value: string) => string
  fixed?: FixedPickerItem[]
}>(), { recommended: () => [], fixed: () => [], readonly: false, searchPlaceholder: '搜索', missingLabel: (value: string) => value })
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const query = ref('')
const category = ref('')

const byValue = computed(() => new Map(props.items.map(item => [item.value, item])))
const categories = computed(() => {
  const counts = new Map<string, number>()
  for (const item of props.items) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count }))
})
const selected = computed(() => new Set(props.modelValue))

function matches(item: PickerItem) {
  const keyword = query.value.trim().toLowerCase()
  if (category.value && item.category !== category.value) return false
  return !keyword || `${item.label} ${item.description ?? ''} ${item.category}`.toLowerCase().includes(keyword)
}

const recommendedItems = computed(() => props.recommended
  .map(value => byValue.value.get(value)).filter((item): item is PickerItem => Boolean(item && matches(item))))
const groups = computed(() => {
  const result = new Map<string, PickerItem[]>()
  for (const item of props.items) {
    if (!matches(item)) continue
    const list = result.get(item.category) ?? []
    list.push(item)
    result.set(item.category, list)
  }
  return [...result].map(([name, items]) => ({ name, items }))
})
const empty = computed(() => !groups.value.length)

const chosen = computed(() => props.modelValue.map(value => {
  const item = byValue.value.get(value)
  return { value, label: item?.label ?? props.missingLabel(value), category: item?.category ?? '', missing: !item }
}))

function toggle(item: PickerItem, checked: boolean) {
  if (props.readonly) return
  if (checked && !selected.value.has(item.value)) emit('update:modelValue', [...props.modelValue, item.value])
  if (!checked) emit('update:modelValue', props.modelValue.filter(value => value !== item.value))
}

function remove(value: string) {
  if (!props.readonly) emit('update:modelValue', props.modelValue.filter(item => item !== value))
}

function clear() {
  if (!props.readonly) emit('update:modelValue', [])
}

function categoryHue(name: string) {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 7
  return `var(--color-chart-${hash + 1})`
}
</script>

<template>
  <div class="picker" :data-testid="`picker-${name}`">
    <div class="picker__source">
      <el-input v-model="query" clearable :placeholder="searchPlaceholder" :aria-label="searchPlaceholder" class="picker__search" />
      <div v-if="categories.length > 1" class="picker__chips" role="radiogroup" :aria-label="`${name}分类`">
        <button type="button" class="picker__chip" :class="{ 'is-active': !category }" role="radio" :aria-checked="!category" @click="category = ''">全部</button>
        <button
          v-for="item in categories" :key="item.name" type="button" class="picker__chip" :class="{ 'is-active': category === item.name }"
          role="radio" :aria-checked="category === item.name" @click="category = category === item.name ? '' : item.name"
        >{{ item.name }} <span>{{ item.count }}</span></button>
      </div>

      <div class="picker__list" role="group" :aria-label="`可选${name}`">
        <div v-if="recommendedItems.length" class="picker__group" data-testid="picker-recommended">
          <div class="picker__group-head is-recommended">推荐 <span>{{ recommendedItems.length }}</span></div>
          <div v-for="item in recommendedItems" :key="`r:${item.value}`" class="picker__row" :class="{ 'is-disabled': item.disabled }" :title="item.description">
            <el-checkbox :model-value="selected.has(item.value)" :disabled="readonly || (item.disabled && !selected.has(item.value))" @update:model-value="(value: unknown) => toggle(item, Boolean(value))"><span class="picker__label">{{ item.label }}</span></el-checkbox>
            <span class="picker__meta">{{ item.tag || item.category }}</span>
          </div>
        </div>
        <div v-for="group in groups" :key="group.name" class="picker__group">
          <div class="picker__group-head">{{ group.name }} <span>{{ group.items.length }}</span></div>
          <div v-for="item in group.items" :key="item.value" class="picker__row" :class="{ 'is-disabled': item.disabled }" :title="item.description">
            <el-checkbox :model-value="selected.has(item.value)" :disabled="readonly || (item.disabled && !selected.has(item.value))" @update:model-value="(value: unknown) => toggle(item, Boolean(value))"><span class="picker__label">{{ item.label }}</span></el-checkbox>
            <span v-if="item.tag" class="picker__meta">{{ item.tag }}</span>
          </div>
        </div>
        <p v-if="empty" class="picker__empty">{{ items.length ? '没有匹配的结果' : '暂无可选项' }}</p>
      </div>
    </div>

    <div class="picker__chosen" :aria-label="`已选${name}`" role="region">
      <div class="picker__chosen-head">
        <strong>已选 {{ fixed.length + chosen.length }}</strong>
        <el-button v-if="!readonly && chosen.length" link type="primary" @click="clear">清空</el-button>
      </div>
      <ul v-if="fixed.length || chosen.length">
        <li v-for="item in fixed" :key="`fixed:${item.value}`" :data-testid="`picker-fixed-${name}`">
          <span class="picker__dot" :style="{ background: categoryHue(item.category) }" aria-hidden="true" />
          <span class="picker__chosen-label">{{ item.label }}</span>
        </li>
        <li v-for="item in chosen" :key="item.value" :data-testid="`picker-chosen-${name}`">
          <span class="picker__dot" :style="{ background: item.missing ? 'var(--color-text-muted)' : categoryHue(item.category) }" aria-hidden="true" />
          <span class="picker__chosen-label" :class="{ 'is-missing': item.missing }">{{ item.label }}</span>
          <slot name="selected-extra" :value="item.value" />
          <span class="picker__meta">{{ item.category }}</span>
          <button v-if="!readonly" type="button" class="picker__remove" :aria-label="`移除${item.label}`" @click="remove(item.value)">✕</button>
        </li>
      </ul>
      <p v-else class="picker__empty">未选择</p>
    </div>
  </div>
</template>

<style scoped>
.picker { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(260px, 1fr); gap: 16px; }
.picker__source, .picker__chosen { display: flex; min-width: 0; flex-direction: column; border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-bg-base); }
.picker__source { padding: 12px 12px 0; }
.picker__chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.picker__chip { padding: 3px 10px; border: 1px solid var(--color-border); border-radius: 999px; color: var(--color-text-secondary); background: var(--color-bg-base); cursor: pointer; font-size: var(--font-size-badge); }
.picker__chip span { color: var(--color-text-muted); }
.picker__chip:hover { border-color: var(--color-border-strong); }
.picker__chip.is-active { border-color: var(--color-primary); color: var(--color-primary); background: var(--color-primary-light); }
.picker__chip:focus-visible, .picker__remove:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
.picker__list { height: 420px; margin: 10px -12px 0; overflow-y: auto; padding: 0 12px 10px; }
.picker__group + .picker__group { margin-top: 6px; }
.picker__group-head { position: sticky; top: 0; z-index: 1; padding: 8px 2px 4px; color: var(--color-text-heading); background: var(--color-bg-base); font-size: var(--font-size-caption); font-weight: var(--font-weight-title); }
.picker__group-head span { margin-left: 4px; color: var(--color-text-muted); font-weight: normal; }
.picker__group-head.is-recommended { color: var(--color-warning-strong); }
.picker__row { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 0 6px; border-radius: var(--radius-button); }
.picker__row :deep(.el-checkbox) { display: flex; min-width: 0; height: 34px; flex: 1; margin-right: 0; }
.picker__row :deep(.el-checkbox__label) { min-width: 0; flex: 1; overflow: hidden; padding-left: 10px; }
.picker__row:hover { background: var(--color-bg-subtle); }
.picker__row.is-disabled { cursor: not-allowed; }
.picker__row.is-disabled .picker__label { color: var(--color-text-muted); }
.picker__label { display: block; overflow: hidden; color: var(--color-text-primary); font-size: var(--font-size-caption); text-overflow: ellipsis; white-space: nowrap; }
.picker__meta { flex: 0 0 auto; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.picker__empty { margin: 18px 0; color: var(--color-text-muted); font-size: var(--font-size-caption); text-align: center; }
.picker__chosen { padding: 12px 14px; }
.picker__chosen-head { display: flex; align-items: center; justify-content: space-between; min-height: 28px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.picker__chosen ul { margin: 6px 0 0; padding: 0; list-style: none; overflow-y: auto; max-height: 470px; }
.picker__chosen li { display: flex; align-items: center; gap: 8px; min-height: 38px; border-bottom: 1px solid var(--color-border); }
.picker__chosen li:last-child { border-bottom: 0; }
.picker__dot { width: 7px; height: 7px; flex: 0 0 auto; border-radius: 2px; }
.picker__chosen-label { min-width: 0; flex: 1; overflow: hidden; color: var(--color-text-primary); font-size: var(--font-size-caption); text-overflow: ellipsis; white-space: nowrap; }
.picker__chosen-label.is-missing { color: var(--color-text-muted); text-decoration: line-through; }
.picker__remove { padding: 2px 4px; border: 0; color: var(--color-text-muted); background: transparent; cursor: pointer; font-size: var(--font-size-badge); }
.picker__remove:hover { color: var(--color-danger); }
@media (max-width: 860px) { .picker { grid-template-columns: 1fr; } }
</style>
