<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { StatusTag } from '@dsh-work/ui-core'
import { adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { AgentVersionHistoryItem } from '@/types/domain'
import { formatDateTime } from '@/utils/format'
import AgentVersionCompareDialog from './AgentVersionCompareDialog.vue'

/** 版本历史属于查看与运维：发布记录与回滚，不属于验证与发布流程。 */
const props = defineProps<{ agentId: string; canManage: boolean }>()

const contentStore = useContentStore()
const PAGE_SIZE = 20
const versions = ref<AgentVersionHistoryItem[]>([])
const nextCursor = ref<string | null>(null)
const error = ref('')
const loading = ref(false)
const loadingMore = ref(false)
const busy = ref('')
/** 正在查看（并与当前版本对比）的版本号。 */
const viewing = ref<string | null>(null)
/** 当前版本：列表里标记为当前的一项；不在已读取的分页里时取 Agent 定义上的指针。 */
const activeVersion = computed(() => versions.value.find(item => item.active)?.version
  ?? contentStore.agentDetails[props.agentId]?.activeVersion ?? null)

async function load() {
  const agentId = props.agentId
  loading.value = true
  try {
    const page = await adminApi.getAgentVersionHistory(agentId, { limit: PAGE_SIZE })
    if (props.agentId !== agentId) return
    versions.value = page.items
    nextCursor.value = page.nextCursor ?? null
    error.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取版本历史'
  } finally {
    loading.value = false
  }
}

/** 按版本号从高到低继续读取更早的版本。 */
async function loadMore() {
  const agentId = props.agentId
  if (!nextCursor.value) return
  loadingMore.value = true
  try {
    const page = await adminApi.getAgentVersionHistory(agentId, { limit: PAGE_SIZE, before: nextCursor.value })
    if (props.agentId !== agentId) return
    versions.value = [...versions.value, ...page.items]
    nextCursor.value = page.nextCursor ?? null
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '无法读取更早的版本')
  } finally {
    loadingMore.value = false
  }
}

/** 回滚只移动当前版本指针到曾发布的版本，不需要重新验证。 */
async function rollback(item: AgentVersionHistoryItem) {
  try {
    await ElMessageBox.confirm(
      `当前版本将切换为曾发布的 v${item.version}，只移动版本指针，不需要重新验证。启用/停用状态和进行中的草稿保持不变。`,
      `回滚到 v${item.version}？`,
      { confirmButtonText: '确认回滚', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  busy.value = item.id
  try {
    await contentStore.rollbackAgent(props.agentId, item.version, contentStore.agentDetails[props.agentId]?.revision)
    ElMessage.success(`已回滚到 v${item.version}，操作已写入审计`)
    await load()
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '回滚失败')
  } finally {
    busy.value = ''
  }
}


watch(() => props.agentId, load)
onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <section class="detail-section" aria-label="版本历史">
    <header class="detail-section__head">
      <div><h3>版本历史</h3></div>
    </header>
    <el-alert v-if="error" type="error" :closable="false" :title="error">
      <el-button link type="primary" @click="load">重新读取</el-button>
    </el-alert>
    <el-table v-else v-loading="loading" class="data-table" :data="versions" empty-text="暂无版本记录">
      <el-table-column label="版本" width="120"><template #default="scope"><span class="mono">v{{ scope.row.version }}</span><small v-if="scope.row.active" class="current-version">当前</small></template></el-table-column>
      <el-table-column label="变更说明" min-width="200"><template #default="scope"><div class="version-summary"><strong>{{ scope.row.summary }}</strong><small>{{ scope.row.createdBy }} · {{ formatDateTime(scope.row.createdAt) }}</small></div></template></el-table-column>
      <el-table-column label="状态" width="100"><template #default="scope"><StatusTag :status="scope.row.status" /></template></el-table-column>
      <el-table-column label="发布" min-width="170"><template #default="scope"><small v-if="scope.row.publishedAt" class="hint">{{ scope.row.publishedBy }} · {{ formatDateTime(scope.row.publishedAt) }}</small><span v-else class="hint">—</span></template></el-table-column>
      <el-table-column label="操作" width="160">
        <template #default="scope">
          <el-button link type="primary" data-action="view-agent-version" @click="viewing = scope.row.version">{{ scope.row.active || !activeVersion ? '查看' : '查看对比' }}</el-button>
          <el-button v-if="canManage && scope.row.publishedAt && !scope.row.active" link type="primary" :loading="busy === scope.row.id" :disabled="busy !== ''" data-action="rollback-agent" @click="rollback(scope.row)">回滚至此</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div v-if="!error && nextCursor" class="load-more">
      <el-button :loading="loadingMore" data-action="load-more-versions" @click="loadMore">加载更早的版本</el-button>
    </div>
    <AgentVersionCompareDialog :agent-id="agentId" :version="viewing" :active-version="activeVersion" @close="viewing = null" />
  </section>
</template>

<style scoped>
.mono { font-family: monospace; }
.load-more { display: flex; justify-content: center; margin-top: 12px; }
.hint { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.current-version { display: inline-flex; margin-left: 5px; padding: 2px 5px; border-radius: var(--radius-tag); color: var(--color-primary); background: var(--color-primary-light); font-size: var(--font-size-micro); }
.version-summary { display: flex; flex-direction: column; }
.version-summary strong { color: var(--color-text-primary); font-size: var(--font-size-caption); font-weight: var(--font-weight-badge); }
.version-summary small { margin-top: 4px; color: var(--color-text-muted); font-size: var(--font-size-badge); }
</style>
