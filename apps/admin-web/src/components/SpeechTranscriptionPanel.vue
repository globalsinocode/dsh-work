<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { adminApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import type { SpeechTranscriptionAdmin } from '@/types/domain'

/** 模型 → 语音转写（功能规则第 2.5 节）：管理端保存 OpenAI 兼容 ASR 配置与加密 Key。 */
const auth = useAuthStore()
const loading = ref(false)
const saving = ref(false)
const checking = ref(false)
const error = ref('')
const settings = ref<SpeechTranscriptionAdmin | null>(null)
const form = reactive({
  displayName: '', baseUrl: '', model: '', apiKey: '', enabled: false,
  approvedHost: '', dataRegion: '', retentionPolicy: '', trainingUse: '', subprocessors: '', zeroRetentionVerified: false, approvalRef: '',
})
const canWrite = computed(() => auth.canWrite('model'))

function apply(value: SpeechTranscriptionAdmin) {
  settings.value = value
  form.displayName = value.displayName
  form.baseUrl = value.baseUrl ?? ''
  form.model = value.model ?? ''
  form.enabled = value.enabled
  form.approvedHost = value.approvedHost ?? ''
  form.dataRegion = value.dataRegion ?? ''
  form.retentionPolicy = value.retentionPolicy ?? ''
  form.trainingUse = value.trainingUse ?? ''
  form.subprocessors = value.subprocessors ?? ''
  form.zeroRetentionVerified = value.zeroRetentionVerified
  form.approvalRef = value.approvalRef ?? ''
  form.apiKey = ''
}

async function load() {
  loading.value = true
  error.value = ''
  try { apply(await adminApi.getSpeechTranscription()) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '语音转写配置读取失败' }
  finally { loading.value = false }
}

async function save() {
  if (!canWrite.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    apply(await adminApi.saveSpeechTranscription({
      displayName: form.displayName.trim() || undefined,
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      enabled: form.enabled,
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      approvedHost: form.approvedHost.trim() || undefined,
      dataRegion: form.dataRegion.trim() || undefined,
      retentionPolicy: form.retentionPolicy.trim() || undefined,
      trainingUse: form.trainingUse.trim() || undefined,
      subprocessors: form.subprocessors.trim() || undefined,
      zeroRetentionVerified: form.zeroRetentionVerified,
      approvalRef: form.approvalRef.trim() || undefined,
    }))
    ElMessage.success('语音转写配置已保存，员工端立即生效')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '语音转写配置保存失败'
  } finally { saving.value = false }
}

async function check() {
  if (!canWrite.value || checking.value) return
  checking.value = true
  error.value = ''
  try {
    apply(await adminApi.checkSpeechTranscription())
    ElMessage.success('配置检查完成')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '配置检查失败'
  } finally { checking.value = false }
}

onMounted(load)
</script>

<template>
  <section v-loading="loading" class="speech-panel" aria-label="语音转写配置">
    <header class="speech-panel__header">
      <div>
        <h3>语音转写</h3>
        <p>员工录音只上传到这里配置的 OpenAI 兼容 ASR；音频不落库，转写文字回填输入框后由员工确认发送。</p>
      </div>
      <el-tag :type="settings?.enabled ? 'success' : 'info'" effect="plain">{{ settings?.enabled ? '已启用' : '未启用' }}</el-tag>
    </header>

    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
    <el-alert v-if="settings && !settings.configured" title="尚未配置。保存地址、模型、API Key 与供应商策略后，必须通过真实连通检查才能启用员工端语音。" type="warning" :closable="false" show-icon />
    <el-alert v-else-if="settings?.enabled && settings.lastCheckOk !== true" title="配置尚未通过真实连通检查，员工端语音保持不可用。保存任何连接或策略变更后都需重新检查。" type="warning" :closable="false" show-icon />

    <div class="speech-panel__grid">
      <label>显示名称<el-input v-model="form.displayName" maxlength="60" placeholder="例如：企业语音转写" /></label>
      <label>服务地址<el-input v-model="form.baseUrl" placeholder="https://asr.example.com/v1" /></label>
      <label>模型<el-input v-model="form.model" placeholder="例如：whisper-1" /></label>
      <label>
        API Key
        <el-input v-model="form.apiKey" type="password" show-password autocomplete="new-password"
          :placeholder="settings?.credentialHint ? `已保存 ••••${settings.credentialHint}，留空不修改` : '填写后加密保存'" />
      </label>
      <label>批准主机<el-input v-model="form.approvedHost" placeholder="必须与服务地址主机精确一致；留空自动使用" /></label>
      <label>数据地域<el-input v-model="form.dataRegion" placeholder="例如：cn" /></label>
      <label>留存策略<el-input v-model="form.retentionPolicy" placeholder="例如：zero / 30d" /></label>
      <label>训练用途<el-input v-model="form.trainingUse" placeholder="例如：no" /></label>
      <label>子处理方<el-input v-model="form.subprocessors" placeholder="列出供应商及子处理方；无则填写“无”" /></label>
      <label>批准引用<el-input v-model="form.approvalRef" placeholder="DPA 或审批编号" /></label>
      <label class="speech-panel__switch">已验证 zero-retention 证据<el-switch v-model="form.zeroRetentionVerified" :disabled="!canWrite" /></label>
      <label class="speech-panel__switch">启用<el-switch v-model="form.enabled" :disabled="!canWrite" /></label>
    </div>

    <div class="speech-panel__status">
      <span>凭据：{{ settings?.credentialReadable ? '可读取' : '未配置或不可读取' }}</span>
      <span v-if="settings?.lastCheckAt">最近真实连通检查：{{ new Date(settings.lastCheckAt).toLocaleString() }} · {{ settings.lastCheckOk ? '通过' : settings.lastCheckReason ?? '未通过' }}</span>
      <span v-else>尚未检查</span>
    </div>

    <footer class="speech-panel__actions">
      <el-button :disabled="checking || !settings?.configured" :loading="checking" @click="check">检查配置</el-button>
      <el-button type="primary" :disabled="!canWrite" :loading="saving" @click="save">保存配置</el-button>
    </footer>
  </section>
</template>

<style scoped>
.speech-panel { display: flex; flex-direction: column; gap: var(--spacing-card); padding: var(--spacing-section); }
.speech-panel__header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--spacing-card); }
.speech-panel__header h3 { margin: 0 0 4px; font-size: var(--font-size-section); }
.speech-panel__header p { margin: 0; color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.speech-panel__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--spacing-card); }
.speech-panel__grid label { display: flex; flex-direction: column; gap: 6px; color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.speech-panel__switch { align-items: flex-start; }
.speech-panel__status { display: flex; flex-wrap: wrap; gap: var(--spacing-card); color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.speech-panel__actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 900px) { .speech-panel__grid { grid-template-columns: 1fr; } }
</style>
