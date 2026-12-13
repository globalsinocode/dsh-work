<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { AlarmClock, ArrowRight, Bell, Clock, Document, Grid, Iphone, Menu as MenuIcon, Monitor, Setting } from '@element-plus/icons-vue'

import { useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useAuthStore } from '@/stores/auth'
import { useNotificationStore } from '@/stores/notifications'
import { canOfferAppDownload, openAdminConsole } from '@/utils/app-links'

/**
 * 窄屏底部“我的”（浏览器与钉钉相同，功能规则：B 主导航的窄屏例外）：窄屏没有网页顶栏的铃铛与头像菜单，
 * 通知、定时任务与原头像菜单的入口（含下载手机 App、打开管理后台）都在这里。各入口打开的是两种模式共用的
 * 同一页面，没有第二份实现。
 */
const authStore = useAuthStore()
const notifications = useNotificationStore()
const appShortcuts = useAppShortcutsStore()

const unread = computed(() => (notifications.unread > 99 ? '99+' : String(notifications.unread)))
const subtitle = computed(() => [authStore.user.title, authStore.user.department].filter(Boolean).join(' · '))

interface MeEntry {
  label: string
  to: string
  icon: unknown
  badge: string
  count?: string
}

const groups = computed<MeEntry[][]>(() => [
  [
    { label: '通知', to: '/c/notifications', icon: Bell, badge: notifications.unread > 0 ? unread.value : '' },
    { label: '定时任务', to: '/automations', icon: AlarmClock, badge: '' },
  ],
  [
    ...(appShortcuts.hasItems ? [{ label: '应用', to: '/apps', icon: MenuIcon, badge: '', count: String(appShortcuts.items.length) }] : []),
    { label: 'Skill 广场', to: '/skills', icon: Grid, badge: '' },
    { label: '我的文件', to: '/files', icon: Document, badge: '' },
    { label: '历史对话', to: '/history', icon: Clock, badge: '' },
  ],
  [
    { label: '用户中心', to: '/settings', icon: Setting, badge: '' },
    // 手机 App 下载页：App 和钉钉里不显示（已经在手机上用）。
    ...(canOfferAppDownload() ? [{ label: '下载手机 App', to: '/app/android', icon: Iphone, badge: '' }] : []),
  ],
])

function entryLabel(entry: { label: string; badge: string }) {
  return entry.badge ? `${entry.label}，${entry.badge} 条未读` : entry.label
}

onMounted(() => {
  void notifications.refreshUnread()
  void appShortcuts.ensureLoaded()
})
</script>

<template>
  <section class="collab-me" aria-labelledby="collab-me-title">
    <h1 id="collab-me-title" class="collab-me__sr-only">我的</h1>
    <div class="collab-me__profile">
      <span class="collab-me__avatar" aria-hidden="true">{{ authStore.user.avatarText }}</span>
      <div class="collab-me__who">
        <span class="collab-me__name">{{ authStore.user.name }}</span>
        <span v-if="subtitle" class="collab-me__meta">{{ subtitle }}</span>
      </div>
    </div>

    <nav v-for="(group, index) in groups" :key="index" class="collab-me__group" :aria-label="index === 0 ? '通知与定时任务' : index === 1 ? '常用' : '账号'">
      <RouterLink v-for="entry in group" :key="entry.to" :to="entry.to" class="collab-me__row" :aria-label="entryLabel(entry)">
        <el-icon class="collab-me__icon" aria-hidden="true"><component :is="entry.icon" /></el-icon>
        <span class="collab-me__label">{{ entry.label }}</span>
        <span v-if="entry.badge" class="collab-me__badge" aria-hidden="true">{{ entry.badge }}</span>
        <span v-else-if="entry.count" class="collab-me__count" aria-hidden="true">{{ entry.count }}</span>
        <el-icon class="collab-me__chevron" aria-hidden="true"><ArrowRight /></el-icon>
      </RouterLink>
      <button v-if="index === groups.length - 1 && authStore.canAccessAdmin" type="button" class="collab-me__row collab-me__row--button" @click="openAdminConsole()">
        <el-icon class="collab-me__icon" aria-hidden="true"><Monitor /></el-icon>
        <span class="collab-me__label">打开管理后台</span>
        <el-icon class="collab-me__chevron" aria-hidden="true"><ArrowRight /></el-icon>
      </button>
    </nav>

    <button v-if="authStore.canLogout" type="button" class="collab-me__logout" @click="authStore.logout()">退出登录</button>
  </section>
</template>

<style scoped>
.collab-me {
  display: flex;
  min-height: calc(100vh - var(--collab-chrome-height, 112px));
  min-height: calc(100dvh - var(--collab-chrome-height, 112px));
  box-sizing: border-box;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  background: var(--collab-canvas, #f7f7f5);
}

.collab-me__sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.collab-me__profile {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px 16px;
  border-radius: 16px;
  background: #fff;
}

.collab-me__avatar {
  display: grid;
  width: 52px;
  height: 52px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 14px;
  color: #124d3f;
  background: #bcebdc;
  font-size: var(--dsh-font-size-header);
  font-weight: 700;
}

.collab-me__who { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.collab-me__name { color: var(--dsh-color-ink); font-size: var(--dsh-font-size-section); font-weight: 700; }
.collab-me__meta { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }

.collab-me__group {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 16px;
  background: #fff;
}

.collab-me__row {
  display: flex;
  min-height: 52px;
  align-items: center;
  gap: 12px;
  padding: 0 16px;
  color: var(--dsh-color-ink);
  text-decoration: none;
}

.collab-me__row + .collab-me__row { border-top: 1px solid #f0f0ee; }
.collab-me__row--button {
  width: 100%;
  border-right: 0;
  border-bottom: 0;
  border-left: 0;
  background: #fff;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.collab-me__row--button:first-child { border-top: 0; }
.collab-me__row:active { background: #f4f4f2; }
.collab-me__icon { font-size: var(--dsh-font-size-header); }
.collab-me__label { flex: 1; font-size: var(--dsh-font-size-subheading); }

.collab-me__badge {
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  box-sizing: border-box;
  border-radius: 10px;
  color: #fff;
  background: var(--el-color-danger);
  font-size: var(--dsh-font-size-badge);
  font-weight: 700;
  line-height: 20px;
  text-align: center;
}

.collab-me__count {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-me__chevron { color: #8a8e8a; font-size: var(--dsh-font-size-body); }

.collab-me__logout {
  min-height: 52px;
  border: 0;
  border-radius: 16px;
  color: #b42c2c;
  background: #fff;
  font-size: var(--dsh-font-size-subheading);
  cursor: pointer;
}

.collab-me__row:focus-visible,
.collab-me__logout:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}
</style>
