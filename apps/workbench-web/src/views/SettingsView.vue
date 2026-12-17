<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { workbenchApi } from '@/api/client'
import PageHeader from '@/components/PageHeader.vue'
import DingTalkSettingsSection from '@/components/DingTalkSettingsSection.vue'
import McpConnectionsSection from '@/components/McpConnectionsSection.vue'
import { Lock, User } from '@element-plus/icons-vue'

import { roleLabels, useAuthStore } from '@/stores/auth'

const authStore = useAuthStore()
const policy = ref('')
const policyError = ref('')
async function loadPolicy() {
  try { policy.value = (await workbenchApi.getContentPolicy()).notice; policyError.value = '' }
  catch { policyError.value = '暂时无法加载内容保留规则，请重试。' }
}
onMounted(() => { void loadPolicy() })
</script>

<template>
  <PageHeader title="用户中心" />
  <div class="page-container settings-page">

    <div class="settings-layout">
      <section class="panel settings-section">
        <div class="settings-section__heading">
          <span><el-icon><User /></el-icon></span>
          <h2>企业身份</h2>
          <el-button v-if="authStore.identityProvider === 'local-password' && !authStore.inAndroidApp" class="settings-section__action" tag="a" href="/change-password" type="primary" link>修改密码</el-button>
        </div>
        <dl class="identity-grid">
          <div><dt>姓名</dt><dd>{{ authStore.user.name }}</dd></div>
          <div v-if="authStore.loginAccount"><dt>登录账号</dt><dd class="mono">{{ authStore.loginAccount }}</dd></div>
          <div><dt>部门</dt><dd>{{ authStore.user.department }}</dd></div>
          <div><dt>角色</dt><dd>{{ roleLabels[authStore.user.role] }}</dd></div>
        </dl>
      </section>

      <McpConnectionsSection />

      <DingTalkSettingsSection v-if="!authStore.inAndroidApp" />

      <section class="panel settings-section retention-notice">
        <div class="settings-section__heading">
          <span><el-icon><Lock /></el-icon></span>
          <h2>内容保留</h2>
        </div>
        <div class="retention-notice__body">
          <p v-if="policy">{{ policy }}</p>
          <p v-if="policyError" role="alert">{{ policyError }} <el-button link type="primary" @click="loadPolicy">重试</el-button></p>
          <p>个人内容默认只有本人可见；企业审计、运维和备份按公司规则执行。</p>
        </div>
      </section>

    </div>
  </div>
</template>

<style scoped>
.retention-notice { margin-top: 20px; }
.retention-notice__body { padding: 6px 18px 10px; }
.retention-notice__body p { margin: 10px 0; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); line-height: 1.7; }
.settings-section__action { margin-left: auto; }
.settings-layout {
  display: block;
}

.settings-section {
  overflow: hidden;
}

.settings-section__heading {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 16px 18px;
  border-bottom: 1px solid var(--dsh-color-border);
}

.settings-section__heading > span {
  display: grid;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 9px;
  color: #315dc4;
  background: #edf3ff;
}

.settings-section__heading h2 {
  margin: 0;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-body);
}


.identity-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 0 24px;
  margin: 0;
  padding: 10px 18px 17px;
}

.identity-grid div {
  padding: 11px 0;
  border-bottom: 1px solid #eef0f4;
}

.identity-grid dt {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.identity-grid dd {
  margin: 5px 0 0;
  color: #344054;
  font-size: var(--dsh-font-size-caption);
  font-weight: 590;
}

</style>
