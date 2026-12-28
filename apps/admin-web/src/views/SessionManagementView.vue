<script setup lang="ts">
import EgressConnectionsPanel from '@/components/EgressConnectionsPanel.vue'
import { computed, onMounted, ref, watch } from 'vue'
import { Search, View } from '@element-plus/icons-vue'
import { useRoute, useRouter } from 'vue-router'

import { StatusTag } from '@dsh-work/ui-core'
import { adminApi } from '@/api/client'
import { usePagedList } from '@/composables/use-paged-list'
import type { SessionDefinition, SessionListPage } from '@/types/domain'

const router = useRouter()
const route = useRoute()
const query = ref('')
/** 按员工筛选（从“员工使用”详情跳转，`?user=<员工 ID>`，运营概览改版方案 6.5）。 */
const userFilter = ref(typeof route.query.user === 'string' ? route.query.user : '')
/** 按运行编号或会话编号定位（从错误记录跳转，`?runId=` / `?sessionId=`，错误记录定位优化 EL3）。 */
const queryText = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const runTarget = ref(queryText(route.query.runId))
const sessionTarget = ref(runTarget.value ? '' : queryText(route.query.sessionId))
const fromErrorRecords = computed(() => route.query.from === 'error-records')
/** 定位到的运行有错误记录时，详情中链接回错误记录。 */
const runErrorCount = ref(0)
/** 一页最多 50 条，还有下一页时按钮显示“50+ 条”。 */
const runErrorMore = ref(false)
const statusFilter = ref('all')
const workspaceFilter = ref('all')
const selectedSession = ref<SessionDefinition>()
const drawerOpen = ref(false)

const {
  items: sessions,
  total: sessionTotal,
  currentPage: sessionPage,
  pageSize: sessionPageSize,
  loading: sessionsLoading,
  error: sessionsError,
  result: sessionResult,
  reload: reloadSessions,
  changePage: changeSessionPage,
} = usePagedList<SessionDefinition, SessionListPage>({
  fetch: (page, pageSize) => adminApi.getSessions({
    query: query.value,
    status: statusFilter.value,
    workspace: workspaceFilter.value,
    user: userFilter.value || undefined,
    runId: runTarget.value || undefined,
    sessionId: sessionTarget.value || undefined,
    page,
    pageSize,
  }),
})
const filterUserName = computed(() => sessionResult.value?.filterUser?.name ?? userFilter.value)

function clearUserFilter() {
  userFilter.value = ''
  void router.replace({ query: { ...route.query, user: undefined } })
  void reloadSessions(true)
}
const locating = computed(() => Boolean(runTarget.value || sessionTarget.value))
const located = computed(() => sessionResult.value?.located)
const locatedRunId = computed(() => located.value?.runId ?? null)

function clearLocate() {
  runTarget.value = ''
  sessionTarget.value = ''
  runErrorCount.value = 0
  void router.replace({ query: { ...route.query, runId: undefined, sessionId: undefined, from: undefined } })
  void reloadSessions(true)
}

function backToErrorRecords() {
  if (fromErrorRecords.value && window.history.length > 1) router.back()
  else void router.push('/error-records')
}

/** 定位后直接打开该会话详情。 */
async function openLocated() {
  const target = located.value
  if (!target) return
  const session = sessions.value.find(item => item.id === target.sessionId)
  if (session) inspect(session)
}

let runErrorsRequest = 0
async function loadRunErrors(runId: string | null) {
  const request = ++runErrorsRequest
  runErrorCount.value = 0
  runErrorMore.value = false
  if (!runId || runId === '—') return
  try {
    const page = await adminApi.getErrorOccurrences({ range: '90d', q: runId, includeOffline: true, includeNotice: true })
    // 快速连开两个 Session 时，只认最后一次的结果。
    if (request !== runErrorsRequest) return
    runErrorCount.value = page.items.length
    runErrorMore.value = Boolean(page.nextCursor)
  } catch {
    // 没有“运营”查看权限时不显示链接。
  }
}

const workspaces = computed(() => sessionResult.value?.facets.workspaces ?? [])
const summary = computed(() => sessionResult.value?.summary)

function inspect(session: SessionDefinition) {
  selectedSession.value = session
  drawerOpen.value = true
  void loadRunErrors(located.value?.sessionId === session.id && locatedRunId.value ? locatedRunId.value : session.runId)
}

/** 详情中展示的运行：定位到的运行，否则为最近一次运行。 */
const detailRunId = computed(() => {
  const session = selectedSession.value
  if (!session) return '—'
  return located.value?.sessionId === session.id && locatedRunId.value ? locatedRunId.value : session.runId
})

function openRunErrors() {
  drawerOpen.value = false
  // 与按钮条数同一口径：近 90 天，含设备离线与只有失败提示的记录。
  void router.push({ path: '/error-records', query: { q: detailRunId.value, range: '90d', offline: '1', notice: '1' } })
}

function openAudit(session: SessionDefinition) {
  drawerOpen.value = false
  void router.push({ path: '/audit', query: { trace: session.traceId } })
}

function formatTokens(value: number) {
  return value ? value.toLocaleString() : '—'
}

onMounted(async () => {
  await reloadSessions()
  if (locating.value) await openLocated()
})
// 同一页面内地址的员工参数变化（导航进入、浏览器后退）时跟着更新筛选。
watch(() => route.query.user, value => {
  const next = typeof value === 'string' ? value : ''
  if (next === userFilter.value) return
  userFilter.value = next
  void reloadSessions(true)
})
watch(() => [route.query.runId, route.query.sessionId], async ([runId, sessionId]) => {
  const nextRun = queryText(runId)
  const nextSession = nextRun ? '' : queryText(sessionId)
  if (nextRun === runTarget.value && nextSession === sessionTarget.value) return
  runTarget.value = nextRun
  sessionTarget.value = nextSession
  await reloadSessions(true)
  if (locating.value) await openLocated()
})
</script>

<template>
  <div class="ops-page session-page">
    <el-alert v-if="sessionsError" :title="sessionsError" type="error" show-icon @close="sessionsError = ''" />

    <section v-if="locating && !sessionsLoading && sessionResult" class="content-panel session-locate" role="status" aria-label="定位结果">
      <template v-if="located">
        <strong>{{ runTarget ? '已按运行编号定位' : '已按会话编号定位' }}</strong>
        <span class="mono">{{ runTarget || sessionTarget }}</span>
      </template>
      <strong v-else class="session-locate__missing">{{ runTarget ? '未找到该运行' : '未找到该会话' }}</strong>
      <span class="session-locate__actions">
        <el-button link type="primary" @click="backToErrorRecords">返回错误记录</el-button>
        <el-button link type="primary" @click="clearLocate">清除定位</el-button>
      </span>
    </section>

    <section class="content-panel filter-panel">
      <div class="filter-bar">
        <el-input v-model="query" :prefix-icon="Search" clearable placeholder="搜索 Session、用户、Agent、运行或链路编号" @keyup.enter="reloadSessions(true)" @clear="reloadSessions(true)" />
        <el-select v-model="workspaceFilter" aria-label="筛选工作空间" @change="reloadSessions(true)"><el-option label="全部工作空间" value="all" /><el-option v-for="workspace in workspaces" :key="workspace.id" :label="workspace.name" :value="workspace.id" /></el-select>
        <el-select v-model="statusFilter" aria-label="筛选 Session 状态" @change="reloadSessions(true)"><el-option label="全部状态" value="all" /><el-option label="未开始" value="not_started" /><el-option label="排队中" value="queued" /><el-option label="执行中" value="running" /><el-option label="等待确认" value="awaiting_approval" /><el-option label="已完成" value="succeeded" /><el-option label="失败" value="failed" /><el-option label="已停止" value="cancelled" /></el-select>
        <el-button :icon="Search" @click="reloadSessions(true)">查询</el-button>
        <span v-if="userFilter" class="session-user-filter">员工：{{ filterUserName }}<el-button link type="primary" :aria-label="`清除员工筛选：${filterUserName}`" @click="clearUserFilter">清除</el-button></span>
        <span class="filter-bar__meta">{{ sessionTotal }} 个 Session</span>
      </div>
    </section>

    <el-alert type="info" :closable="false" show-icon title="本页用于运行治理，只展示 Session、用户、工作空间、Agent、Token 和链路等元数据；消息正文需要专项审计授权。" />

    <section v-loading="sessionsLoading" class="content-panel overview-strip" aria-label="Session 概况">
      <dl class="overview-strip__stats">
        <div class="overview-stat"><dt>Session 总数</dt><dd><strong class="overview-stat__value">{{ summary?.total ?? 0 }}</strong><small>全部治理记录</small></dd></div>
        <div class="overview-stat"><dt>活动 Session</dt><dd><strong class="overview-stat__value">{{ summary?.active ?? 0 }}</strong><small>执行中或排队中</small></dd></div>
        <div class="overview-stat"><dt>等待确认</dt><dd><strong class="overview-stat__value">{{ summary?.awaitingApproval ?? 0 }}</strong><small>服务端自动确认处理中</small></dd></div>
        <div class="overview-stat"><dt>失败 Session</dt><dd><strong class="overview-stat__value">{{ summary?.failed ?? 0 }}</strong><small>需要检查运行或依赖</small></dd></div>
      </dl>
    </section>

    <section class="content-panel content-panel--flush session-table">
      <el-table class="data-table" v-loading="sessionsLoading" :data="sessions" empty-text="暂无匹配的 Session" @row-click="inspect">
        <el-table-column label="Session" min-width="235"><template #default="scope"><div class="session-cell"><strong>{{ scope.row.title }}</strong><small class="mono">{{ scope.row.id }}</small></div></template></el-table-column>
        <el-table-column label="用户与空间" min-width="180"><template #default="scope"><div class="stack-cell"><strong>{{ scope.row.user }}</strong><span>{{ scope.row.workspaceName }}</span></div></template></el-table-column>
        <el-table-column label="Agent" min-width="150"><template #default="scope"><div class="stack-cell"><strong>{{ scope.row.agentName }}</strong><span>v{{ scope.row.agentVersion }}</span></div></template></el-table-column>
        <el-table-column label="状态" width="100"><template #default="scope"><StatusTag :status="scope.row.status" dot /></template></el-table-column>
        <el-table-column label="用量" width="130"><template #default="scope"><div class="stack-cell"><strong>{{ scope.row.messageCount }} 条消息</strong><span>{{ formatTokens(scope.row.tokenUsage) }} Token</span></div></template></el-table-column>
        <el-table-column prop="updatedAt" label="最近活动" width="115" />
        <el-table-column label="操作" width="90" fixed="right"><template #default="scope"><el-button link type="primary" :icon="View" data-action="view-session" @click.stop="inspect(scope.row)">查看</el-button></template></el-table-column>
      </el-table>
      <div class="table-footer session-footer"><span>默认只读，不提供删除 Session 或修改运行结果</span><el-pagination v-model:current-page="sessionPage" background layout="prev, pager, next" :total="sessionTotal" :page-size="sessionPageSize" @current-change="changeSessionPage" /></div>
    </section>

    <el-drawer v-model="drawerOpen" size="min(620px, 100vw)" title="Session 治理详情">
      <template v-if="selectedSession">
        <div class="session-detail__hero"><div><small class="mono">{{ selectedSession.id }}</small><h2>{{ selectedSession.title }}</h2></div><StatusTag :status="selectedSession.status" /></div>
        <dl class="session-detail__rows">
          <div><dt>发起用户</dt><dd>{{ selectedSession.user }}</dd></div>
          <div><dt>工作空间</dt><dd>{{ selectedSession.workspaceName }}</dd></div>
          <div><dt>使用 Agent</dt><dd>{{ selectedSession.agentName }} · v{{ selectedSession.agentVersion }}</dd></div>
          <div><dt>{{ detailRunId === selectedSession.runId ? '运行编号' : '定位的运行' }}</dt><dd class="mono">{{ detailRunId }}</dd></div>
          <div><dt>链路编号</dt><dd class="mono">{{ selectedSession.traceId }}</dd></div>
          <div><dt>运行次数</dt><dd>{{ selectedSession.runCount }}</dd></div>
          <div><dt>消息数量</dt><dd>{{ selectedSession.messageCount }}</dd></div>
          <div><dt>Token</dt><dd>{{ formatTokens(selectedSession.tokenUsage) }}</dd></div>
          <div><dt>创建时间</dt><dd>{{ selectedSession.createdAt }}</dd></div>
          <div><dt>最近活动</dt><dd>{{ selectedSession.updatedAt }}</dd></div>
        </dl>
        <el-alert type="info" :closable="false" show-icon title="平台管理员默认不能查看消息正文；需要排障时应通过审计流程获取最小必要信息。" />
        <div class="session-detail__actions">
          <el-button type="primary" data-action="view-session-audit" @click="openAudit(selectedSession)">查看审计链路</el-button>
          <el-button v-if="runErrorCount" @click="openRunErrors">查看该运行的错误记录（{{ runErrorCount }}{{ runErrorMore ? '+' : '' }} 条）</el-button>
        </div>
        <EgressConnectionsPanel v-if="detailRunId && detailRunId !== '—'" class="session-egress" :run-id="detailRunId" />
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.filter-bar .el-input { width: 330px; }
.filter-bar .el-select { width: 155px; }
.session-locate { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 10px 16px; background: var(--color-primary-light); color: var(--color-primary); }
.session-locate__missing { color: var(--color-danger); }
.session-locate__actions { margin-left: auto; }
.session-user-filter { display: inline-flex; gap: 6px; align-items: center; padding: 4px 10px; border-radius: 6px; background: var(--color-primary-light); color: var(--color-primary); font-size: var(--font-size-caption); }
.session-cell { display: flex; min-width: 0; flex-direction: column; cursor: pointer; }
.session-table :deep(.el-table__header .cell) { white-space: nowrap; }
.session-cell strong,
.stack-cell strong { color: var(--color-text-heading); font-size: var(--font-size-caption); }
.session-cell small { margin-top: 4px; }
.stack-cell span { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.session-footer { margin: 0; padding: 14px 16px; }
.session-footer span { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.session-detail__hero { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: var(--spacing-card); border-radius: var(--radius-card); background: var(--color-bg-subtle); }
.session-detail__hero h2 { margin: 4px 0 0; color: var(--color-text-heading); font-size: var(--font-size-title); }
.session-detail__hero small { color: var(--color-text-muted); }
.session-detail__rows { display: grid; grid-template-columns: repeat(2, 1fr); gap: 0 22px; margin: 18px 0; }
.session-detail__rows div { padding: 11px 0; border-bottom: 1px solid var(--color-border); }
.session-detail__rows dt { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.session-detail__rows dd { margin: 5px 0 0; color: var(--color-text-primary); font-size: var(--font-size-caption); line-height: 1.55; overflow-wrap: anywhere; }
.session-detail__actions { display: flex; justify-content: flex-end; margin-top: 22px; }
.session-egress { margin-top: 16px; }
@media (max-width: 760px) { .filter-bar, .filter-bar .el-input, .filter-bar .el-select { width: 100%; } }
</style>
