<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, reactive, ref } from 'vue'

import { workbenchApi } from '@/api/client'
import McpAuthorizeDialog from '@/components/McpAuthorizeDialog.vue'
import { isInContainer } from '@/container/host'
import type { McpSkip, McpUserConnection } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 回答下方：本次没有使用的个人授权应用（MCP 员工个人授权方案 5.2），“去授权”就地弹出授权窗口（UA13）。
 * 只有最新一轮给入口并在授权后改为“下次提问时使用”；较早的轮次只保留当时的事实。
 */
const props = withDefaults(defineProps<{ skips: McpSkip[]; latest?: boolean }>(), { latest: false })

/** 在本页授权后立即改写；下次加载会话详情时以服务端为准。 */
const authorizedHere = reactive(new Set<string>())
const loading = ref('')
const connection = ref<McpUserConnection | null>(null)
const dialogOpen = ref(false)

const inContainer = isInContainer()

const rows = computed(() => props.skips.map(skip => {
  const authorized = props.latest && skip.reason !== 'unavailable' && (skip.authorized || authorizedHere.has(skip.connectorId))
  const state = { not_authorized: '未授权', needs_reauth: '需要重新授权', unavailable: '暂时连不上' }[skip.reason]
  const authorizable = props.latest && !authorized && skip.authorizable && skip.reason !== 'unavailable'
  const onComputerOnly = inContainer && skip.authType === 'user_oauth'
  return {
    skip,
    text: authorized
      ? `${skip.name} 已授权，下次${skip.scheduled ? '执行' : '提问'}时使用`
      : `${skip.name} ${state}，本次没有使用${authorizable && onComputerOnly ? '。请在电脑上授权' : ''}`,
    action: authorizable && !onComputerOnly
      ? skip.reason === 'needs_reauth' ? '重新授权' : '去授权'
      : '',
  }
}))

async function authorize(skip: McpSkip) {
  loading.value = skip.connectorId
  try {
    const current = (await workbenchApi.listMcpConnections()).find(item => item.connectorId === skip.connectorId)
    if (current?.status === 'active' && (skip.reason === 'not_authorized'
      || Date.parse(current.authorizedAt ?? '') > Date.parse(skip.skippedAt))) {
      // 员工在这次跳过之后已在别处授权。授权早于跳过时仍为有效的（凭据解不开），仍须重新授权。
      authorizedHere.add(skip.connectorId)
    } else if (!current?.enabled || !current.agents.length) {
      ElMessage.warning(`${skip.name} 已停用，或没有你能用的 AI 同事在使用它`)
    } else {
      connection.value = current
      dialogOpen.value = true
    }
  } catch (error) {
    notifyActionFailure('打开授权窗口', skip.name, error)
  } finally {
    loading.value = ''
  }
}

function onSaved() {
  if (connection.value) authorizedHere.add(connection.value.connectorId)
}
</script>

<template>
  <ul v-if="rows.length" class="mcp-skips" aria-label="本次没有使用的应用" data-testid="mcp-skips">
    <li v-for="row in rows" :key="row.skip.connectorId">
      <span class="mcp-skips__initial" aria-hidden="true">{{ row.skip.name.slice(0, 1).toUpperCase() }}</span>
      <span class="mcp-skips__text">{{ row.text }}</span>
      <el-button v-if="row.action" type="primary" size="small" :loading="loading === row.skip.connectorId" @click="authorize(row.skip)">{{ row.action }}</el-button>
    </li>
  </ul>
  <McpAuthorizeDialog v-if="rows.length" v-model="dialogOpen" :connection="connection" @saved="onSaved" />
</template>

<style scoped>
.mcp-skips { display: grid; gap: 8px; max-width: 640px; margin: 12px 0 0; padding: 0; list-style: none; }
.mcp-skips li { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); }
.mcp-skips__initial { display: grid; width: 24px; height: 24px; flex: 0 0 auto; place-items: center; border-radius: 6px; background: var(--dsh-color-canvas); color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); font-weight: 600; }
.mcp-skips__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
