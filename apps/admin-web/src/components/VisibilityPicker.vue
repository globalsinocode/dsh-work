<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { adminApi } from '@/api/client'
import type { ResourceVisibility, VisibilityAudiencePreview, VisibilityInput, VisibilityOptions } from '@/types/domain'
import { departmentTree, isEmptyVisibility } from '@/utils/visibility'

/**
 * 可见范围选择器（RO5，验收 VIS-P0-01）：全体员工，或指定部门（默认含下级）和人员。
 * Agent、Skill、Skill 审核与企业知识库共用。知识库的部门授权另有入口，传 departments=false 只选人员。
 */
const props = withDefaults(defineProps<{
  modelValue: VisibilityInput
  /** 已保存的可见范围：提供已删除部门、已停用人员的名称。 */
  saved?: ResourceVisibility | null
  disabled?: boolean
  departments?: boolean
  label?: string
  /** 在下方实时显示覆盖的在职员工人数与“是否包含你”（Agent 可见范围用，避免管理员自己看不到）。 */
  audience?: boolean
}>(), { saved: null, disabled: false, departments: true, label: '可见范围', audience: false })
const emit = defineEmits<{ 'update:modelValue': [value: VisibilityInput] }>()

let shared: Promise<VisibilityOptions> | undefined
const options = ref<VisibilityOptions>({ departments: [], employees: [] })
const loadError = ref('')
onMounted(async () => {
  try {
    shared ??= adminApi.getVisibilityOptions()
    options.value = await shared
  } catch (cause) {
    shared = undefined
    loadError.value = cause instanceof Error ? cause.message : '无法读取部门与人员'
  }
})

const scope = computed({
  get: () => (props.modelValue.all ? 'all' : 'some'),
  set: (value: 'all' | 'some') => emit('update:modelValue', { ...props.modelValue, all: value === 'all' }),
})
const tree = computed(() => departmentTree(options.value.departments))
const departmentName = (id: string) => options.value.departments.find(item => item.id === id)?.name
  ?? props.saved?.departments.find(item => item.id === id)?.name ?? id
const userName = (id: string) => options.value.employees.find(item => item.id === id)?.name
  ?? props.saved?.users.find(item => item.id === id)?.name ?? id
const people = computed(() => options.value.employees.filter(item => !props.modelValue.userIds.includes(item.id)))

const pendingDepartment = ref<string>()
const pendingUser = ref<string>()

function update(next: Partial<VisibilityInput>) {
  emit('update:modelValue', { ...props.modelValue, ...next })
}
// 选中即加入下方清单，选择框随后清空，便于继续添加。
function addDepartment(id: string | undefined) {
  void nextTick(() => { pendingDepartment.value = undefined })
  if (!id || props.modelValue.departments.some(item => item.id === id)) return
  update({ departments: [...props.modelValue.departments, { id, includeDescendants: true }] })
}
function addUser(id: string | undefined) {
  void nextTick(() => { pendingUser.value = undefined })
  if (!id || props.modelValue.userIds.includes(id)) return
  update({ userIds: [...props.modelValue.userIds, id] })
}
function setDescendants(id: string, includeDescendants: boolean) {
  update({ departments: props.modelValue.departments.map(item => (item.id === id ? { ...item, includeDescendants } : item)) })
}
function removeDepartment(id: string) {
  update({ departments: props.modelValue.departments.filter(item => item.id !== id) })
}
function removeUser(id: string) {
  update({ userIds: props.modelValue.userIds.filter(item => item !== id) })
}

const preview = ref<VisibilityAudiencePreview>()
let previewTimer: ReturnType<typeof setTimeout> | undefined
let previewRequest = 0
watch(() => (props.audience ? JSON.stringify(props.modelValue) : ''), () => {
  clearTimeout(previewTimer)
  preview.value = undefined
  if (!props.audience || isEmptyVisibility(props.modelValue)) return
  const value = props.modelValue
  const current = ++previewRequest
  previewTimer = setTimeout(async () => {
    try {
      const result = await adminApi.previewVisibilityAudience(value)
      if (current === previewRequest) preview.value = result
    } catch {
      // 预览只是提示：读取失败时不显示人数，不影响选择与保存。
    }
  }, 250)
}, { immediate: true })
onBeforeUnmount(() => clearTimeout(previewTimer))

const audienceSummary = computed(() => {
  if (!props.audience) return undefined
  if (isEmptyVisibility(props.modelValue)) return { tone: 'warning', text: '还没有选择，任何员工都看不到它' }
  if (!preview.value) return undefined
  return preview.value.includesActor
    ? { tone: 'success', text: `${preview.value.userCount} 人可以使用，包含你` }
    : { tone: 'warning', text: `${preview.value.userCount} 人可以使用，不包含你：发布后你在员工端看不到它` }
})
</script>

<template>
  <div class="visibility-picker" data-testid="visibility-picker">
    <el-radio-group v-model="scope" :disabled="disabled" :aria-label="label">
      <el-radio value="all" data-testid="visibility-all">全体员工</el-radio>
      <el-radio value="some" data-testid="visibility-some">{{ departments ? '指定部门和人员' : '指定人员' }}</el-radio>
    </el-radio-group>

    <template v-if="scope === 'some'">
      <div class="visibility-picker__adders">
        <el-tree-select
          v-if="departments" v-model="pendingDepartment" :data="tree" check-strictly default-expand-all filterable
          :render-after-expand="false" placeholder="添加部门" aria-label="添加部门" :disabled="disabled"
          data-testid="visibility-add-department" @change="addDepartment"
        />
        <el-select
          v-model="pendingUser" filterable placeholder="按姓名添加人员" aria-label="添加人员" :disabled="disabled"
          data-testid="visibility-add-user" @change="addUser"
        >
          <el-option v-for="person in people" :key="person.id" :label="person.name" :value="person.id">
            <span class="visibility-picker__person">
              <span>{{ person.name }}</span>
              <span v-if="person.departmentName" class="visibility-picker__muted">{{ person.departmentName }}</span>
            </span>
          </el-option>
        </el-select>
      </div>
      <p v-if="loadError" class="visibility-picker__error">{{ loadError }}</p>

      <ul v-if="modelValue.departments.length || modelValue.userIds.length" class="visibility-picker__chosen" aria-label="已选">
        <li v-for="item in modelValue.departments" :key="`d:${item.id}`" data-testid="visibility-chosen-department">
          <span class="visibility-picker__name">{{ departmentName(item.id) }}</span>
          <el-checkbox
            :model-value="item.includeDescendants" :disabled="disabled" size="small"
            @update:model-value="(value: unknown) => setDescendants(item.id, Boolean(value))"
          >含下级</el-checkbox>
          <el-button v-if="!disabled" link size="small" :aria-label="`移除${departmentName(item.id)}`" @click="removeDepartment(item.id)">移除</el-button>
        </li>
        <li v-for="id in modelValue.userIds" :key="`u:${id}`" data-testid="visibility-chosen-user">
          <span class="visibility-picker__name">{{ userName(id) }}</span>
          <el-button v-if="!disabled" link size="small" :aria-label="`移除${userName(id)}`" @click="removeUser(id)">移除</el-button>
        </li>
      </ul>
    </template>
    <p v-if="audienceSummary" class="visibility-picker__audience" :class="`is-${audienceSummary.tone}`" role="status" aria-live="polite" data-testid="visibility-audience">{{ audienceSummary.text }}</p>
  </div>
</template>

<style scoped>
.visibility-picker { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.visibility-picker__adders { display: flex; flex-wrap: wrap; gap: 8px; }
.visibility-picker__adders > * { flex: 1 1 200px; min-width: 0; }
.visibility-picker__chosen { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.visibility-picker__chosen li { display: flex; align-items: center; gap: 12px; padding: 4px 10px; border: 1px solid var(--color-border); border-radius: var(--radius-button); }
.visibility-picker__name { flex: 1; min-width: 0; color: var(--color-text-primary); font-size: var(--font-size-caption); }
.visibility-picker__person { display: inline-flex; gap: 8px; }
.visibility-picker__muted { color: var(--color-text-muted); }
.visibility-picker__audience { margin: 0; padding: 6px 10px; border-radius: var(--radius-button); font-size: var(--font-size-caption); line-height: 1.6; }
.visibility-picker__audience.is-success { color: var(--color-success-strong); background: var(--color-success-light); }
.visibility-picker__audience.is-warning { color: var(--color-warning-strong); background: var(--color-warning-light); }
.visibility-picker__error { margin: 0; color: var(--color-danger); font-size: var(--font-size-badge); }
</style>
