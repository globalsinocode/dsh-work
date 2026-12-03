<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import UsageTrendChart, { type TrendSeries } from '@/components/UsageTrendChart.vue'
import { adminApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { UsageIdlePerson, UsagePerson, UsagePersonDetail, UsageRange } from '@/types/domain'
import { compactNumber, entryLabels, pageName, percent, shortTime, successText, terminalColors, terminalLabels, terminalOrder, usageRangeOptions } from '@/utils/usage-format'

/**
 * 员工使用（运营概览改版方案 UO2、UO7）：按人看一段时间内谁在用、谁没用，详情里看终端、每日运行与功能分布。
 * 只显示使用量与功能分布，不显示对话标题、消息正文或附件名称；看会话请跳 Session 列表（已按该员工筛选）。
 */
const contentStore = useContentStore()
const range = ref<UsageRange>('30d')
const department = ref('')
const departmentOptions = ref<string[]>([])
const active = ref<UsagePerson[]>([])
const idle = ref<UsageIdlePerson[]>([])
const tab = ref<'active' | 'idle'>('active')
const search = ref('')
const loading = ref(false)
const drawerOpen = ref(false)
const detail = ref<UsagePersonDetail>()
const detailLoading = ref(false)
let request = 0
let detailRequest = 0

const filteredActive = computed(() => filterByName(active.value))
const filteredIdle = computed(() => filterByName(idle.value))
const detailSeries = computed<TrendSeries[]>(() => [
  { key: 'runs', label: '运行', unit: '次', color: 'var(--color-chart-1)', axis: 'left', values: detail.value?.daily.map(item => item.runs) ?? [] },
  { key: 'failed', label: '其中失败', unit: '次', color: 'var(--color-danger)', axis: 'left', values: detail.value?.daily.map(item => item.failedRuns) ?? [], dashed: true },
])
const detailTerminals = computed(() => {
  const rows = detail.value?.terminals ?? []
  const total = rows.reduce((sum, item) => sum + item.runs, 0)
  return terminalOrder
    .map(terminal => ({ terminal, runs: rows.find(item => item.terminal === terminal)?.runs ?? 0 }))
    .filter(item => item.runs > 0)
    .map(item => ({ ...item, label: terminalLabels[item.terminal], color: terminalColors[item.terminal], share: percent(item.runs, total), width: total ? item.runs / total * 100 : 0 }))
})

function filterByName<T extends { name: string }>(list: T[]) {
  const keyword = search.value.trim()
  return keyword ? list.filter(item => item.name.includes(keyword)) : list
}

async function load() {
  const current = ++request
  loading.value = true
  try {
    const dept = department.value || undefined
    const people = await adminApi.getUsagePeople(range.value, dept)
    if (current !== request) return
    active.value = people.active
    idle.value = people.idle
  } catch (cause) {
    if (current === request) contentStore.error = cause instanceof Error ? cause.message : '员工使用加载失败'
  } finally {
    if (current === request) loading.value = false
  }
}

/** 部门选项与运营概览同源（概览接口的 departmentOptions），只在进入页面时取一次；失败不影响员工列表。 */
async function loadDepartments() {
  try {
    departmentOptions.value = (await adminApi.getUsageOverview(range.value)).departmentOptions
  } catch {
    departmentOptions.value = []
  }
}

async function openPerson(person: UsagePerson) {
  const current = ++detailRequest
  drawerOpen.value = true
  detail.value = undefined
  detailLoading.value = true
  try {
    const result = await adminApi.getUsagePerson(person.userId, range.value)
    if (current === detailRequest) detail.value = result
  } catch (cause) {
    if (current !== detailRequest) return
    drawerOpen.value = false
    contentStore.error = cause instanceof Error ? cause.message : '员工详情加载失败'
  } finally {
    if (current === detailRequest) detailLoading.value = false
  }
}

onMounted(() => {
  void load()
  void loadDepartments()
})
</script>

<template>
  <div class="ops-page employee-usage-page">
    <el-alert v-if="contentStore.error" :title="contentStore.error" type="error" show-icon @close="contentStore.error = ''" />

    <section class="content-panel filter-panel" aria-label="筛选">
      <div class="filter-bar">
        <p class="page-note">按人查看一段时间内的使用情况，只统计使用量与功能，不显示对话内容。</p>
        <div class="usage-filters">
          <el-radio-group v-model="range" aria-label="统计周期" @change="load">
            <el-radio-button v-for="option in usageRangeOptions" :key="option.value" :value="option.value">{{ option.label }}</el-radio-button>
          </el-radio-group>
          <el-select v-model="department" class="usage-filters__select" clearable placeholder="全部部门" aria-label="筛选部门" @change="load">
            <el-option v-for="name in departmentOptions" :key="name" :label="name" :value="name" />
          </el-select>
        </div>
      </div>
    </section>

    <section class="content-panel content-panel--flush" aria-label="员工列表">
      <div class="usage-people-head">
        <div class="status-tabs" role="tablist" aria-label="员工列表">
          <button class="status-tab" :class="{ active: tab === 'active' }" type="button" role="tab" :aria-selected="tab === 'active'" @click="tab = 'active'">期间活跃<span class="tab-count">{{ active.length }}</span></button>
          <button class="status-tab" :class="{ active: tab === 'idle' }" type="button" role="tab" :aria-selected="tab === 'idle'" @click="tab = 'idle'">期间内未使用<span class="tab-count">{{ idle.length }}</span></button>
        </div>
        <el-input v-model="search" class="usage-search" clearable placeholder="按姓名搜索" aria-label="按姓名搜索员工" />
      </div>
      <el-table v-if="tab === 'active'" v-loading="loading" class="data-table" :data="filteredActive" empty-text="本周期没有活跃员工" @row-click="openPerson">
        <el-table-column label="员工" min-width="110">
          <template #default="scope"><el-button link type="primary" :aria-label="`查看 ${scope.row.name} 的使用详情`" @click.stop="openPerson(scope.row)">{{ scope.row.name }}</el-button></template>
        </el-table-column>
        <el-table-column prop="department" label="部门" min-width="120" />
        <el-table-column label="最近活跃" min-width="120"><template #default="scope">{{ shortTime(scope.row.lastActiveAt) }}</template></el-table-column>
        <el-table-column prop="activeDays" label="活跃天数" min-width="90" />
        <el-table-column prop="conversations" label="对话" min-width="70" />
        <el-table-column label="运行（成功率）" min-width="130"><template #default="scope">{{ successText(scope.row) }}</template></el-table-column>
        <el-table-column label="常用 AI 同事" min-width="140"><template #default="scope">{{ scope.row.topAgent ?? '—' }}</template></el-table-column>
      </el-table>
      <template v-else>
        <p class="page-note usage-idle-note">组织中有账号、但本周期内没有任何会话、运行或页面访问的员工。</p>
        <el-table v-loading="loading" class="data-table" :data="filteredIdle" empty-text="本周期所有员工都用过">
          <el-table-column prop="name" label="员工" min-width="110" />
          <el-table-column prop="department" label="部门" min-width="120" />
          <el-table-column label="账号创建" min-width="120"><template #default="scope">{{ shortTime(scope.row.createdAt) }}</template></el-table-column>
          <el-table-column label="最近一次活跃" min-width="120"><template #default="scope">{{ scope.row.lastActiveAt ? shortTime(scope.row.lastActiveAt) : '从未使用' }}</template></el-table-column>
        </el-table>
      </template>
    </section>

    <el-drawer v-model="drawerOpen" size="min(520px, 100vw)" title="员工使用详情">
      <div v-loading="detailLoading" class="usage-detail">
        <template v-if="detail">
          <div>
            <h2>{{ detail.name }}</h2>
            <p class="page-note">{{ detail.department }} · 最近活跃 {{ shortTime(detail.lastActiveAt) }}</p>
          </div>
          <dl class="usage-detail__grid">
            <div><dt>活跃天数</dt><dd>{{ detail.activeDays }}</dd></div>
            <div><dt>对话</dt><dd>{{ detail.conversations }}</dd></div>
            <div><dt>运行（成功率）</dt><dd>{{ successText(detail) }}</dd></div>
            <div><dt>Token</dt><dd>{{ compactNumber(detail.tokens) }}</dd></div>
            <div><dt>常用 AI 同事</dt><dd>{{ detail.topAgent ?? '—' }}</dd></div>
            <div><dt>常访问页面</dt><dd>{{ pageName(detail.topPage) }}</dd></div>
          </dl>

          <section aria-label="终端使用">
            <h3>终端使用（按运行次数）</h3>
            <p v-if="!detailTerminals.length" class="page-note">本周期没有从终端发起的运行</p>
            <template v-else>
              <div class="terminal-bar" role="img" :aria-label="detailTerminals.map(item => `${item.label} ${item.share}`).join('，')">
                <span v-for="item in detailTerminals" :key="item.terminal" :style="{ width: `${item.width}%`, background: item.color }" />
              </div>
              <div v-for="item in detailTerminals" :key="item.terminal" class="usage-kv">
                <span><i class="usage-kv__dot" :style="{ background: item.color }" />{{ item.label }}</span><strong>{{ item.runs }} 次 · {{ item.share }}</strong>
              </div>
            </template>
          </section>

          <section aria-label="每日运行">
            <h3>每日运行</h3>
            <p class="usage-note">该员工每天发起的全部运行，含个人对话、项目空间、定时任务与主动任务。</p>
            <UsageTrendChart :days="detail.daily.map(item => item.day)" :series="detailSeries" label="该员工每日运行与失败次数" :height="180" />
          </section>

          <section aria-label="功能分布">
            <h3>功能分布</h3>
            <p v-if="!detail.entries.length && !detail.pages.length" class="page-note">本周期没有记录</p>
            <div v-for="item in detail.entries" :key="item.entry" class="usage-kv"><span>{{ entryLabels[item.entry] }}</span><strong>{{ item.runs }} 次运行</strong></div>
            <div v-for="item in detail.pages" :key="item.page" class="usage-kv"><span>{{ pageName(item.page) }}</span><strong>{{ item.views }} 次访问</strong></div>
          </section>
          <router-link class="usage-link" :to="{ path: '/sessions', query: { user: detail.userId } }">在 Session 列表查看 {{ detail.name }} 的会话 →</router-link>
        </template>
      </div>
    </el-drawer>
  </div>
</template>

<style scoped>
.usage-filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.usage-filters__select { width: 180px; }
.usage-people-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding-right: 16px; }
.usage-search { width: 200px; }
.usage-idle-note { padding: 12px 16px 0; }
.usage-detail { display: flex; flex-direction: column; gap: 20px; min-height: 120px; }
.usage-detail h2 { margin: 0; color: var(--color-text-heading); font-size: var(--font-size-section); }
.usage-detail h3 { margin: 0 0 8px; color: var(--color-text-heading); font-size: var(--font-size-title); }
.usage-detail__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: 0; }
.usage-detail__grid div { padding: 10px; border-radius: 8px; background: var(--color-bg-subtle); }
.usage-detail__grid dt { color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.usage-detail__grid dd { margin: 4px 0 0; overflow: hidden; color: var(--color-text-heading); font-size: var(--font-size-subheading); font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.usage-note { margin: 0 0 8px; color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.terminal-bar { display: flex; gap: 2px; height: 10px; margin-bottom: 4px; overflow: hidden; border-radius: 5px; background: var(--color-bg-subtle); }
.terminal-bar span { min-width: 2px; }
.usage-kv { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--color-border); font-size: var(--font-size-caption); }
.usage-kv span { display: flex; gap: 6px; align-items: center; }
.usage-kv strong { color: var(--color-text-heading); font-variant-numeric: tabular-nums; }
.usage-kv__dot { width: 8px; height: 8px; border-radius: 2px; }
.usage-link { color: var(--color-primary); font-size: var(--font-size-caption); }
.employee-usage-page :deep(.el-table th .cell) { white-space: nowrap; }
</style>
