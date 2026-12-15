<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { adminApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import type { SpeechAdminSettings, SpeechAdminUpdate, SpeechUsageSummary } from '@/types/domain'

/** 模型治理 → 语音识别（语音输入方案 4.2）：服务商、上游地址与 API Key 只限平台管理员；单次最长时长属“平台配置”。 */
const props = defineProps<{ settings: SpeechAdminSettings | null; usage: SpeechUsageSummary | null; error?: string }>()
const emit = defineEmits<{ saved: [settings: SpeechAdminSettings] }>()

const authStore = useAuthStore()
const canEdit = computed(() => authStore.canWrite('model'))
const canEditConnection = computed(() => canEdit.value && authStore.platformAdmin)
const canEditDuration = computed(() => canEdit.value && authStore.canWrite('config'))
const saving = ref(false)
const form = reactive({ enabled: true, provider: 'dashscope', model: '', wsUrl: '', apiKey: '', editingKey: false, maxDuration: 60 })

function reset(value: SpeechAdminSettings | null) {
  if (!value) return
  Object.assign(form, {
    enabled: value.enabled, provider: value.provider, model: value.model, wsUrl: value.wsUrl,
    apiKey: '', editingKey: !value.credentialSource, maxDuration: value.maxDuration.value,
  })
}
watch(() => props.settings, reset, { immediate: true })

const SPEECH_WS_PATH = '/api-ws/v1/inference'
const pathValid = computed(() => {
  try {
    return new URL(form.wsUrl.trim()).pathname === SPEECH_WS_PATH
  } catch {
    return true
  }
})
const addressChanged = computed(() => Boolean(props.settings?.credentialSource) && form.wsUrl.trim() !== props.settings?.wsUrl)
watch(addressChanged, changed => { if (changed) form.editingKey = true })

function formatSeconds(seconds: number) {
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)} 分钟`
  return `${(seconds / 3600).toFixed(1)} 小时`
}

async function save() {
  const current = props.settings
  if (!current) return
  const input: SpeechAdminUpdate = {}
  if (form.enabled !== current.enabled) input.enabled = form.enabled
  if (form.model !== current.model) input.model = form.model
  if (canEditConnection.value) {
    if (form.provider !== current.provider) input.provider = form.provider
    if (form.wsUrl.trim() !== current.wsUrl) input.wsUrl = form.wsUrl.trim()
    if (form.editingKey && form.apiKey.trim()) input.apiKey = form.apiKey.trim()
  }
  if (canEditDuration.value && form.maxDuration !== current.maxDuration.value) {
    input.maxDuration = { value: form.maxDuration, revision: current.maxDuration.revision }
  }
  if (Object.keys(input).length === 0) {
    ElMessage.info('没有需要保存的修改')
    return
  }
  saving.value = true
  try {
    const saved = await adminApi.updateSpeechSettings(input)
    ElMessage.success('语音识别设置已保存')
    emit('saved', saved)
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="speech-settings">
    <el-alert v-if="error" class="speech-settings__error" type="error" :closable="false" show-icon :title="error" />
    <el-form label-position="top" class="speech-settings__form" :disabled="!canEdit || !settings" @submit.prevent="save">
      <el-form-item>
        <div class="speech-settings__switch">
          <el-switch v-model="form.enabled" aria-label="启用员工端语音输入" />
          <div>
            <strong>启用员工端语音输入</strong>
            <span class="speech-settings__hint">语音音频实时发往云端识别服务，不经数据防护遮盖</span>
          </div>
        </div>
      </el-form-item>
      <div class="speech-settings__grid">
        <el-form-item label="服务商">
          <el-select v-model="form.provider" :disabled="!canEditConnection" aria-label="服务商">
            <el-option label="阿里云百炼" value="dashscope" />
          </el-select>
        </el-form-item>
        <el-form-item label="识别模型">
          <el-select v-model="form.model" aria-label="识别模型">
            <el-option v-for="model in settings?.models ?? []" :key="model" :label="model" :value="model" />
          </el-select>
        </el-form-item>
      </div>
      <el-form-item label="上游地址">
        <el-input v-model="form.wsUrl" :disabled="!canEditConnection" aria-label="上游地址" />
        <span v-if="!pathValid" class="speech-settings__hint speech-settings__hint--warn">路径须为 {{ SPEECH_WS_PATH }}</span>
        <span v-if="addressChanged" class="speech-settings__hint speech-settings__hint--warn">更换地址须重新填写 API Key</span>
      </el-form-item>
      <div class="speech-settings__grid">
        <el-form-item label="API Key">
          <el-input v-if="form.editingKey" v-model="form.apiKey" type="password" show-password autocomplete="new-password"
            :disabled="!canEditConnection" placeholder="粘贴百炼 API Key" aria-label="API Key" />
          <div v-else class="speech-settings__key">
            <code>•••• {{ settings?.credentialHint ?? '????' }}</code>
            <el-button v-if="canEditConnection" size="small" @click="form.editingKey = true">更换</el-button>
          </div>
        </el-form-item>
        <el-form-item label="单次最长时长（秒）">
          <el-input-number v-model="form.maxDuration" :min="settings?.maxDuration.min ?? 10" :max="settings?.maxDuration.max ?? 120"
            :step="5" :disabled="!canEditDuration" controls-position="right" aria-label="单次最长时长" />
        </el-form-item>
      </div>
      <div v-if="canEdit" class="speech-settings__actions">
        <el-button type="primary" :loading="saving" native-type="submit">保存</el-button>
      </div>
    </el-form>

    <dl class="speech-settings__usage" aria-label="语音用量">
      <div><dt>调用次数</dt><dd>{{ usage?.calls ?? 0 }}</dd></div>
      <div><dt>累计时长</dt><dd>{{ formatSeconds(usage?.audioSeconds ?? 0) }}</dd></div>
      <div><dt>失败率</dt><dd>{{ ((usage?.failureRate ?? 0) * 100).toFixed(1) }}%</dd></div>
    </dl>
  </div>
</template>

<style scoped>
.speech-settings { display: flex; flex-wrap: wrap; gap: 24px; align-items: flex-start; padding: var(--spacing-card); }
.speech-settings__error { flex: 1 1 100%; }
.speech-settings__form { display: flex; flex: 2 1 420px; flex-direction: column; gap: 4px; max-width: 640px; }
.speech-settings__form :deep(.el-form-item__content) { flex-direction: column; align-items: flex-start; gap: 4px; }
.speech-settings__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 16px; }
.speech-settings__grid :deep(.el-select), .speech-settings__grid :deep(.el-input-number) { width: 100%; }
.speech-settings__switch { display: flex; align-items: center; gap: 12px; }
.speech-settings__switch div { display: flex; flex-direction: column; gap: 2px; }
.speech-settings__hint { color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.speech-settings__hint--warn { color: var(--el-color-warning); }
.speech-settings__key { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.speech-settings__key code { padding: 4px 10px; border-radius: 6px; background: var(--color-bg-subtle); }
.speech-settings__actions { display: flex; gap: 8px; margin: 8px 0; }
.speech-settings__usage { display: flex; flex: 1 1 220px; flex-direction: column; margin: 0; padding: var(--spacing-card); border: 1px solid var(--color-border); border-radius: var(--radius-card); }
.speech-settings__usage div { display: flex; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 1px solid var(--color-border); }
.speech-settings__usage div:first-child { border-top: 0; }
.speech-settings__usage dt { color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.speech-settings__usage dd { margin: 0; font-weight: 600; }
</style>
