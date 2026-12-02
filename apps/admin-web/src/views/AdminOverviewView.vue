<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import UsageTrendChart, { type TrendSeries } from '@/components/UsageTrendChart.vue'
import { adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { UsageOverview, UsageRange } from '@/types/domain'
import { entryLabels, formatNumber, pageName, percent, terminalColors, terminalLabels, terminalOrder, usageRangeOptions } from '@/utils/usage-format'

/**
 * 运营概览（运营概览改版方案 UO1、UO3、UO4、UO8）：一段时间内有多少人在用、用了什么、运行是否顺利、从哪些终端来。
 * 按人明细在“运行治理 › 员工使用”；只显示使用量与功能分布，不显示对话标题、消息正文或附件名称。
 */
const contentStore = useContentStore()
const range = ref<UsageRange>('30d')
const department = ref('')
const overview = ref<UsageOverview>()
const loading = ref(false)
const moreOpen = ref(false)
let request = 0

const totals = computed(() => overview.value?.totals)
const metrics = computed(() => {
  const value = totals.value
  if (!value) return []
  // 结束的运行含取消，未成功 = 失败 + 取消（与成功率同一分母）。
  const unsucceeded = value.finishedRuns - value.succeededRuns
  return [
    { label: '活跃员工', value: formatNumber(value.activeEmployees), sub: `共 ${value.employees} 个账号，覆盖 ${percent(value.activeEmployees, value.employees)}` },
    { label: '日均活跃', value: formatNumber(value.averageDailyActive), sub: `用过钉钉 ${value.dingtalkEmployees} 人` },
    { label: '新建对话', value: formatNumber(value.newConversations), sub: value.activeEmployees ? `人均 ${(value.newConversations / value.activeEmployees).toFixed(1)}` : '人均 —' },
    {
      label: '运行成功率',
      value: value.finishedRuns ? `${(value.succeededRuns / value.finishedRuns * 100).toFixed(1)}%` : '—',
      sub: `运行 ${formatNumber(value.runs)} 次，失败或取消 ${formatNumber(unsucceeded)} 次`,
      to: { path: '/error-records', query: { view: 'runs', range: range.value } },
    },
  ]
})
const trendDays = computed(() => overview.value?.daily.map(item => item.day) ?? [])
const trendSeries = computed<TrendSeries[]>(() => [
  { key: 'active', label: '活跃员工', unit: '人', color: 'var(--color-chart-1)', axis: 'left', values: overview.value?.daily.map(item => item.activeEmployees) ?? [] },
  { key: 'runs', label: '运行数', unit: '次', color: 'var(--color-chart-2)', axis: 'right', values: overview.value?.daily.map(item => item.runs) ?? [], dashed: true },
])
const entryLine = computed(() => {
  const entries = (overview.value?.entries ?? []).filter(item => item.runs > 0)
  const total = entries.reduce((sum, item) => sum + item.runs, 0)
  return entries.map(item => `${entryLabels[item.entry]} ${percent(item.runs, total)}`).join(' · ')
})
const maxAgentRuns = computed(() => Math.max(1, ...(overview.value?.agents ?? []).map(item => item.runs)))
const maxPagePeople = computed(() => Math.max(1, ...(overview.value?.pages ?? []).map(item => item.people)))
const terminals = computed(() => {
  const rows = overview.value?.terminals ?? []
  const peopleSum = rows.reduce((sum, item) => sum + item.people, 0)
  return terminalOrder
    .map(terminal => rows.find(item => item.terminal === terminal) ?? { terminal, people: 0, runs: 0 })
    .filter(item => item.people > 0 || item.runs > 0)
    .map(item => ({ ...item, label: terminalLabels[item.terminal], color: terminalColors[item.terminal], share: percent(item.people, peopleSum), width: peopleSum ? item.people / peopleSum * 100 : 0 }))
})

async function load() {
  const current = ++request
  loading.value = true
  try {
    const summary = await adminApi.getUsageOverview(range.value, department.value || undefined)
    if (current === request) overview.value = summary
  } catch (cause) {
    if (current === request) contentStore.error = cause instanceof Error ? cause.message : '使用情况加载失败'
  } finally {
    if (current === request) loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="ops-page admin-overview-page">
    <el-alert v-if="contentStore.error" :title="contentStore.error" type="error" show-icon @close="contentStore.error = ''" />

    <section class="content-panel filter-panel" aria-label="筛选">
      <div class="filter-bar">
        <p class="page-note">一段时间内有多少人在用、用了什么、运行是否顺利。按人明细见<router-link class="usage-link" to="/employee-usage">员工使用</router-link>。</p>
        <div class="overview-filters">
          <el-radio-group v-model="range" aria-label="统计周期" @change="load">
            <el-radio-button v-for="option in usageRangeOptions" :key="option.value" :value="option.value">{{ option.label }}</el-radio-button>
          </el-radio-group>
          <el-select v-model="department" class="overview-filters__select" clearable placeholder="全部部门" aria-label="筛选部门" @change="load">
            <el-option v-for="name in overview?.departmentOptions ?? []" :key="name" :label="name" :value="name" />
          </el-select>
        </div>
      </div>
    </section>

    <section v-loading="loading" class="content-panel overview-strip" aria-label="核心指标">
      <dl class="overview-strip__stats">
        <div v-for="metric in metrics" :key="metric.label" class="overview-stat">
          <dt>{{ metric.label }}</dt>
          <dd>
            <router-link v-if="metric.to" :to="metric.to" class="overview-stat__link" :aria-label="`${metric.label} ${metric.value}，在错误记录中查看运行问题`">
              <strong class="overview-stat__value">{{ metric.value }}</strong>
            </router-link>
            <strong v-else class="overview-stat__value">{{ metric.value }}</strong>
            <small>{{ metric.sub }}</small>
          </dd>
        </div>
      </dl>
    </section>

    <section class="content-panel usage-panel" aria-label="每日趋势">
      <div class="panel-header">
        <div><h2 class="panel-title">每日趋势</h2><p class="panel-subtitle">{{ overview ? `${overview.from} 至 ${overview.to}` : '' }}</p></div>
      </div>
      <UsageTrendChart :days="trendDays" :series="trendSeries" label="每日活跃员工与运行数" />
      <p class="usage-entry-line"><span>运行入口：</span>{{ entryLine || '本周期没有运行' }}</p>
    </section>

    <section class="usage-grid">
      <div class="content-panel usage-panel" aria-label="AI 同事使用排行" role="region">
        <h2 class="panel-title">AI 同事使用排行</h2>
        <p v-if="!overview?.agents.length" class="page-note">本周期没有运行</p>
        <div v-for="item in overview?.agents ?? []" :key="item.name" class="usage-rank">
          <div class="usage-rank__row"><span>{{ item.name }}</span><small>{{ formatNumber(item.runs) }} 次 · {{ item.people }} 人</small></div>
          <div class="usage-rank__track"><span :style="{ width: `${item.runs / maxAgentRuns * 100}%` }" /></div>
        </div>
      </div>

      <div class="content-panel usage-panel" aria-label="部门覆盖" role="region">
        <h2 class="panel-title">部门覆盖</h2>
        <p v-if="!overview?.departments.length" class="page-note">没有部门数据</p>
        <div v-for="item in overview?.departments ?? []" :key="item.name" class="usage-rank">
          <div class="usage-rank__row"><span>{{ item.name }}</span><small>{{ item.activeEmployees }}/{{ item.employees }} 人 · {{ percent(item.activeEmployees, item.employees) }}</small></div>
          <div class="usage-rank__track"><span :class="{ 'is-low': item.activeEmployees / Math.max(item.employees, 1) < 0.5 }" :style="{ width: percent(item.activeEmployees, item.employees) }" /></div>
        </div>
        <p class="usage-note">覆盖率低于 50% 标橙色。</p>
      </div>

      <div class="content-panel usage-panel" aria-label="终端分布" role="region">
        <h2 class="panel-title">终端分布</h2>
        <p v-if="!terminals.length" class="page-note">本周期没有终端使用记录</p>
        <template v-else>
          <div class="terminal-bar" role="img" :aria-label="`按使用人数：${terminals.map(item => `${item.label} ${item.share}`).join('，')}`">
            <span v-for="item in terminals" :key="item.terminal" :style="{ width: `${item.width}%`, background: item.color }" />
          </div>
          <div class="terminal-rows" role="list" aria-label="各终端人数与运行次数">
            <div class="terminal-row terminal-row--head" aria-hidden="true"><span>终端</span><span>人数</span><span>运行</span><span>占比</span></div>
            <div v-for="item in terminals" :key="item.terminal" class="terminal-row" role="listitem" :aria-label="`${item.label}：${item.people} 人，运行 ${item.runs} 次，占 ${item.share}`">
              <span class="terminal-row__name"><i :style="{ background: item.color }" />{{ item.label }}</span>
              <span>{{ item.people }}</span><span>{{ formatNumber(item.runs) }}</span><span>{{ item.share }}</span>
            </div>
          </div>
        </template>
        <p class="usage-note">一人用了多个终端时各终端都计入，占比按人数计算；定时任务、主动任务与按计划自动执行的项目任务共 {{ formatNumber(totals?.scheduledRuns ?? 0) }} 次运行不来自终端、不计入；上线前没有终端信息的记录计为电脑浏览器。</p>
      </div>
    </section>

    <section class="content-panel usage-panel usage-more" aria-label="更多统计">
      <button class="usage-more__toggle" type="button" :aria-expanded="moreOpen" aria-controls="usage-more-body" @click="moreOpen = !moreOpen">
        <span>更多统计</span><small>页面访问排行</small><span class="usage-more__chevron" :class="{ 'is-open': moreOpen }" aria-hidden="true">›</span>
      </button>
      <div v-show="moreOpen" id="usage-more-body" class="usage-more__body">
        <h3 class="panel-title">页面访问排行</h3>
        <p v-if="!overview?.pages.length" class="page-note">本周期没有页面访问记录</p>
        <div v-for="item in overview?.pages ?? []" :key="item.page" class="usage-rank">
          <div class="usage-rank__row"><span>{{ pageName(item.page) }}</span><small>{{ item.people }} 人 · {{ formatNumber(item.views) }} 次</small></div>
          <div class="usage-rank__track"><span :style="{ width: `${item.people / maxPagePeople * 100}%` }" /></div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.overview-filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.overview-filters__select { width: 180px; }
.overview-stat__link { color: inherit; text-decoration: none; }
.overview-stat__link:hover .overview-stat__value, .overview-stat__link:focus-visible .overview-stat__value { color: var(--color-primary); text-decoration: underline; }
.usage-panel { display: flex; flex-direction: column; gap: 12px; }
.usage-entry-line { margin: 0; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.usage-entry-line span { color: var(--color-text-secondary); }
.usage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
.usage-rank { display: flex; flex-direction: column; gap: 4px; font-size: var(--font-size-caption); }
.usage-rank__row { display: flex; justify-content: space-between; gap: 8px; }
.usage-rank__row small { color: var(--color-text-secondary); white-space: nowrap; }
.usage-rank__track { height: 6px; border-radius: 3px; background: var(--color-primary-light); }
.usage-rank__track span { display: block; height: 100%; border-radius: 3px; background: var(--color-primary); }
.usage-rank__track span.is-low { background: var(--color-warning); }
.usage-note { margin: auto 0 0; color: var(--color-text-secondary); font-size: var(--font-size-badge); line-height: 1.6; }
.usage-link { margin: 0 2px; color: var(--color-primary); }
.terminal-bar { display: flex; gap: 2px; height: 10px; overflow: hidden; border-radius: 5px; background: var(--color-bg-subtle); }
.terminal-bar span { min-width: 2px; }
.terminal-rows { display: flex; flex-direction: column; font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; }
.terminal-row { display: grid; grid-template-columns: minmax(0, 1fr) 56px 64px 48px; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--color-border); color: var(--color-text-heading); text-align: right; }
.terminal-row--head { color: var(--color-text-secondary); }
.terminal-row > span:first-child { text-align: left; }
.terminal-row__name { display: flex; gap: 6px; align-items: center; }
.terminal-row i { width: 8px; height: 8px; border-radius: 2px; }
.usage-more { gap: 0; }
.usage-more__toggle { display: flex; gap: 8px; align-items: baseline; padding: 0; border: 0; background: none; color: var(--color-text-heading); font-size: var(--font-size-title); font-weight: 600; cursor: pointer; }
.usage-more__toggle small { color: var(--color-text-secondary); font-size: var(--font-size-badge); font-weight: 400; }
.usage-more__chevron { margin-left: auto; transition: transform .15s; }
.usage-more__chevron.is-open { transform: rotate(90deg); }
.usage-more__body { display: flex; flex-direction: column; gap: 12px; max-width: 640px; padding-top: 12px; }
.usage-more__body .panel-title { margin: 0; font-size: var(--font-size-caption); }
</style>
