<script setup lang="ts">
import { Connection } from '@element-plus/icons-vue'
import { nextTick, onMounted, ref } from 'vue'

import { workbenchApi } from '@/api/client'
import McpAuthorizeDialog from '@/components/McpAuthorizeDialog.vue'
import { isInContainer } from '@/container/host'
import type { McpUserConnection } from '@/types/domain'

/** 用户中心 › 已连接的应用（MCP 员工个人授权方案 5.2）。没有要用个人授权的应用时不显示。 */
const connections = ref<McpUserConnection[]>([])
const error = ref('')
const section = ref<HTMLElement>()
const authorizing = ref<McpUserConnection | null>(null)
const authorizeOpen = ref(false)
const disconnecting = ref<McpUserConnection | null>(null)
const disconnectOpen = ref(false)
const disconnectError = ref('')
const busy = ref(false)

const statusTags = {
  not_authorized: { label: '未授权', type: 'info' },
  active: { label: '已授权', type: 'success' },
  needs_reauth: { label: '需要重新授权', type: 'warning' },
} as const

function formatTime(value: string) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function detail(connection: McpUserConnection) {
  if (!connection.enabled) return '管理员已停用'
  const parts = [connection.agents.length ? `${connection.agents.join('、')} 使用` : '没有你能用的 AI 同事在使用']
  if (connection.status === 'needs_reauth') parts.push(connection.authType === 'user_oauth' ? '授权已失效' : 'Token 已失效')
  if (connection.status === 'active') {
    if (connection.authorizedAt) parts.push(`${formatTime(connection.authorizedAt)} 授权`)
    if (connection.lastUsedAt) parts.push(`最近使用 ${formatTime(connection.lastUsedAt)}`)
  }
  return parts.join(' · ')
}

/** 容器内打不开可回到原页面的新标签页，OAuth 只能在电脑上授权（方案第 7 节 UA-S2b）。 */
const inContainer = isInContainer()
const onComputerOnly = (connection: McpUserConnection) => inContainer && connection.authType === 'user_oauth'

function canAuthorize(connection: McpUserConnection) {
  return connection.enabled && connection.agents.length > 0
}

async function load() {
  try {
    connections.value = await workbenchApi.listMcpConnections()
    error.value = ''
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '已连接的应用加载失败'
  }
}

function openAuthorize(connection: McpUserConnection) {
  authorizing.value = connection
  authorizeOpen.value = true
}

function openDisconnect(connection: McpUserConnection) {
  disconnecting.value = connection
  disconnectError.value = ''
  disconnectOpen.value = true
}

function disconnectText({ name, authType, revocable }: McpUserConnection) {
  const ending = `之后的对话不再使用 ${name}。`
  if (authType === 'user_token') return `平台删除你保存的 Token，${ending}`
  if (revocable) return `平台删除你的授权并通知 ${name} 撤销，${ending}`
  return `平台删除你的授权，${ending}如需彻底撤销，请到 ${name} 的设置中操作。`
}

async function disconnect() {
  if (!disconnecting.value) return
  busy.value = true
  disconnectError.value = ''
  try {
    connections.value = await workbenchApi.disconnectMcpConnection(disconnecting.value.connectorId)
    disconnectOpen.value = false
  } catch (cause) {
    disconnectError.value = cause instanceof Error ? cause.message : '断开失败，请稍后重试'
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  await load()
  if (new URLSearchParams(window.location.search).get('section') === 'connections') {
    await nextTick()
    section.value?.scrollIntoView?.({ block: 'start' })
  }
})
</script>

<template>
  <section v-if="connections.length || error" ref="section" class="panel settings-section mcp-connections" aria-label="已连接的应用">
    <div class="settings-section__heading">
      <span><el-icon><Connection /></el-icon></span>
      <h2>已连接的应用</h2>
    </div>
    <p v-if="error" role="alert" class="mcp-connections__error">{{ error }} <el-button link type="primary" @click="load">重试</el-button></p>
    <ul v-else class="mcp-connections__list">
      <li v-for="connection in connections" :key="connection.connectorId" :aria-label="connection.name">
        <div class="mcp-connections__main">
          <div class="mcp-connections__name">
            <strong>{{ connection.name }}</strong>
            <el-tag size="small" effect="plain" disable-transitions :type="statusTags[connection.status].type">{{ statusTags[connection.status].label }}</el-tag>
          </div>
          <p>{{ detail(connection) }}</p>
        </div>
        <div class="mcp-connections__actions">
          <span v-if="canAuthorize(connection) && connection.status !== 'active' && onComputerOnly(connection)" class="mcp-connections__elsewhere">请在电脑上授权</span>
          <el-button v-else-if="canAuthorize(connection) && !(connection.authType === 'user_oauth' && connection.status === 'active')" :type="connection.status === 'active' ? 'default' : 'primary'" @click="openAuthorize(connection)">
            {{ connection.status === 'active' ? '更换 Token' : connection.status === 'needs_reauth' ? '重新授权' : '授权' }}
          </el-button>
          <el-button v-if="connection.status !== 'not_authorized'" @click="openDisconnect(connection)">断开</el-button>
        </div>
      </li>
    </ul>

    <McpAuthorizeDialog v-model="authorizeOpen" :connection="authorizing" @saved="connections = $event" />
    <el-dialog v-model="disconnectOpen" :title="disconnecting ? `断开 ${disconnecting.name}？` : ''" width="min(420px, calc(100vw - 32px))" append-to-body>
      <p class="mcp-connections__confirm">{{ disconnecting ? disconnectText(disconnecting) : '' }}</p>
      <p v-if="disconnectError" role="alert" class="mcp-connections__confirm mcp-connections__confirm--error">{{ disconnectError }}</p>
      <template #footer>
        <el-button :disabled="busy" @click="disconnectOpen = false">取消</el-button>
        <el-button type="danger" :loading="busy" @click="disconnect">断开</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.mcp-connections { margin-top: 20px; overflow: hidden; }
.settings-section__heading { display: flex; align-items: center; gap: 11px; padding: 16px 18px; border-bottom: 1px solid var(--dsh-color-border); }
.settings-section__heading > span { display: grid; width: 34px; height: 34px; flex: 0 0 auto; place-items: center; border-radius: 9px; color: #315dc4; background: #edf3ff; }
.settings-section__heading h2 { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); }
.mcp-connections__error { margin: 0; padding: 16px 18px; color: var(--dsh-color-danger); font-size: var(--dsh-font-size-caption); }
.mcp-connections__list { margin: 0; padding: 0 18px; list-style: none; }
.mcp-connections__list li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; padding: 14px 0; }
.mcp-connections__list li + li { border-top: 1px solid var(--dsh-color-border); }
.mcp-connections__main { flex: 1 1 240px; min-width: 0; }
.mcp-connections__name { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-caption); overflow-wrap: anywhere; }
.mcp-connections__main p { margin: 4px 0 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); line-height: 1.6; overflow-wrap: anywhere; }
.mcp-connections__actions { display: flex; align-items: center; gap: 12px; flex: 0 0 auto; }
.mcp-connections__actions .el-button + .el-button { margin-left: 0; }
.mcp-connections__elsewhere { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); }
.mcp-connections__confirm { margin: 0; line-height: 1.7; }
.mcp-connections__confirm--error { margin-top: 8px; color: var(--dsh-color-danger); }
</style>
