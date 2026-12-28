<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Close } from '@element-plus/icons-vue'

import { workbenchApi } from '@/api/client'
import { useKnowledgeStore } from '@/stores/knowledge'
import type { WorkspaceKnowledgeBases, WorkspaceKnowledgeCandidate } from '@/types/knowledge'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 群信息的“知识库”（GC-S4，群聊协作方案 8.7）：任一成员可添加全体成员都能看的知识库，能看到它的成员可以移除。
 * 有成员看不到时暂停检索；自己看不到的只有数量，没有名称。
 */
const props = defineProps<{
  workspaceId: string
  /** 空间成员且未归档。 */
  canManage: boolean
  /** 成员名单的标识：变化后重取，暂停状态随成员变化。 */
  memberKey: string
}>()

const knowledge = useKnowledgeStore()
void knowledge.ensureLoaded()
const canAdd = computed(() => props.canManage && knowledge.enabled)

const bases = ref<WorkspaceKnowledgeBases>({ items: [], hiddenCount: 0 })
const failed = ref(false)
let request = 0

async function load() {
  const current = ++request
  try {
    const loaded = await workbenchApi.getWorkspaceKnowledgeBases(props.workspaceId)
    if (current !== request) return
    bases.value = loaded
    failed.value = false
  } catch {
    if (current === request) failed.value = true
  }
}
watch(() => props.workspaceId, () => { bases.value = { items: [], hiddenCount: 0 } })
watch(() => [props.workspaceId, props.memberKey], () => void load(), { immediate: true })

/** 写入接口返回最新列表：直接采用，作废在途的读取。 */
async function apply(workspaceId: string, write: Promise<WorkspaceKnowledgeBases>) {
  const next = await write
  if (workspaceId !== props.workspaceId) return
  request += 1
  bases.value = next
}

const open = ref(false)
const loading = ref(false)
const error = ref('')
const candidates = ref<WorkspaceKnowledgeCandidate[]>([])
const checked = ref<string[]>([])
const adding = ref(false)

async function show() {
  const workspaceId = props.workspaceId
  open.value = true
  loading.value = true
  error.value = ''
  checked.value = []
  candidates.value = []
  try {
    const loaded = await workbenchApi.listWorkspaceKnowledgeCandidates(workspaceId)
    if (workspaceId === props.workspaceId) candidates.value = loaded
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '知识库服务暂不可用，请稍后重试'
  } finally {
    loading.value = false
  }
}

async function add() {
  if (adding.value || !checked.value.length) return
  const workspaceId = props.workspaceId
  adding.value = true
  try {
    for (const id of [...checked.value]) {
      await apply(workspaceId, workbenchApi.addWorkspaceKnowledgeBase(workspaceId, id))
      checked.value = checked.value.filter(item => item !== id)
      candidates.value = candidates.value.filter(item => item.id !== id)
    }
    open.value = false
  } catch (cause) {
    const name = candidates.value.find(item => item.id === checked.value[0])?.name ?? ''
    notifyActionFailure('添加知识库', `“${name}”`, cause, '稍后重试。')
  } finally {
    adding.value = false
  }
}

const removingId = ref('')
async function remove(base: { id: string; name: string }) {
  if (removingId.value) return
  const workspaceId = props.workspaceId
  try {
    await ElMessageBox.confirm('移除后，群里的 AI 同事不再检索它。', `移除“${base.name}”？`, {
      confirmButtonText: '移除', cancelButtonText: '取消', type: 'warning',
    })
  } catch {
    return
  }
  if (workspaceId !== props.workspaceId) return
  removingId.value = base.id
  try {
    await apply(workspaceId, workbenchApi.removeWorkspaceKnowledgeBase(workspaceId, base.id))
  } catch (cause) {
    notifyActionFailure('移除知识库', `“${base.name}”`, cause, '稍后重试。')
    void load()
  } finally {
    removingId.value = ''
  }
}
</script>

<template>
  <section v-if="canAdd || failed || bases.items.length || bases.hiddenCount" class="group-knowledge" aria-labelledby="collab-group-info-knowledge" data-testid="group-knowledge">
    <div class="group-knowledge__head">
      <h3 id="collab-group-info-knowledge">知识库</h3>
      <button v-if="canAdd" type="button" class="group-knowledge__link" aria-label="添加知识库" @click="show">添加</button>
    </div>
    <p v-if="failed" class="group-knowledge__failed">知识库加载失败 <button type="button" class="group-knowledge__link" @click="load">重试</button></p>
    <ul v-else-if="bases.items.length || bases.hiddenCount" class="group-knowledge__list">
      <li v-for="base in bases.items" :key="base.id">
        <span class="group-knowledge__name">{{ base.name }}<small v-if="base.paused">因部分成员无权访问，已暂停检索</small></span>
        <button v-if="canManage" type="button" class="group-knowledge__remove" :aria-label="`移除 ${base.name}`" title="移除" :disabled="removingId === base.id" @click="remove(base)">
          <el-icon><Close /></el-icon>
        </button>
      </li>
      <li v-if="bases.hiddenCount" class="group-knowledge__hidden">{{ bases.hiddenCount }} 个知识库已暂停检索</li>
    </ul>

    <el-dialog v-model="open" title="添加知识库" width="min(480px, calc(100vw - 32px))" append-to-body>
      <el-skeleton v-if="loading" :rows="3" animated />
      <el-empty v-else-if="error" :description="error" :image-size="64" />
      <el-empty v-else-if="!candidates.length" description="没有可以添加的知识库" :image-size="64" />
      <el-checkbox-group v-else v-model="checked" class="group-knowledge__candidates">
        <el-checkbox v-for="base in candidates" :key="base.id" :value="base.id" :aria-label="base.name" :disabled="!base.available" border>
          {{ base.name }}<small v-if="!base.available">部分成员无权访问</small>
        </el-checkbox>
      </el-checkbox-group>
      <template #footer>
        <el-button @click="open = false">取消</el-button>
        <el-button type="primary" :disabled="!checked.length" :loading="adding" @click="add">添加</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.group-knowledge__head { display: flex; align-items: center; justify-content: space-between; }
.group-knowledge__head h3 { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); font-weight: 600; }

.group-knowledge__link {
  padding: 0; border: 0; color: var(--el-color-primary); background: transparent;
  cursor: pointer; font: inherit; font-size: var(--dsh-font-size-caption);
}

.group-knowledge__failed { margin: 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }

.group-knowledge__list {
  display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0;
  color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); line-height: 1.5; list-style: none;
}
.group-knowledge__list li { display: flex; align-items: flex-start; gap: 8px; }
.group-knowledge__name { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.group-knowledge__name small { display: block; color: var(--dsh-color-warning); font-size: var(--dsh-font-size-badge); }
.group-knowledge__hidden { color: var(--dsh-color-muted); }

.group-knowledge__remove {
  display: grid; width: 24px; height: 24px; flex: 0 0 auto; margin: -3px -4px 0 0; place-items: center; padding: 0;
  border: 0; border-radius: var(--dsh-radius-sm); color: var(--dsh-color-muted); background: transparent; cursor: pointer;
}
.group-knowledge__remove:hover { color: var(--dsh-color-ink); background: var(--dsh-color-canvas); }
.group-knowledge__remove:disabled { cursor: default; opacity: 0.5; }
@media (hover: hover) {
  .group-knowledge__remove { opacity: 0; }
  li:hover > .group-knowledge__remove, .group-knowledge__remove:focus-visible { opacity: 1; }
}

.group-knowledge__candidates { display: flex; flex-direction: column; gap: 8px; }
.group-knowledge__candidates .el-checkbox { width: 100%; height: auto; min-height: 40px; margin-right: 0; padding: 8px 12px; white-space: normal; }
.group-knowledge__candidates small { display: block; margin-top: 2px; line-height: 1.5; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); }
</style>
