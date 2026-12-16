<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { WorkbenchApiError, workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import type { McpAuthorizationOutcome, McpOAuthCallbackParameters } from '@/types/domain'
import { mcpAuthorizationReason } from '@/utils/mcp-authorization'

/**
 * 员工 OAuth 的新标签页（MCP 员工个人授权方案 5.3）：发起页核对账号后前往提供方，回调页交回授权码并显示结果。
 * 只显示服务端返回的固定结果，不显示地址中的任何内容；原页面自己查询结果并更新。
 */
const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const starting = route.name === 'mcp-oauth-start'
const outcome = ref<McpAuthorizationOutcome | null>(null)
const error = ref('')
const closeFailed = ref(false)

const result = computed(() => {
  if (error.value) return { title: '没有完成授权', text: error.value }
  if (!outcome.value || outcome.value.status === 'redirect') return null
  const { status } = outcome.value
  const name = outcome.value.name ?? '这个应用'
  if (status === 'authorized') return { title: `已授权 ${name}`, text: '回到原来的页面继续。' }
  if (status === 'denied') return { title: `没有授权 ${name}`, text: '你拒绝了授权，没有保存任何内容。' }
  if (status === 'expired') return { title: '授权已超时', text: '回到原来的页面重新授权。' }
  if (status === 'invalid') return { title: '这个授权链接已失效', text: '回到原来的页面查看结果或重新授权。' }
  if (status === 'wrong_account') return { title: '当前登录的是另一个账号', text: '切换到发起授权的账号后，回到原来的页面重新授权。' }
  return { title: `没有授权 ${name}`, text: mcpAuthorizationReason(status, name) }
})

function parameter(name: string) {
  const value = route.query[name]
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 登录已过期：登录后回到本页时地址里已没有授权码，暂存在本标签页，取出即删。
 * 不随登录地址传递，否则授权码会留在访问日志里。
 */
const HELD_KEY = 'dsh-work:mcp-oauth-callback'

function hold(parameters: McpOAuthCallbackParameters) {
  try {
    window.sessionStorage.setItem(HELD_KEY, JSON.stringify(parameters))
  } catch { /* 浏览器禁用存储：登录后按链接失效处理。 */ }
}

function takeHeld(): McpOAuthCallbackParameters {
  try {
    const held = window.sessionStorage.getItem(HELD_KEY)
    window.sessionStorage.removeItem(HELD_KEY)
    return held ? JSON.parse(held) as McpOAuthCallbackParameters : {}
  } catch {
    return {}
  }
}

async function run(): Promise<McpAuthorizationOutcome> {
  if (starting) return workbenchApi.startMcpAuthorization(parameter('request') ?? '-')
  const parameters = parameter('state')
    ? { state: parameter('state'), code: parameter('code'), error: parameter('error'), iss: parameter('iss') }
    : takeHeld()
  // 先从地址栏去掉授权码，再交给服务端。
  await router.replace({ path: route.path })
  try {
    return await workbenchApi.completeMcpAuthorization(parameters)
  } catch (cause) {
    if (cause instanceof WorkbenchApiError && cause.status === 401) hold(parameters)
    throw cause
  }
}

onMounted(async () => {
  try {
    const value = await run()
    if (value.status === 'redirect' && value.url) window.location.replace(value.url)
    outcome.value = value
  } catch (cause) {
    // 没有登录：接口已转到登录页，登录后回到本页。
    if (cause instanceof WorkbenchApiError && cause.status === 401) return
    error.value = cause instanceof Error ? cause.message : '请回到原来的页面重新授权。'
  }
})

/** 只有脚本打开的标签页能由脚本关闭。 */
function close() {
  window.close()
  window.setTimeout(() => { closeFailed.value = true }, 300)
}
</script>

<template>
  <main class="mcp-authorization" :aria-busy="!result">
    <section role="status">
      <template v-if="result">
        <h1>{{ result.title }}</h1>
        <p>{{ result.text }}</p>
        <el-button v-if="outcome?.status === 'wrong_account'" type="primary" @click="authStore.switchAccount('/settings?section=connections')">切换账号</el-button>
        <p v-else-if="closeFailed">请直接关闭这个标签页。</p>
        <el-button v-else type="primary" @click="close">关闭此页</el-button>
      </template>
      <p v-else>{{ starting ? '正在前往授权页…' : '正在完成授权…' }}</p>
    </section>
  </main>
</template>

<style scoped>
.mcp-authorization { display: grid; min-height: 100vh; place-items: center; padding: 24px; box-sizing: border-box; background: var(--color-bg-page); }
.mcp-authorization section { display: grid; justify-items: center; gap: 18px; max-width: 420px; text-align: center; }
.mcp-authorization h1 { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-header); overflow-wrap: anywhere; }
.mcp-authorization p { margin: 0; color: var(--dsh-color-text); line-height: 1.6; overflow-wrap: anywhere; }
</style>
