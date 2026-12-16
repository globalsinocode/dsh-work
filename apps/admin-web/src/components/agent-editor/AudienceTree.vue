<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { adminApi } from '@/api/client'
import type { ResourceVisibility, VisibilityAudiencePreview, VisibilityInput, VisibilityOptions } from '@/types/domain'
import { isEmptyVisibility } from '@/utils/visibility'

/**
 * 谁能用：一棵树完成全部员工、部门与人员的选择。第一行“全部员工”勾上后其余自动包含；
 * 部门勾上即含下级与成员，展开后可只勾个别人员。右侧是已选清单与覆盖人数。
 */
const props = withDefaults(defineProps<{
  modelValue: VisibilityInput
  saved?: ResourceVisibility | null
  disabled?: boolean
}>(), { saved: null, disabled: false })
const emit = defineEmits<{ 'update:modelValue': [value: VisibilityInput] }>()

let shared: Promise<VisibilityOptions> | undefined
const options = ref<VisibilityOptions>({ departments: [], employees: [] })
const loadError = ref('')
const loading = ref(true)
async function loadOptions() {
  loading.value = true
  loadError.value = ''
  try {
    shared ??= adminApi.getVisibilityOptions()
    options.value = await shared
  } catch (cause) {
    shared = undefined
    loadError.value = cause instanceof Error ? cause.message : '无法读取部门与人员'
  } finally {
    loading.value = false
  }
}
onMounted(loadOptions)

interface Department { id: string; name: string; parentId: string | null }
const departments = computed(() => new Map(options.value.departments.map(item => [item.id, item as Department])))
const childrenOf = computed(() => {
  const map = new Map<string | null, Department[]>()
  for (const item of options.value.departments) {
    const key = item.parentId && departments.value.has(item.parentId) ? item.parentId : null
    map.set(key, [...(map.get(key) ?? []), item])
  }
  return map
})
/** 顶层：唯一的根（全公司）下的一级部门；没有统一根时直接列出各根。 */
const topLevel = computed(() => {
  const roots = childrenOf.value.get(null) ?? []
  if (roots.length === 1 && (childrenOf.value.get(roots[0]!.id) ?? []).length) return childrenOf.value.get(roots[0]!.id)!
  return roots
})
const UNASSIGNED = '__unassigned__'
const membersOf = computed(() => {
  const map = new Map<string, VisibilityOptions['employees']>()
  for (const person of options.value.employees) {
    const key = person.departmentId && departments.value.has(person.departmentId) ? person.departmentId : UNASSIGNED
    map.set(key, [...(map.get(key) ?? []), person])
  }
  return map
})
const headcount = computed(() => {
  const counts = new Map<string, number>()
  const count = (id: string): number => {
    if (counts.has(id)) return counts.get(id)!
    const total = (membersOf.value.get(id)?.length ?? 0) + (childrenOf.value.get(id) ?? []).reduce((sum, child) => sum + count(child.id), 0)
    counts.set(id, total)
    return total
  }
  for (const item of options.value.departments) count(item.id)
  return counts
})

const selectedDepartments = computed(() => new Map(props.modelValue.departments.map(item => [item.id, item.includeDescendants])))
const selectedUsers = computed(() => new Set(props.modelValue.userIds))

/** 被上级部门（含下级）或全部员工覆盖：显示为已勾选且不可单独操作。 */
function coveredDepartment(id: string): boolean {
  if (props.modelValue.all) return true
  let parent = departments.value.get(id)?.parentId ?? null
  while (parent) {
    if (selectedDepartments.value.get(parent) === true) return true
    parent = departments.value.get(parent)?.parentId ?? null
  }
  return false
}
function coveredPerson(departmentId: string | null | undefined): boolean {
  if (props.modelValue.all) return true
  if (!departmentId) return false
  return selectedDepartments.value.has(departmentId) || coveredDepartment(departmentId)
}

function update(next: Partial<VisibilityInput>) {
  emit('update:modelValue', { ...props.modelValue, ...next })
}
function toggleAll(checked: boolean) {
  update({ all: checked })
}
function toggleDepartment(id: string, checked: boolean) {
  if (checked) {
    // 勾选部门后，它覆盖的下级部门与人员不再单独列出。
    const descendants = new Set<string>()
    const walk = (parent: string) => { for (const child of childrenOf.value.get(parent) ?? []) { descendants.add(child.id); walk(child.id) } }
    walk(id)
    const covered = new Set([id, ...descendants])
    update({
      departments: [...props.modelValue.departments.filter(item => !descendants.has(item.id)), { id, includeDescendants: true }],
      userIds: props.modelValue.userIds.filter(userId => !covered.has(options.value.employees.find(person => person.id === userId)?.departmentId ?? '')),
    })
  } else {
    update({ departments: props.modelValue.departments.filter(item => item.id !== id) })
  }
}
function togglePerson(id: string, checked: boolean) {
  update({ userIds: checked ? [...props.modelValue.userIds, id] : props.modelValue.userIds.filter(item => item !== id) })
}

const expanded = ref(new Set<string>())
function toggleExpand(id: string) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

interface Row { kind: 'department' | 'person' | 'group'; id: string; name: string; depth: number; count?: number; expandable?: boolean; departmentId?: string | null; hint?: string }
const query = ref('')
const rows = computed<Row[]>(() => {
  const keyword = query.value.trim().toLowerCase()
  if (keyword) {
    return [
      ...options.value.departments.filter(item => item.parentId && item.name.toLowerCase().includes(keyword))
        .map(item => ({ kind: 'department' as const, id: item.id, name: item.name, depth: 0, count: headcount.value.get(item.id) })),
      ...options.value.employees.filter(item => item.name.toLowerCase().includes(keyword))
        .map(item => ({ kind: 'person' as const, id: item.id, name: item.name, depth: 0, departmentId: item.departmentId, hint: item.departmentName ?? undefined })),
    ]
  }
  const list: Row[] = []
  const visit = (items: Department[], depth: number) => {
    for (const item of items) {
      const children = childrenOf.value.get(item.id) ?? []
      const members = membersOf.value.get(item.id) ?? []
      list.push({ kind: 'department', id: item.id, name: item.name, depth, count: headcount.value.get(item.id), expandable: Boolean(children.length || members.length) })
      if (!expanded.value.has(item.id)) continue
      visit(children, depth + 1)
      for (const person of members) list.push({ kind: 'person', id: person.id, name: person.name, depth: depth + 1, departmentId: person.departmentId })
    }
  }
  visit(topLevel.value, 0)
  const unassigned = membersOf.value.get(UNASSIGNED) ?? []
  if (unassigned.length) {
    list.push({ kind: 'group', id: UNASSIGNED, name: '未分配部门', depth: 0, count: unassigned.length, expandable: true })
    if (expanded.value.has(UNASSIGNED)) {
      for (const person of unassigned) list.push({ kind: 'person', id: person.id, name: person.name, depth: 1, departmentId: null })
    }
  }
  return list
})
const totalEmployees = computed(() => options.value.employees.length)

const departmentName = (id: string) => departments.value.get(id)?.name
  ?? props.saved?.departments.find(item => item.id === id)?.name ?? id
const userName = (id: string) => options.value.employees.find(item => item.id === id)?.name
  ?? props.saved?.users.find(item => item.id === id)?.name ?? id

const preview = ref<VisibilityAudiencePreview>()
let previewTimer: ReturnType<typeof setTimeout> | undefined
let previewRequest = 0
watch(() => JSON.stringify(props.modelValue), () => {
  clearTimeout(previewTimer)
  preview.value = undefined
  const current = ++previewRequest
  if (isEmptyVisibility(props.modelValue)) return
  const value = props.modelValue
  previewTimer = setTimeout(async () => {
    try {
      const result = await adminApi.previewVisibilityAudience(value)
      if (current === previewRequest) preview.value = result
    } catch {
      // 人数只是提示：读取失败时不显示。
    }
  }, 250)
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(previewTimer))
</script>

<template>
  <div class="audience" data-testid="audience-tree">
    <div class="audience__source">
      <el-input v-model="query" clearable placeholder="搜索部门或人员" aria-label="搜索部门或人员" />
      <div class="audience__list" role="tree" aria-label="谁能用它" v-loading="loading">
        <div v-if="!query" class="audience__row audience__row--all" role="treeitem" :aria-selected="modelValue.all">
          <el-checkbox :model-value="modelValue.all" :disabled="disabled" data-testid="audience-all" @update:model-value="(value: unknown) => toggleAll(Boolean(value))"><span class="audience__name">全部员工</span></el-checkbox>
          <span class="audience__count">{{ totalEmployees || '' }}</span>
        </div>
        <div
          v-for="row in rows" :key="`${row.kind}:${row.id}`" class="audience__row" :class="`audience__row--${row.kind}`"
          role="treeitem" :aria-level="row.depth + 2" :aria-expanded="row.expandable ? expanded.has(row.id) : undefined"
          :style="{ paddingLeft: `${10 + row.depth * 22}px` }"
        >
          <button v-if="row.expandable" type="button" class="audience__caret" :class="{ 'is-open': expanded.has(row.id) }" :aria-label="`${expanded.has(row.id) ? '收起' : '展开'}${row.name}`" @click="toggleExpand(row.id)">›</button>
          <span v-else class="audience__caret-space" />
          <el-checkbox
            v-if="row.kind === 'department'"
            :model-value="selectedDepartments.has(row.id) || coveredDepartment(row.id)"
            :disabled="disabled || coveredDepartment(row.id)"
            @update:model-value="(value: unknown) => toggleDepartment(row.id, Boolean(value))"
          ><span class="audience__name">{{ row.name }}</span></el-checkbox>
          <el-checkbox
            v-else-if="row.kind === 'person'"
            :model-value="selectedUsers.has(row.id) || coveredPerson(row.departmentId)"
            :disabled="disabled || coveredPerson(row.departmentId)"
            @update:model-value="(value: unknown) => togglePerson(row.id, Boolean(value))"
          ><span class="audience__name">{{ row.name }}</span></el-checkbox>
          <span v-else class="audience__name audience__group" @click="toggleExpand(row.id)">{{ row.name }}</span>
          <span v-if="row.hint" class="audience__count">{{ row.hint }}</span>
          <span v-else-if="row.count !== undefined" class="audience__count">{{ row.count }}</span>
        </div>
        <p v-if="loadError" class="audience__error">{{ loadError }} <el-button link type="primary" @click="loadOptions">重试</el-button></p>
        <p v-else-if="query && !rows.length" class="audience__empty">没有匹配的部门或人员</p>
      </div>
    </div>

    <div class="audience__chosen" role="region" aria-label="已选">
      <strong class="audience__chosen-head">已选</strong>
      <div class="audience__chips">
        <span v-if="modelValue.all" class="audience__chip is-all" data-testid="audience-chosen">全部员工</span>
        <template v-else>
          <span v-for="item in modelValue.departments" :key="`d:${item.id}`" class="audience__chip" data-testid="audience-chosen">
            {{ departmentName(item.id) }}<small v-if="!item.includeDescendants">仅本部门</small>
            <button v-if="!disabled" type="button" :aria-label="`移除${departmentName(item.id)}`" @click="toggleDepartment(item.id, false)">✕</button>
          </span>
          <span v-for="id in modelValue.userIds" :key="`u:${id}`" class="audience__chip is-person" data-testid="audience-chosen">
            {{ userName(id) }}
            <button v-if="!disabled" type="button" :aria-label="`移除${userName(id)}`" @click="togglePerson(id, false)">✕</button>
          </span>
        </template>
        <span v-if="isEmptyVisibility(modelValue)" class="audience__none">未选择</span>
      </div>
      <div v-if="preview" class="audience__total" :class="preview.includesActor ? 'is-ok' : 'is-warning'" role="status" aria-live="polite" data-testid="visibility-audience">
        <span class="audience__total-number">{{ preview.userCount }}</span> 人可以使用
        <small>{{ preview.includesActor ? '包含你' : '不包含你' }}</small>
      </div>
    </div>
  </div>
</template>

<style scoped>
.audience { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(260px, 1fr); gap: 16px; }
.audience__source, .audience__chosen { min-width: 0; border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-bg-base); }
.audience__source { padding: 12px 12px 6px; }
.audience__list { height: 440px; margin: 10px -12px 0; overflow-y: auto; padding: 0 6px; }
.audience__row { display: flex; align-items: center; gap: 8px; min-height: 36px; padding-right: 10px; border-radius: var(--radius-button); }
.audience__row:hover { background: var(--color-bg-subtle); }
.audience__row--all { margin-bottom: 4px; padding-left: 32px; border-bottom: 1px solid var(--color-border); border-radius: 0; }
.audience__row--all .audience__name { font-weight: var(--font-weight-title); }
.audience__row--group .audience__name { color: var(--color-text-secondary); }
.audience__caret, .audience__caret-space { display: inline-grid; width: 18px; height: 18px; flex: 0 0 auto; place-items: center; }
.audience__caret { padding: 0; border: 0; border-radius: 4px; color: var(--color-text-muted); background: transparent; cursor: pointer; font-size: 16px; line-height: 1; transition: transform 120ms ease; }
.audience__caret.is-open { transform: rotate(90deg); }
.audience__caret:focus-visible { outline: 2px solid var(--color-primary); }
.audience__row :deep(.el-checkbox) { display: flex; min-width: 0; height: 36px; flex: 1; margin-right: 0; }
.audience__row :deep(.el-checkbox__label) { min-width: 0; flex: 1; overflow: hidden; padding-left: 8px; }
.audience__name { display: block; overflow: hidden; color: var(--color-text-primary); font-size: var(--font-size-caption); text-overflow: ellipsis; white-space: nowrap; }
.audience__group { min-width: 0; flex: 1; cursor: pointer; }
.audience__count { flex: 0 0 auto; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.audience__error { margin: 12px; color: var(--color-danger); font-size: var(--font-size-caption); }
.audience__empty { margin: 18px 0; color: var(--color-text-muted); font-size: var(--font-size-caption); text-align: center; }
.audience__chosen { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; }
.audience__chosen-head { color: var(--color-text-heading); font-size: var(--font-size-caption); }
.audience__chips { display: flex; flex-wrap: wrap; align-content: flex-start; gap: 6px; min-height: 60px; }
.audience__chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 6px 3px 10px; border-radius: var(--radius-tag); color: var(--color-primary); background: var(--color-primary-light); font-size: var(--font-size-badge); }
.audience__chip small { color: var(--color-text-muted); }
.audience__chip.is-person { color: var(--color-text-primary); background: var(--color-bg-subtle); }
.audience__chip.is-all { padding-right: 10px; }
.audience__chip button { padding: 0 2px; border: 0; color: inherit; background: transparent; cursor: pointer; opacity: 0.6; }
.audience__chip button:hover { opacity: 1; }
.audience__none { color: var(--color-text-muted); font-size: var(--font-size-caption); }
.audience__total { margin-top: auto; padding: 10px 12px; border-radius: var(--radius-button); font-size: var(--font-size-caption); }
.audience__total-number { font-size: var(--font-size-heading); font-weight: var(--font-weight-heading); }
.audience__total small { margin-left: 6px; }
.audience__total.is-ok { color: var(--color-success-strong); background: var(--color-success-light); }
.audience__total.is-warning { color: var(--color-warning-strong); background: var(--color-warning-light); }
@media (max-width: 860px) { .audience { grid-template-columns: 1fr; } }
</style>
