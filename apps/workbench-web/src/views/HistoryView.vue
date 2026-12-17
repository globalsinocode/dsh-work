<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { workbenchApi } from '@/api/client'
import PageHeader from '@/components/PageHeader.vue'
import { useAuthStore } from '@/stores/auth'
import { useTaskStore } from '@/stores/tasks'
import { usePagedQuery } from '@/composables/usePagedQuery'
import type { UserSessionSummary } from '@/types/domain'
import { conversationRemovalNotice } from '@/utils/content-lifecycle'
import { notifyActionFailure } from '@/utils/feedback'
import { formatActivityTime } from '@/utils/activity-time'
import CollabAvatar from '@/components/collab/CollabAvatar.vue'
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const tasks = useTaskStore()
const query = computed(() => typeof route.query.q === 'string' ? route.query.q : '')
const scope = computed(() => route.query.scope === 'personal' || route.query.scope === 'team' ? route.query.scope : 'all')
const keyword = ref(query.value)
const { items, nextCursor, loading, error, reload, loadMore } = usePagedQuery(
  () => [query.value, scope.value, auth.user.id],
  cursor => workbenchApi.listSessions({ query: query.value, scope: scope.value, cursor, limit: 20 }),
)
watch(query, value => { keyword.value = value })
function search() { void router.replace({ query: { ...route.query, q: keyword.value || undefined } }) }
function changeScope(event: Event) { void router.replace({ query: { ...route.query, scope: (event.target as HTMLSelectElement).value } }) }
/** 单聊进入那位 AI 同事、群组进入那个群组，并定位到这段对话；缺少 AI 同事时交给对话页按对话定位。 */
function open(item: UserSessionSummary) {
  const query = { session: item.sessionId }
  if (item.workspaceType === 'team') return router.push({ name: 'collab-group-chat', params: { id: item.workspaceId }, query })
  if (item.agent) return router.push({ name: 'collab-agent-chat', params: { agentId: item.agent.id }, query })
  return router.push({ name: 'collab-chats', query: { conversation: item.sessionId } })
}
function owner(item: UserSessionSummary) {
  if (item.workspaceType === 'team') return `${item.workspaceName}${item.workspaceStatus === 'archived' ? '（已归档）' : ''}`
  return item.agent?.name ?? ''
}
async function remove(item: UserSessionSummary) {
  try { await ElMessageBox.confirm(conversationRemovalNotice, '移除对话？', { confirmButtonText: '移除对话', cancelButtonText: '取消' }) }
  catch { return }
  try { await tasks.deleteConversation(item.sessionId); await reload() }
  catch(cause) { notifyActionFailure('移除对话', item.title, cause) }
}
</script>
<template>
  <PageHeader title="历史对话" />
  <section class="history-page page-container">
    <form class="history-filters" @submit.prevent="search">
      <input v-model="keyword" type="search" maxlength="200" aria-label="搜索对话标题" placeholder="搜索对话标题" />
      <select :value="scope" aria-label="对话范围" @change="changeScope"><option value="all">全部对话</option><option value="personal">单聊</option><option value="team">群组</option></select>
      <el-button native-type="submit">搜索</el-button>
    </form>
    <p v-if="error" role="alert">{{ error }} <el-button @click="reload">重试</el-button></p>
    <el-skeleton v-if="loading && !items.length" :rows="5" animated />
    <el-empty v-else-if="!items.length && !error" :description="query || scope !== 'all' ? '没有匹配的对话' : '暂无历史对话'" />
    <ul aria-label="历史对话列表">
      <li v-for="item in items" :key="item.sessionId">
        <button class="history-open" type="button" @click="open(item)">
          <CollabAvatar class="history-open__avatar" :kind="item.workspaceType === 'team' ? 'group' : 'agent'" :names="[item.workspaceName]" :size="36" />
          <span class="history-open__copy"><strong>{{ item.title }}</strong><small><b v-if="owner(item)">{{ owner(item) }} · </b>{{ formatActivityTime(item.lastActiveAt) }} · {{ item.runCount }} 轮</small></span>
        </button>
        <el-button v-if="item.canRemove" :aria-label="`移除对话：${item.title}`" @click="remove(item)">移除</el-button>
      </li>
    </ul>
    <el-button v-if="nextCursor" :loading="loading" @click="loadMore">加载更多</el-button>
  </section>
</template>
<style scoped>
.history-page { min-width: 0; }
.history-filters, li { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
small { color: var(--dsh-color-muted); }
.history-filters { justify-content: flex-start; flex-wrap: wrap; margin: 0 0 20px; }
.history-filters input { width: 240px; }
input, select { box-sizing: border-box; height: 32px; max-width: 100%; padding: 0 8px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-panel); color: inherit; }
ul { padding: 0; list-style: none; }
li { padding: 16px 0; border-bottom: 1px solid var(--dsh-color-border); }
.history-open { padding: 0; text-align: left; display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; background: none; border: 0; cursor: pointer; color: inherit; }
.history-open__copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.history-open:hover strong { color: var(--dsh-color-brand); }
small b { color: var(--dsh-color-text); font-weight: 600; }
strong { overflow-wrap: anywhere; }
@media(max-width: 700px) { .history-open__avatar { display: none; } .history-filters { gap: 12px; } .history-filters input { flex: 1 1 100%; width: auto; } }
</style>
