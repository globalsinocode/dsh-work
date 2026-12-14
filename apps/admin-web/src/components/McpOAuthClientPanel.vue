<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { useContentStore } from '@/stores/content'
import type { ConnectorDefinition } from '@/types/domain'
import { copyText } from '@/utils/copy-text'

/** 连接器详情中维护员工 OAuth 的客户端：更换 Client Secret、重新注册与更新回调地址。 */
const props = defineProps<{ connector: ConnectorDefinition; canWrite: boolean }>()
const emit = defineEmits<{ updated: [connector: ConnectorDefinition] }>()

const contentStore = useContentStore()
const oauth = computed(() => props.connector.mcp!.oauth!)
const dynamic = computed(() => oauth.value.registration === 'dynamic')
const secretOpen = ref(false)
const secret = ref('')
const replaced = ref(false)
const loading = ref(false)

function openSecret() {
  secretOpen.value = true
  replaced.value = false
}

function closeSecret() {
  secretOpen.value = false
  secret.value = ''
}

async function run(action: () => Promise<ConnectorDefinition>, done: () => void) {
  loading.value = true
  try {
    const connector = await action()
    done()
    emit('updated', connector)
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '操作失败')
  } finally {
    loading.value = false
  }
}

async function saveSecret() {
  const value = secret.value.trim()
  if (!value) return
  await run(() => contentStore.replaceMcpOAuthSecret(props.connector.id, value), () => {
    closeSecret()
    replaced.value = true
  })
}

async function confirmed(message: string, title: string, confirmButtonText: string) {
  try {
    await ElMessageBox.confirm(message, title, { type: 'warning', confirmButtonText, cancelButtonText: '取消' })
    return true
  } catch {
    return false
  }
}

async function reregister() {
  // 不写人数：页面上的可能已过时，说少了管理员会以为没有授权受影响。
  const message = '平台会向服务方重新注册客户端。成功后已有授权全部作废，员工须重新授权；注册失败时不改变现有授权。'
  if (!await confirmed(message, dynamic.value && oauth.value.nextRedirectUri ? '更新回调地址' : '重新注册', '重新注册')) return
  await run(() => contentStore.reregisterMcpOAuthClient(props.connector.id), () => ElMessage.success('已重新注册'))
}

async function updateRedirect() {
  if (dynamic.value) return reregister()
  if (!await confirmed(`请先在服务方把回调地址改为 ${oauth.value.nextRedirectUri}。已有授权保留。`, '更新回调地址', '已改好，更新')) return
  await run(() => contentStore.updateMcpOAuthRedirect(props.connector.id), () => ElMessage.success('已更新回调地址'))
}
</script>

<template>
  <div v-if="canWrite || oauth.nextRedirectUri || oauth.httpAuthorization === 'blocked'" class="oauth-client">
    <div v-if="oauth.httpAuthorization === 'blocked'" class="oauth-client__notice" role="alert" data-notice="oauth-http-blocked">
      <p>OAuth 地址是 HTTP，员工暂时不能授权与使用。需开启 <code>DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP</code> 或改用 HTTPS。</p>
    </div>
    <div v-if="oauth.nextRedirectUri" class="oauth-client__notice" role="alert">
      <p>平台地址已改变，更新之前员工不能授权。新的回调地址：</p>
      <div class="oauth-client__row">
        <code>{{ oauth.nextRedirectUri }}</code>
        <el-button size="small" @click="copyText(oauth.nextRedirectUri)">复制</el-button>
      </div>
      <el-button v-if="canWrite" size="small" type="primary" :loading="loading" data-action="update-oauth-redirect" @click="updateRedirect">更新回调地址</el-button>
    </div>
    <template v-if="canWrite && !dynamic">
      <form v-if="secretOpen" class="oauth-client__secret" @submit.prevent="saveSecret">
        <label for="oauth-client-secret">新的 Client Secret</label>
        <el-input id="oauth-client-secret" v-model="secret" type="password" autocomplete="new-password" />
        <div>
          <el-button size="small" type="primary" native-type="submit" :disabled="!secret.trim()" :loading="loading" data-action="save-oauth-secret">保存</el-button>
          <el-button size="small" :disabled="loading" @click="closeSecret">取消</el-button>
        </div>
      </form>
      <div v-else class="oauth-client__row">
        <el-button size="small" data-action="replace-oauth-secret" @click="openSecret">更换 Client Secret</el-button>
        <span v-if="replaced" role="status" class="oauth-client__done">已更换</span>
      </div>
    </template>
    <div v-else-if="canWrite && !oauth.nextRedirectUri">
      <el-button size="small" :loading="loading" data-action="reregister-oauth-client" @click="reregister">重新注册</el-button>
    </div>
  </div>
</template>

<style scoped>
.oauth-client { display: grid; gap: 14px; margin-top: 20px; }
.oauth-client__notice { display: grid; justify-items: start; gap: 10px; padding: 13px; border-radius: var(--radius-button); background: var(--color-warning-light); }
.oauth-client__notice p { margin: 0; color: var(--color-warning-strong); font-size: var(--font-size-badge); line-height: 1.6; }
.oauth-client__row { display: flex; align-items: center; gap: 12px; max-width: 100%; }
.oauth-client__row code { min-width: 0; overflow-wrap: anywhere; color: var(--color-text-primary); font-size: var(--font-size-badge); }
.oauth-client__secret { display: grid; gap: 10px; width: min(100%, 420px); color: var(--color-text-primary); font-size: var(--font-size-badge); }
.oauth-client__done { color: var(--color-success); font-size: var(--font-size-badge); }
</style>
