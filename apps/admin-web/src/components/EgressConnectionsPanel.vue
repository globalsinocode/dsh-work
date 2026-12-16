<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { adminApi } from '@/api/client'
import type { EgressConnection, RunEgressAttempt } from '@/types/domain'

/**
 * 运行详情的出站连接（执行容器出站白名单方案 5.4，原型 2026-12-10 确认）：错误记录与 Session 列表共用。
 * 默认显示运行的最后一个 Attempt（与上下文回执一致），它没有出站网络时不显示区块；有出站网络的 Attempt 不止一个时可切换。
 */
const props = defineProps<{ runId: string }>()

const attempts = ref<RunEgressAttempt[]>([])
const selected = ref<string>()
const filter = ref<'all' | 'blocked'>('all')
let request = 0

const reasonLabels: Record<string, string> = {
  not_in_allowlist: '不在出站白名单中',
  removed_from_allowlist: '已从白名单删除',
  port_removed: '端口已从白名单去掉',
  attempt_ended: '运行已结束',
  upload_limit: '上行达到上限',
  resolved_blocked: '解析到内部保留地址',
  resolve_failed: '域名解析失败',
  connect_failed: '连接失败',
  wrong_network: '令牌不属于本运行',
  invalid_token: '缺少有效令牌',
  bad_request: '请求格式不支持',
}
const resultLabels: Record<EgressConnection['result'], string> = { allowed: '放行', denied: '拒绝', closed: '已断开' }
const resultTypes: Record<EgressConnection['result'], 'success' | 'danger' | 'warning'> = { allowed: 'success', denied: 'danger', closed: 'warning' }

const withEgress = computed(() => attempts.value.filter(attempt => attempt.egress))
const current = computed(() => withEgress.value.find(attempt => attempt.attemptId === selected.value)?.egress ?? null)
const blocked = (connection: EgressConnection) => connection.result !== 'allowed'
const rows = computed(() => (current.value?.connections ?? []).filter(connection => filter.value === 'all' || blocked(connection)))
const blockedCount = computed(() => (current.value?.connections ?? []).filter(blocked).length)
const usage = computed(() => current.value ? Math.min(100, Math.round(current.value.uploadedBytes / current.value.uploadLimitBytes * 100)) : 0)

function bytes(value: number) {
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  if (value >= 1024) return `${Math.round(value / 1024)} KB`
  return `${value} B`
}

function clock(value: string) {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
}

function detail(connection: EgressConnection) {
  const traffic = connection.result === 'denied' ? '' : `↑ ${bytes(connection.bytesUp)} ↓ ${bytes(connection.bytesDown)}`
  const reason = connection.reason ? reasonLabels[connection.reason] ?? connection.reason : ''
  return [traffic, reason].filter(Boolean).join(' · ')
}

watch(() => props.runId, async runId => {
  const mine = ++request
  attempts.value = []
  selected.value = undefined
  filter.value = 'all'
  if (!runId) return
  try {
    const result = await adminApi.getRunEgress(runId)
    if (mine !== request) return
    attempts.value = result.attempts
    selected.value = result.attempts.at(-1)?.attemptId
  } catch {
    // 出站连接只是补充信息：读取失败不影响运行详情的其他部分。
  }
}, { immediate: true })
</script>

<template>
  <section v-if="current" class="egress-connections" aria-label="出站连接">
    <div class="egress-connections__head">
      <h3>出站连接</h3>
      <el-select v-if="withEgress.length > 1" v-model="selected" size="small" class="egress-connections__attempt">
        <el-option v-for="attempt in withEgress" :key="attempt.attemptId" :value="attempt.attemptId" :label="`Attempt ${attempt.attemptNo}`" />
      </el-select>
      <el-radio-group v-model="filter" size="small">
        <el-radio-button value="all">全部 {{ current.connections.length }}</el-radio-button>
        <el-radio-button value="blocked">未放行 {{ blockedCount }}</el-radio-button>
      </el-radio-group>
    </div>
    <div class="egress-connections__usage">
      <span>上行 {{ bytes(current.uploadedBytes) }} / {{ bytes(current.uploadLimitBytes) }}</span>
      <el-progress :percentage="usage" :show-text="false" :status="usage >= 100 ? 'exception' : undefined" />
    </div>
    <ul class="egress-connections__list">
      <li v-for="(connection, index) in rows" :key="index">
        <span class="mono egress-connections__time">{{ clock(connection.startedAt) }}</span>
        <span class="egress-connections__target">
          <span class="mono">{{ connection.host ?? '—' }}{{ connection.port ? `:${connection.port}` : '' }}</span>
          <small>{{ detail(connection) }}</small>
        </span>
        <el-tag size="small" effect="light" :type="resultTypes[connection.result]">{{ resultLabels[connection.result] }}</el-tag>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.egress-connections { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border: 1px solid var(--color-border); border-radius: 8px; font-size: var(--font-size-caption); }
.egress-connections__head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.egress-connections__head h3 { margin: 0 auto 0 0; font-size: var(--font-size-title); color: var(--color-text-heading); }
.egress-connections__attempt { width: 120px; }
.egress-connections__usage { display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: center; color: var(--color-text-secondary); }
.egress-connections__list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.egress-connections__list li { display: grid; grid-template-columns: 64px 1fr auto; gap: 10px; align-items: center; padding: 6px 0; border-top: 1px solid var(--color-border); }
.egress-connections__time { color: var(--color-text-secondary); }
.egress-connections__target { display: flex; flex-direction: column; gap: 2px; word-break: break-all; }
.egress-connections__target small { color: var(--color-text-secondary); }
</style>
