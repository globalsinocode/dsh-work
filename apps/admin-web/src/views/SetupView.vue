<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { AppLogo } from '@dsh-work/ui-core'

/**
 * 浏览器初始化首位管理员：凭 ./install.sh 打印的一次性链接进入，两步：运行环境、创建管理员。
 * 初始化码在 URL 片段里，读取后立即从地址栏清除，只在请求正文中发送。
 */
interface SetupEnvironment {
  database: { status: string; version?: string }
  dsh: { status: string; version?: string; commit?: string }
  executionContainer: { status: string }
  disk: { status: string; freeBytes?: number }
  credentialKey: { status: string }
}
type Stage = 'loading' | 'invalid' | 'closed' | 'failed' | 'environment' | 'admin' | 'done'

const stage = ref<Stage>('loading')
const failure = ref('')
const environment = ref<SetupEnvironment | null>(null)
const checking = ref(false)
const saving = ref(false)
const formError = ref('')
const form = reactive({ username: '', name: '', password: '', confirmation: '' })
const created = ref('')
let code = ''
let destination = '/model-governance'

const step = computed(() => stage.value === 'environment' ? 0 : stage.value === 'admin' ? 1 : 2)
const wizard = computed(() => ['environment', 'admin', 'done'].includes(stage.value))
const dshReady = computed(() => environment.value?.dsh.status === 'available')

const rows = computed(() => {
  const value = environment.value
  if (!value) return []
  const gib = value.disk.freeBytes === undefined ? '' : `${(value.disk.freeBytes / 1024 ** 3).toFixed(1)} GiB 可用`
  return [
    { name: '数据库', ok: value.database.status === 'available', text: value.database.status === 'available' ? `PostgreSQL ${value.database.version ?? ''}`.trim() : '无法连接' },
    { name: 'DSH', ok: dshReady.value, text: dshReady.value ? `${value.dsh.version} · ${value.dsh.commit?.slice(0, 7)}` : '不可用' },
    { name: '执行容器', ok: value.executionContainer.status === 'available', text: value.executionContainer.status === 'available' ? '可用' : '不可用' },
    { name: '磁盘', ok: value.disk.status === 'available', text: value.disk.status === 'low' ? `${gib}，空间不足` : gib || '无法读取' },
    { name: '密钥加密', ok: value.credentialKey.status === 'configured', text: value.credentialKey.status === 'configured' ? '已就绪' : '未配置' },
  ]
})

async function post(path: string, body: Record<string, unknown>) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => ({})) as Record<string, unknown> & { error?: { code?: string; message?: string } }
  return { status: response.status, result }
}

/** 初始化码无效或平台已初始化时转到对应状态页；返回是否已处理。 */
function handleGate(status: number) {
  if (status === 401) stage.value = 'invalid'
  else if (status === 409) stage.value = 'closed'
  else return false
  return true
}

async function loadEnvironment() {
  checking.value = true
  try {
    const { status, result } = await post('/auth/setup/environment', { code })
    if (handleGate(status)) return
    if (status !== 200) throw new Error(result.error?.message ?? '暂时无法读取运行环境，请重试')
    environment.value = result as unknown as SetupEnvironment
    if (stage.value === 'loading' || stage.value === 'failed') stage.value = 'environment'
  } catch (cause) {
    failure.value = cause instanceof Error ? cause.message : '暂时无法读取运行环境，请重试'
    stage.value = 'failed'
  } finally {
    checking.value = false
  }
}

async function createAdmin() {
  formError.value = ''
  const length = [...form.password].length
  if (length < 8 || length > 64) { formError.value = '密码需为 8–64 个字符'; return }
  if (form.password !== form.confirmation) { formError.value = '两次输入的密码不一致'; return }
  saving.value = true
  try {
    const { status, result } = await post('/auth/setup/admin', { code, username: form.username, name: form.name, password: form.password })
    if (handleGate(status)) return
    if (status !== 200) throw new Error(result.error?.message ?? '创建失败，请重试')
    destination = typeof result.location === 'string' ? result.location : destination
    created.value = `${form.name.trim()}（${form.username.trim()}）`
    stage.value = 'done'
  } catch (cause) {
    formError.value = cause instanceof Error ? cause.message : '创建失败，请重试'
  } finally {
    form.password = ''
    form.confirmation = ''
    saving.value = false
  }
}

function enter() {
  const target = new URL(destination, window.location.origin)
  // 整页跳转：管理端按新签发的会话重新加载身份。
  window.location.assign(target.origin === window.location.origin ? target.toString() : '/model-governance')
}

onMounted(() => {
  code = new URLSearchParams(window.location.hash.slice(1)).get('code') ?? ''
  if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname)
  if (!code) { stage.value = 'invalid'; return }
  void loadEnvironment()
})
</script>

<template>
  <main class="setup-page">
    <div class="setup-layout">
      <header class="setup-header">
        <AppLogo dark />
        <h2 v-if="wizard" class="setup-title">平台初始化</h2>
        <el-steps v-if="wizard" :active="step" finish-status="success" class="setup-steps">
          <el-step title="运行环境" />
          <el-step title="创建管理员" />
        </el-steps>
      </header>

      <section v-loading="stage === 'loading'" class="setup-card" :aria-busy="stage === 'loading' || checking || saving">
        <template v-if="stage === 'invalid'">
          <div class="setup-state">
            <h3>初始化链接无效或已过期</h3>
            <p>在服务器上重新运行 <code>./install.sh</code>，使用终端打印的新链接。</p>
          </div>
        </template>

        <template v-else-if="stage === 'closed'">
          <div class="setup-state">
            <h3>平台已完成初始化</h3>
            <p>请使用管理员账号登录。</p>
            <el-button type="primary" tag="a" href="/login">去登录</el-button>
          </div>
        </template>

        <template v-else-if="stage === 'failed'">
          <div class="setup-state">
            <el-alert :title="failure" type="error" :closable="false" show-icon />
            <el-button :loading="checking" @click="loadEnvironment">重试</el-button>
          </div>
        </template>

        <template v-else-if="stage === 'environment'">
          <div class="setup-body">
            <h3>运行环境</h3>
            <ul class="setup-env" aria-label="运行环境">
              <li v-for="row in rows" :key="row.name" :class="{ bad: !row.ok }">
                <span class="setup-mark" :aria-label="row.ok ? '正常' : '异常'">{{ row.ok ? '✓' : '✕' }}</span>
                <span class="setup-env-name">{{ row.name }}</span>
                <span class="setup-env-value">{{ row.text }}</span>
              </li>
            </ul>
            <el-alert v-if="!dshReady" type="error" :closable="false" show-icon title="DSH 不可用，Agent 无法运行。在服务器上运行 pnpm dev:doctor 查看原因，处理后重新检测。" />
          </div>
          <footer class="setup-actions">
            <el-button :loading="checking" @click="loadEnvironment">重新检测</el-button>
            <el-button type="primary" :disabled="!dshReady || checking" @click="stage = 'admin'">下一步</el-button>
          </footer>
        </template>

        <template v-else-if="stage === 'admin'">
          <el-form label-position="top" class="setup-body" @submit.prevent="createAdmin">
            <h3>创建管理员</h3>
            <div class="setup-grid">
              <el-form-item label="登录账号" for="setup-username">
                <el-input id="setup-username" v-model="form.username" placeholder="手机号或邮箱" autocomplete="username" autocapitalize="none" :maxlength="254" :disabled="saving" />
              </el-form-item>
              <el-form-item label="用户名" for="setup-name">
                <el-input id="setup-name" v-model="form.name" :maxlength="80" :disabled="saving" />
              </el-form-item>
              <el-form-item label="密码" for="setup-password">
                <el-input id="setup-password" v-model="form.password" type="password" show-password placeholder="8–64 个字符" autocomplete="new-password" :maxlength="64" :disabled="saving" />
              </el-form-item>
              <el-form-item label="确认密码" for="setup-confirmation">
                <el-input id="setup-confirmation" v-model="form.confirmation" type="password" show-password autocomplete="new-password" :maxlength="64" :disabled="saving" />
              </el-form-item>
            </div>
            <el-alert v-if="formError" :title="formError" type="error" :closable="false" show-icon role="alert" />
            <footer class="setup-actions split">
              <el-button :disabled="saving" @click="stage = 'environment'">上一步</el-button>
              <el-button type="primary" native-type="submit" :loading="saving" :disabled="!form.username.trim() || !form.name.trim() || !form.password || !form.confirmation">创建管理员</el-button>
            </footer>
          </el-form>
        </template>

        <template v-else-if="stage === 'done'">
          <div class="setup-state done">
            <span class="setup-done-mark" aria-hidden="true">✓</span>
            <h3>管理员已创建</h3>
            <p>{{ created }}</p>
            <div class="setup-notice" role="note">备份数据库时，请同时备份服务器上的 <code>.env</code> 文件。缺少它，之后保存的模型、知识库和钉钉密钥将无法恢复。</div>
            <el-button type="primary" @click="enter">前往模型治理</el-button>
          </div>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
:global(body:has(.setup-page)) { min-width: 320px; }
.setup-page { min-height: 100vh; min-height: 100dvh; padding: 32px 24px 48px; background: var(--dsh-color-canvas); }
.setup-layout { max-width: 880px; margin: 0 auto; display: grid; gap: 24px; }
.setup-header { display: grid; gap: 24px; }
.setup-title { margin: 0; font-size: var(--dsh-font-size-page-title); font-weight: 650; letter-spacing: -.02em; color: var(--dsh-color-ink); }
.setup-steps { padding: 18px 24px; background: var(--dsh-color-panel); border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-lg); }
.setup-card { min-height: 200px; background: var(--dsh-color-panel); border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-lg); box-shadow: var(--dsh-shadow-panel); overflow: hidden; }
.setup-body { display: grid; gap: 20px; padding: 32px 36px; }
h3 { margin: 0; font-size: var(--dsh-font-size-heading); font-weight: 650; color: var(--dsh-color-ink); }
.setup-env { margin: 0; padding: 0; list-style: none; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-md); overflow: hidden; }
.setup-env li { display: flex; align-items: center; gap: 14px; padding: 14px 18px; }
.setup-env li + li { border-top: 1px solid var(--dsh-color-border); }
.setup-env li.bad { background: var(--dsh-color-danger-soft); }
.setup-mark { width: 22px; height: 22px; display: grid; place-items: center; flex: none; border-radius: 50%; font-size: var(--dsh-font-size-badge); font-weight: 700; background: var(--dsh-color-success-soft); color: var(--dsh-color-success); }
.bad .setup-mark { background: var(--dsh-color-panel); color: var(--dsh-color-danger); }
.setup-env-name { flex: 1; font-weight: 500; color: var(--dsh-color-ink); }
.setup-env-value { color: var(--dsh-color-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: var(--dsh-font-size-caption); }
.setup-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 24px; }
.setup-grid :deep(.el-input__wrapper) { min-height: 44px; }
.setup-actions { display: flex; justify-content: flex-end; gap: 12px; padding: 16px 36px; border-top: 1px solid var(--dsh-color-border); background: var(--dsh-color-canvas); }
.setup-body .setup-actions { margin: 4px -36px -32px; }
.setup-actions.split { justify-content: space-between; }
.setup-state { display: grid; gap: 16px; justify-items: start; padding: 40px 36px; }
.setup-state p { margin: 0; line-height: 1.7; color: var(--dsh-color-muted); }
.setup-state.done { justify-items: center; text-align: center; }
.setup-done-mark { width: 56px; height: 56px; display: grid; place-items: center; border-radius: 50%; background: var(--dsh-color-success-soft); color: var(--dsh-color-success); font-size: var(--dsh-font-size-page-title); font-weight: 700; }
.setup-notice { max-width: 640px; padding: 14px 16px; border-radius: var(--dsh-radius-md); background: var(--dsh-color-warning-soft); color: var(--dsh-color-ink); line-height: 1.7; text-align: left; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
@media (max-width: 640px) { .setup-grid { grid-template-columns: 1fr; } .setup-body, .setup-state { padding: 24px; } .setup-actions { padding: 16px 24px; } .setup-body .setup-actions { margin: 4px -24px -24px; } }
</style>
