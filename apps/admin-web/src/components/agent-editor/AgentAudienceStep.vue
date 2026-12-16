<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { adminApi } from '@/api/client'
import AgentWorkspaceGovernance from '@/components/agent-detail/AgentWorkspaceGovernance.vue'
import { useAgentDraftEditor } from '@/composables/use-agent-draft'
import { useAuthStore } from '@/stores/auth'
import type { AgentAccess, AgentDefinition, VisibilityInput } from '@/types/domain'
import { emptyVisibilityInput, isEmptyVisibility, sameVisibility, toVisibilityInput, visibilityNarrowed } from '@/utils/visibility'
import AudienceTree from './AudienceTree.vue'

/**
 * 谁能用（RO-S2）：属于 Agent 而非版本，保存后立即生效，不需要重新验证。
 * 从未发布时是创建流程的一步，离开这一步时由页面调用 save 保存；已发布时用底部的保存条。
 * 项目空间与紧急停用不常用，收在折叠区。
 */
const props = defineProps<{
  agent: AgentDefinition
  canManage: boolean
  /** 从未发布：可见范围必填，离开这一步时保存，不再确认。 */
  embedded: boolean
}>()
const emit = defineEmits<{ updated: [access: AgentAccess] }>()

const authStore = useAuthStore()
const access = ref<AgentAccess>()
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const attempted = ref(false)
const form = reactive({ visibility: emptyVisibilityInput() as VisibilityInput })
const moreOpen = ref(false)

const dirty = computed(() => Boolean(access.value && !sameVisibility(form.visibility, toVisibilityInput(access.value.visibility))))
const missing = computed(() => isEmptyVisibility(form.visibility))
const onlyMe = computed(() => !form.visibility.all && !form.visibility.departments.length
  && form.visibility.userIds.length === 1 && form.visibility.userIds[0] === authStore.user.id)

function useOnlyMe() {
  form.visibility = { all: false, departments: [], userIds: [authStore.user.id] }
}

async function load() {
  const agentId = props.agent.id
  loading.value = true
  loadError.value = ''
  try {
    const value = await adminApi.getAgentAccess(agentId)
    if (props.agent.id !== agentId) return
    access.value = value
    form.visibility = toVisibilityInput(value.visibility)
  } catch (cause) {
    if (props.agent.id !== agentId) return
    access.value = undefined
    loadError.value = cause instanceof Error ? cause.message : '无法读取谁能用它'
  } finally {
    if (props.agent.id === agentId) loading.value = false
  }
}

/** 前进到下一步前调用：没有选择时显示错误并返回 false。 */
function validateRequired() {
  attempted.value = true
  return !missing.value
}

async function write(change: { visibility?: VisibilityInput; principalStatus?: 'active' | 'disabled' }) {
  const current = access.value!
  const updated = await adminApi.updateAgentAccess(current.agentId, {
    expectedRevision: current.revision,
    visibility: change.visibility ?? toVisibilityInput(current.visibility),
    principalStatus: change.principalStatus ?? current.principalStatus,
  })
  access.value = updated
  form.visibility = change.visibility ? toVisibilityInput(updated.visibility) : form.visibility
  emit('updated', updated)
  return updated
}

/**
 * 保存可见范围，返回是否已与服务端一致（没有修改也算成功）。
 * discardIfEmpty：后退或离开页面时，清空了的选择不保存、直接恢复原值，不挡住离开（前进由 validateRequired 拦）。
 */
async function save({ confirm = true, discardIfEmpty = false }: { confirm?: boolean; discardIfEmpty?: boolean } = {}): Promise<boolean> {
  if (!access.value) return !loadError.value
  if (!dirty.value) return true
  if (missing.value && discardIfEmpty) {
    discard()
    return true
  }
  if (saving.value || missing.value) return false
  if (confirm) {
    const narrowing = visibilityNarrowed(toVisibilityInput(access.value.visibility), form.visibility)
    try {
      await ElMessageBox.confirm(
        narrowing ? '保存后立即生效，移出范围的员工排队中和之后的请求会被拒绝。' : '保存后立即生效，不需要重新验证。',
        '保存谁能用它？',
        { confirmButtonText: '保存', cancelButtonText: '取消', type: narrowing ? 'warning' : 'info' },
      )
    } catch {
      return false
    }
  }
  saving.value = true
  try {
    await write({ visibility: form.visibility })
    ElMessage.success('已保存，立即生效')
    return true
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '保存失败')
    await load()
    return false
  } finally {
    saving.value = false
  }
}

function discard() {
  if (access.value) form.visibility = toVisibilityInput(access.value.visibility)
}

/** 紧急停用执行身份：立即拒绝它的一切执行（含排队中的）；日常下线用页头的“停用”。 */
async function setPrincipal(status: 'active' | 'disabled') {
  if (!access.value) return
  const stopping = status === 'disabled'
  try {
    await ElMessageBox.confirm(
      stopping ? '它将立即不能执行任何任务，排队中的执行也会被拒绝。' : '恢复后它可以重新执行任务。',
      stopping ? `紧急停用“${props.agent.name}”？` : `恢复“${props.agent.name}”的执行？`,
      { confirmButtonText: stopping ? '紧急停用' : '恢复', cancelButtonText: '取消', type: stopping ? 'error' : 'warning' },
    )
  } catch {
    return
  }
  saving.value = true
  try {
    await write({ principalStatus: status })
    ElMessage.success(stopping ? '已紧急停用' : '已恢复')
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '操作失败')
    await load()
  } finally {
    saving.value = false
  }
}

watch(() => props.agent.id, () => { void load() }, { immediate: true })
// 保存草稿时服务端可能自动批准新开启的能力并推进权限修订：重新读取修订，保留未保存的选择。
const editor = useAgentDraftEditor()
watch(() => editor.savedAt.value, async () => {
  if (!access.value || saving.value) return
  const agentId = props.agent.id
  try {
    const value = await adminApi.getAgentAccess(agentId)
    if (props.agent.id !== agentId) return
    const keep = dirty.value ? form.visibility : undefined
    access.value = value
    form.visibility = keep ?? toVisibilityInput(value.visibility)
  } catch {
    // 读取失败时保留原数据；保存时若修订已过期，服务端返回冲突并重新读取。
  }
})
defineExpose({ reload: load, dirty, save, validateRequired })
</script>

<template>
  <div class="audience-step" v-loading="loading">
    <section class="content-panel audience-step__main" aria-label="谁能用">
      <el-alert v-if="loadError" type="error" :closable="false" :title="loadError">
        <el-button link type="primary" @click="load">重新读取</el-button>
      </el-alert>
      <template v-else-if="access">
        <div v-if="embedded && canManage" class="audience-step__tools">
          <el-button link type="primary" :disabled="onlyMe || !authStore.initialized" data-action="visibility-only-me" @click="useOnlyMe">只给我试用</el-button>
        </div>
        <AudienceTree v-model="form.visibility" :saved="access.visibility" :disabled="!canManage || saving" />
        <p v-if="(embedded ? attempted : dirty) && missing" class="audience-step__error" role="alert">请选择谁能用它</p>
      </template>
    </section>

    <section v-if="access && !embedded" class="content-panel audience-step__more">
      <button type="button" class="audience-step__more-toggle" :aria-expanded="moreOpen" data-action="toggle-access-more" @click="moreOpen = !moreOpen">
        <span class="audience-step__caret" :class="{ 'is-open': moreOpen }">›</span>
        项目空间与紧急停用
        <span v-if="!agent.allowWorkspaceJoin" class="audience-step__flag">禁止加入项目空间</span>
        <span v-if="access.principalStatus === 'disabled'" class="audience-step__flag is-danger">已紧急停用</span>
      </button>
      <div v-if="moreOpen" class="audience-step__more-body">
        <AgentWorkspaceGovernance :agent="agent" :can-manage="canManage" />
        <div class="audience-step__stop">
          <strong>执行身份</strong>
          <span v-if="access.principalStatus === 'disabled'" class="audience-step__flag is-danger">已紧急停用</span>
          <el-button
            v-if="canManage" :type="access.principalStatus === 'disabled' ? 'primary' : 'danger'" plain size="small" :loading="saving"
            :data-action="access.principalStatus === 'disabled' ? 'restore-principal' : 'emergency-stop'"
            @click="setPrincipal(access.principalStatus === 'disabled' ? 'active' : 'disabled')"
          >{{ access.principalStatus === 'disabled' ? '恢复执行' : '紧急停用' }}</el-button>
        </div>
      </div>
    </section>

    <footer v-if="canManage && !embedded && dirty" class="audience-step__bar" data-testid="access-save-bar">
      <span>谁能用它有未保存的修改</span>
      <el-button :disabled="saving" @click="discard">放弃修改</el-button>
      <el-button type="primary" :loading="saving" :disabled="missing" data-action="save-agent-access" @click="save()">保存</el-button>
    </footer>
  </div>
</template>

<style scoped>
.audience-step { display: flex; flex-direction: column; gap: 12px; }
.audience-step__main { padding: 16px 18px 18px; }
.audience-step__tools { display: flex; justify-content: flex-end; margin: -4px 0 8px; }
.audience-step__error { margin: 10px 0 0; color: var(--color-danger); font-size: var(--font-size-caption); }
.audience-step__more { padding: 0; }
.audience-step__more-toggle { display: flex; width: 100%; align-items: center; gap: 8px; padding: 12px 18px; border: 0; color: var(--color-text-secondary); background: transparent; cursor: pointer; font-size: var(--font-size-caption); text-align: left; }
.audience-step__more-toggle:hover { color: var(--color-text-heading); }
.audience-step__more-toggle:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.audience-step__caret { display: inline-block; font-size: 16px; line-height: 1; transition: transform 120ms ease; }
.audience-step__caret.is-open { transform: rotate(90deg); }
.audience-step__flag { padding: 0 8px; border-radius: var(--radius-tag); color: var(--color-warning-strong); background: var(--color-warning-light); font-size: var(--font-size-badge); line-height: 20px; }
.audience-step__flag.is-danger { color: var(--color-danger-strong); background: var(--color-danger-light); }
.audience-step__more-body { display: flex; flex-direction: column; gap: 16px; padding: 4px 18px 18px; border-top: 1px solid var(--color-border); padding-top: 16px; }
.audience-step__stop { display: flex; align-items: center; gap: 10px; padding-top: 14px; border-top: 1px dashed var(--color-border); }
.audience-step__stop strong { flex: 1; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.audience-step__bar { position: sticky; bottom: 0; z-index: 3; display: flex; align-items: center; gap: 10px; padding: 10px 18px; border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-bg-base); box-shadow: 0 -4px 12px rgb(0 0 0 / 6%); }
.audience-step__bar span { flex: 1; color: var(--color-text-secondary); font-size: var(--font-size-caption); }
</style>
