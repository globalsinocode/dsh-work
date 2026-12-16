<script setup lang="ts">
import { ref, watch } from 'vue'

import { workbenchApi } from '@/api/client'
import McpOAuthDialog from '@/components/McpOAuthDialog.vue'
import type { McpUserConnection } from '@/types/domain'

/**
 * 授权窗口（MCP 员工个人授权方案 5.2）：用户中心“已连接的应用”与回答下方的“去授权”共用。
 * 员工 OAuth 的应用在新标签页授权（UA14），见 McpOAuthDialog。
 * 服务端先校验 Token（UA11），无效或连不上都不保存；Token 只在本窗口内存中，关闭即清空。
 */
const props = defineProps<{ connection: McpUserConnection | null }>()
const visible = defineModel<boolean>({ required: true })
const emit = defineEmits<{ saved: [connections: McpUserConnection[]] }>()

const token = ref('')
const error = ref('')
const saving = ref(false)

watch(visible, () => {
  token.value = ''
  error.value = ''
})

async function save() {
  const connection = props.connection
  if (!connection || saving.value || !token.value.trim()) return
  saving.value = true
  error.value = ''
  try {
    const connections = await workbenchApi.saveMcpConnection(connection.connectorId, token.value.trim())
    visible.value = false
    emit('saved', connections)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '授权失败，请稍后重试'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <McpOAuthDialog v-if="connection?.authType === 'user_oauth'" v-model="visible" :connection="connection" @saved="emit('saved', $event)" />
  <el-dialog
    v-else
    v-model="visible"
    :title="connection ? `${connection.status === 'active' ? '更换 Token：' : '授权 '}${connection.name}` : ''"
    width="min(480px, calc(100vw - 32px))"
    append-to-body
    :close-on-click-modal="false"
    :close-on-press-escape="!saving"
    :show-close="!saving"
  >
    <form v-if="connection" class="mcp-authorize" @submit.prevent="save">
      <p v-if="connection.tokenInstructions" class="mcp-authorize__instructions">{{ connection.tokenInstructions }}</p>
      <div>
        <el-input
          v-model="token"
          type="password"
          autocomplete="new-password"
          :placeholder="`粘贴你在 ${connection.name} 创建的 Token`"
          aria-label="Token"
          :disabled="saving"
          @input="error = ''"
        />
        <p v-if="error" class="mcp-authorize__error" role="alert">{{ error }}</p>
      </div>
      <p v-if="connection.agents.length" class="mcp-authorize__note">授权后，{{ connection.agents.join('、') }} 能以你的身份做你在 {{ connection.name }} 中能做的事。</p>
    </form>
    <template #footer>
      <el-button :disabled="saving" @click="visible = false">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!token.trim()" @click="save">{{ saving ? '校验中…' : connection?.status === 'active' ? '更换' : '授权' }}</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.mcp-authorize { display: grid; gap: 14px; color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); line-height: 1.7; }
.mcp-authorize p { margin: 0; overflow-wrap: anywhere; }
.mcp-authorize__instructions { white-space: pre-line; }
.mcp-authorize .mcp-authorize__error { margin-top: 6px; color: var(--dsh-color-danger); }
.mcp-authorize__note { color: var(--dsh-color-muted); }
</style>
