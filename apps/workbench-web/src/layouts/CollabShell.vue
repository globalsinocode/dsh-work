<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  AlarmClock,
  ChatDotRound,
  Clock,
  Collection,
  Document,
  Grid,
  Iphone,
  Monitor,
  Notebook,
  Setting,
  SwitchButton,
  User,
  UserFilled,
} from '@element-plus/icons-vue'

import { AppLogo } from '@dsh-work/ui-core'
import DingTalkFlashBanner from '@/components/DingTalkFlashBanner.vue'
import ModeSwitchMenu from '@/components/ModeSwitchMenu.vue'
import NotificationCenter from '@/components/NotificationCenter.vue'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { useWorkbenchBootstrap } from '@/composables/useWorkbenchBootstrap'
import { isAndroidAppContainer } from '@/container/android'
import { isDingTalkContainer } from '@/container/dingtalk'
import { roleLabels, useAuthStore } from '@/stores/auth'
import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useNotificationStore } from '@/stores/notifications'

/** 协作模式壳层（项目空间方案 12.3）：窄图标栏（只显示图标）+ 主内容；窄屏改为底部标签栏。 */
const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const conversations = useCollabConversationStore()

const knowledge = useKnowledgeStore()
const notifications = useNotificationStore()
const inDingTalk = isDingTalkContainer()
// 窄屏底部标签栏已显示入口名称，不再弹悬停提示（触屏点按后提示会停留在标签上）。
const narrow = useMediaQuery('(max-width: 820px)')

/**
 * 钉钉容器内窄屏复用钉钉导航栏（功能规则：B 主导航的钉钉例外）：不显示网页顶栏，底部四个标签——
 * 对话、通讯录（AI 同事与群组，页内切换）、知识库、我的；铃铛与头像菜单的入口收进“我的”。
 */
const dingTalkNav = computed(() => inDingTalk && narrow.value)

interface NavItem { label: string; path: string; icon: unknown; match?: string[] }
// B 协作模式主导航（WK12）：知识库排在群组之后；企业知识库未启用或本人不能查看时不显示。
const navigation = computed<NavItem[]>(() => dingTalkNav.value
  ? [
      { label: '对话', path: '/c/chats', icon: ChatDotRound },
      { label: '通讯录', path: '/c/agents', icon: UserFilled, match: ['/c/agents', '/c/groups'] },
      ...(knowledge.enabled ? [{ label: '知识库', path: '/knowledge', icon: Notebook }] : []),
      { label: '我的', path: '/c/me', icon: User },
    ]
  : [
      { label: '对话', path: '/c/chats', icon: ChatDotRound },
      { label: 'AI 同事', path: '/c/agents', icon: UserFilled },
      { label: '群组', path: '/c/groups', icon: Collection },
      ...(knowledge.enabled ? [{ label: '知识库', path: '/knowledge', icon: Notebook }] : []),
      { label: '定时任务', path: '/automations', icon: AlarmClock },
    ])

/** “对话”入口的 @ 提醒圆点（D38）。 */
function mentionDot(path: string) {
  return path === '/c/chats' && conversations.hasMention
}

/** 钉钉“我的”标签上的未读通知数（没有网页顶栏的铃铛时由它提示）。 */
function unreadBadge(path: string) {
  if (path !== '/c/me' || notifications.unread <= 0) return ''
  return notifications.unread > 99 ? '99+' : String(notifications.unread)
}

function itemLabel(item: NavItem) {
  if (mentionDot(item.path)) return `${item.label}，有人@我`
  const badge = unreadBadge(item.path)
  return badge ? `${item.label}，${badge} 条未读通知` : item.label
}

function matches(path: string) {
  return route.path === path || route.path.startsWith(`${path}/`)
}

function isActive(item: NavItem) {
  return (item.match ?? [item.path]).some(matches)
}

/** 钉钉内从“我的”进入的页面：不显示底部标签栏，用钉钉返回键回到“我的”。 */
const meSubpages = ['/c/notifications', '/automations', '/skills', '/files', '/history', '/settings']

/**
 * 窄屏进入单聊或群聊（含群内任务、执行详情）时整页显示对话（钉钉内 H5 体验）：隐藏顶栏与底部标签栏，
 * 由页内返回回到列表。只用样式隐藏，铃铛等组件保持挂载；宽屏不受影响。
 */
const chatPage = computed(() => route.matched.some(record => record.name === 'collab-agent-chat' || record.name === 'collab-group-chat'))

/**
 * 是否有应用内的上一页（vue-router 在 history.state.back 记录）。钉钉内直接打开链接（如贴在钉钉会话里的群聊链接）
 * 时没有上一页，钉钉返回键会直接关闭页面：这时对话页保留页内返回，“我的”的子页保留底部标签栏。
 */
const hasInAppBack = computed(() => {
  void route.fullPath
  return Boolean((window.history.state as { back?: unknown } | null)?.back)
})

const immersive = computed(() => chatPage.value
  || (dingTalkNav.value && hasInAppBack.value && meSubpages.some(matches)))

function navigate(path: string) {
  void router.push(path)
}

function openAdmin() {
  const baseUrl = siblingApplicationUrl(import.meta.env.VITE_ADMIN_URL, '4180')
  window.location.assign(`${baseUrl}/overview`)
}

function siblingApplicationUrl(configured: string | undefined, port: string) {
  if (configured) return configured.replace(/\/$/, '')
  const url = new URL(window.location.href)
  url.port = port
  return url.origin
}

// 手机 App 下载页：App 和钉钉里不显示（已经在手机上用）。
const showAppDownload = !isAndroidAppContainer() && !inDingTalk

function openAppDownload() {
  window.open(router.resolve('/app/android').href, '_blank', 'noopener')
}

function onAccountCommand(command: string | number | object) {
  const value = String(command)
  if (value === 'app-download') return openAppDownload()
  if (value === 'admin') openAdmin()
  else if (value === 'logout') authStore.logout()
  else if (value.startsWith('/')) navigate(value)
}

useWorkbenchBootstrap()
// D38：主导航“对话”在有 @ 本人的群组时显示提醒圆点；不在对话页时也加载一次对话列表。
onMounted(() => {
  if (!conversations.loaded) void conversations.load()
  void knowledge.ensureLoaded()
})
</script>

<template>
  <!-- Android App 内导航由原生提供（移动端方案 M0），不渲染图标栏、顶栏与底部标签栏。 -->
  <div class="collab-shell" :class="{ 'collab-shell--app': authStore.inAndroidApp, 'collab-shell--immersive': immersive, 'collab-shell--dingtalk': inDingTalk, 'collab-shell--keep-back': inDingTalk && chatPage && !hasInAppBack }">
    <aside v-if="!authStore.inAndroidApp" class="collab-rail">
      <div class="collab-rail__logo">
        <ModeSwitchMenu placement="right-start">
          <AppLogo compact />
        </ModeSwitchMenu>
      </div>

      <nav class="collab-rail__nav" aria-label="协作模式主导航">
        <el-tooltip v-for="item in navigation" :key="item.path" :content="item.label" placement="right" :show-after="300" :disabled="narrow">
          <button
            class="collab-nav-item"
            :class="{ 'collab-nav-item--active': isActive(item) }"
            type="button"
            :aria-label="itemLabel(item)"
            :aria-current="isActive(item) ? 'page' : undefined"
            @click="navigate(item.path)"
          >
            <el-icon aria-hidden="true"><component :is="item.icon" /></el-icon>
            <span v-if="mentionDot(item.path)" class="collab-nav-item__dot" aria-hidden="true" data-testid="nav-mention-dot"></span>
            <span v-if="unreadBadge(item.path)" class="collab-nav-item__badge" aria-hidden="true">{{ unreadBadge(item.path) }}</span>
            <!-- 宽屏只显示图标（名称在悬停提示与可访问名称中）；窄屏底部标签栏显示名称。 -->
            <span class="collab-nav-item__label" aria-hidden="true">{{ item.label }}</span>
          </button>
        </el-tooltip>
      </nav>

      <div class="collab-rail__account">
        <NotificationCenter size="large" />
        <el-dropdown trigger="click" placement="right-end" @command="onAccountCommand">
          <button class="collab-avatar" type="button" aria-label="打开用户菜单">
            {{ authStore.user.avatarText }}
          </button>
          <template #dropdown>
            <el-dropdown-menu class="role-menu">
              <div class="role-menu__heading">{{ authStore.user.name }} · {{ roleLabels[authStore.user.role] }}</div>
              <el-dropdown-item command="/settings">
                <el-icon><Setting /></el-icon>
                用户中心
              </el-dropdown-item>
              <el-dropdown-item command="/skills">
                <el-icon><Grid /></el-icon>
                Skill 广场
              </el-dropdown-item>
              <el-dropdown-item command="/files">
                <el-icon><Document /></el-icon>
                我的文件
              </el-dropdown-item>
              <el-dropdown-item command="/history">
                <el-icon><Clock /></el-icon>
                历史对话
              </el-dropdown-item>
              <el-dropdown-item v-if="showAppDownload" command="app-download">
                <el-icon><Iphone /></el-icon>
                下载手机 App
              </el-dropdown-item>
              <el-dropdown-item v-if="authStore.canAccessAdmin" divided command="admin">
                <el-icon><Monitor /></el-icon>
                打开管理后台
              </el-dropdown-item>
              <el-dropdown-item
                v-if="authStore.canLogout"
                divided
                command="logout"
              >
                <el-icon><SwitchButton /></el-icon>
                退出登录
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </aside>

    <main class="collab-main"><DingTalkFlashBanner /><router-view :key="authStore.user.id" /></main>
  </div>
</template>

<style scoped>
.collab-shell {
  --collab-rail-width: 56px;
  --collab-tabbar-height: 60px;
  /* 与工作模式侧栏（EmployeeShell）同一组中性色；协作模式各页面的选中、悬停与筛选也取这里。 */
  --collab-nav-bg: #f4f4f2;
  --collab-nav-border: #e7e7e5;
  --collab-nav-text: #464744;
  --collab-nav-hover: #e9e9e6;
  --collab-nav-active: #dededb;
  --collab-nav-active-text: #171817;
  --collab-row-hover: #f4f4f2;
  --collab-row-active: #ededeb;
  --collab-divider: #e7e7e5;
  --collab-canvas: #f7f7f5;
  /* 全面屏安全区（index.html 设置 viewport-fit=cover 后由宿主报告，没有时为 0）。 */
  --collab-safe-top: env(safe-area-inset-top, 0px);
  --collab-safe-bottom: env(safe-area-inset-bottom, 0px);
  --collab-chip-active-text: #1f5a49;
  --collab-chip-active-bg: #eaf4f0;
  --collab-chip-active-border: #cfe3db;
  min-height: 100vh;
  min-height: 100dvh;
  background: #fff;
}

.collab-rail {
  position: fixed;
  z-index: 30;
  inset: 0 auto 0 0;
  display: flex;
  width: var(--collab-rail-width);
  flex-direction: column;
  align-items: center;
  padding: 14px 0;
  color: var(--collab-nav-text);
  border-right: 1px solid var(--collab-nav-border);
  background: var(--collab-nav-bg);
}

.collab-rail__logo { display: flex; justify-content: center; min-height: 44px; }

/* 站内通知（功能规则 3.7）：铃铛在头像上方；窄屏顶栏中排在头像左侧。 */
.collab-rail__account { display: flex; flex-direction: column; align-items: center; gap: 10px; }

.collab-rail__nav {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: 100%;
  margin-top: 18px;
  padding: 0 8px;
}

.collab-nav-item {
  position: relative;
  display: flex;
  width: 40px;
  height: 40px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 0;
  border: 0;
  border-radius: var(--dsh-radius-md);
  color: var(--collab-nav-text);
  background: transparent;
  cursor: pointer;
}

.collab-nav-item:hover { color: var(--collab-nav-active-text); background: var(--collab-nav-hover); }
.collab-nav-item--active,
.collab-nav-item--active:hover { color: var(--collab-nav-active-text); background: var(--collab-nav-active); }
.collab-nav-item .el-icon { font-size: var(--dsh-font-size-section); }
.collab-nav-item__label { display: none; font-size: var(--dsh-font-size-badge); line-height: 1.2; }
.collab-nav-item__dot {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 8px;
  height: 8px;
  border: 1.5px solid var(--collab-nav-bg);
  border-radius: 50%;
  background: var(--el-color-danger);
}

.collab-avatar {
  display: grid;
  width: 34px;
  height: 34px;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: var(--dsh-radius-md);
  color: #124d3f;
  background: #bcebdc;
  cursor: pointer;
  font-size: var(--dsh-font-size-body);
  font-weight: 700;
}

.collab-nav-item:focus-visible,
.collab-avatar:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

.collab-main {
  min-width: 0;
  min-height: 100vh;
  min-height: 100dvh;
  margin-left: var(--collab-rail-width);
  background: #fff;
}

:global(.role-menu__heading) { padding: 8px 16px 6px; color: #8a94a5; font-size: var(--dsh-font-size-caption); font-weight: 650; }

.collab-shell--app .collab-main { margin-left: 0; }

@media (max-width: 820px) {
  .collab-shell--app .collab-main {
    --dsh-page-topbar-offset: var(--collab-safe-top);
    /* App 里没有网页顶栏和底部标签栏，整页高度只扣安全区。 */
    --collab-chrome-height: calc(var(--collab-safe-top) + var(--collab-safe-bottom));
    padding-top: var(--collab-safe-top);
    padding-bottom: var(--collab-safe-bottom);
  }

  .collab-rail {
    inset: 0 0 auto 0;
    width: auto;
    height: calc(52px + var(--collab-safe-top));
    flex-direction: row;
    justify-content: space-between;
    padding: var(--collab-safe-top) 16px 0;
    /* 不用 backdrop-filter：它会让下方 fixed 的底部标签栏以本栏为包含块，标签栏被顶到页面上方。 */
    border-bottom: 1px solid var(--dsh-color-border);
    background: #fff;
  }

  .collab-rail__logo { min-height: 0; }
  .collab-rail__account { flex-direction: row; gap: 6px; }

  .collab-rail__nav {
    position: fixed;
    z-index: 30;
    inset: auto 0 0 0;
    /* 全面屏底部有 Home 指示条：宿主 WebView 报告安全区时，标签栏向上让出（没有时为 0）。 */
    height: calc(var(--collab-tabbar-height) + var(--collab-safe-bottom));
    flex: none;
    flex-direction: row;
    justify-content: space-around;
    gap: 0;
    margin: 0;
    padding: 0 8px var(--collab-safe-bottom);
    border-top: 1px solid var(--collab-nav-border);
    background: var(--collab-nav-bg);
  }

  .collab-nav-item { flex: 1; width: auto; height: auto; padding: 8px 0 6px; border-radius: var(--dsh-radius-sm); }
  .collab-nav-item__dot { top: 5px; right: calc(50% - 15px); }
  .collab-nav-item__badge {
    position: absolute;
    top: 2px;
    left: calc(50% + 6px);
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    box-sizing: border-box;
    border-radius: 8px;
    color: #fff;
    background: var(--el-color-danger);
    font-size: var(--dsh-font-size-micro);
    font-weight: 700;
    line-height: 16px;
    text-align: center;
  }
  .collab-nav-item__label { display: block; }
  .collab-nav-item--active,
  .collab-nav-item--active:hover { color: var(--collab-nav-active-text); background: var(--collab-nav-active); }

  /* 钉钉内：没有网页顶栏（logo、铃铛、头像收起但保持挂载，铃铛继续刷新未读数）。 */
  .collab-shell--dingtalk .collab-rail {
    height: 0;
    padding: 0;
    border: 0;
  }

  .collab-shell--dingtalk .collab-rail__logo,
  .collab-shell--dingtalk .collab-rail__account { display: none; }

  .collab-shell--dingtalk .collab-main {
    --dsh-page-topbar-offset: var(--collab-safe-top);
    --collab-chrome-height: calc(var(--collab-tabbar-height) + var(--collab-safe-top) + var(--collab-safe-bottom));
    padding-top: var(--collab-safe-top);
  }

  /* 页面标题由钉钉导航栏显示：页头与目录标题只留给读屏，页头只剩操作按钮（没有操作时整行不显示）。 */
  .collab-shell--dingtalk :deep(.page-topbar__title),
  .collab-shell--dingtalk :deep(.dir-layout__title) {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .collab-shell--dingtalk :deep(.page-topbar) { justify-content: flex-end; }
  .collab-shell--dingtalk :deep(.page-topbar--bare) { display: none; }
  .collab-shell--dingtalk :deep(.dir-layout__title-row) { justify-content: flex-end; }

  .collab-shell--immersive .collab-rail,
  .collab-shell--immersive .collab-rail__nav { display: none; }

  /*
   * 钉钉内对话页：标题与返回由钉钉导航栏提供（useContainerPageTitle 设置标题，返回键即浏览器后退）。
   * 单聊对话头整行只留给读屏（名称仍是一级标题）；群聊隐藏返回与群名，保留成员数、添加成员与群信息。
   */
  .collab-shell--dingtalk:not(.collab-shell--keep-back) :deep(.collab-agent-chat__header),
  .collab-shell--dingtalk:not(.collab-shell--keep-back) :deep(.collab-group-header__title h1) {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  .collab-shell--dingtalk:not(.collab-shell--keep-back) :deep(.collab-agent-chat__back),
  .collab-shell--dingtalk:not(.collab-shell--keep-back) :deep(.collab-group-header__back) {
    display: none;
  }

  .collab-shell--immersive .collab-main {
    --dsh-page-topbar-offset: var(--collab-safe-top);
    --collab-chrome-height: calc(var(--collab-safe-top) + var(--collab-safe-bottom));
    padding-top: var(--collab-safe-top);
    padding-bottom: var(--collab-safe-bottom);
  }

  .collab-main {
    /* 统一页头吸在固定顶栏之下。 */
    --dsh-page-topbar-offset: calc(52px + var(--collab-safe-top));
    /* 顶栏 52px + 底部标签栏 60px（各加安全区），整页高度的页面（对话、通讯录）要扣掉。 */
    --collab-chrome-height: calc(112px + var(--collab-safe-top) + var(--collab-safe-bottom));
    margin-left: 0;
    padding-top: calc(52px + var(--collab-safe-top));
    padding-bottom: calc(var(--collab-tabbar-height) + var(--collab-safe-bottom));
  }
}
</style>
