<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'

import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useNotificationStore, type NotificationTab } from '@/stores/notifications'
import { useUiModeStore } from '@/stores/ui-mode'
import type { UserNotification } from '@/types/domain'
import { formatActivityTime } from '@/utils/activity-time'
import { notificationGlyph, notificationLocation, notificationPlainText, notificationText } from '@/utils/notifications'

/**
 * 通知整页（移动端方案 v0.1）：内容与导航栏铃铛面板（NotificationCenter）相同。Android App 隐藏了网页导航栏，
 * 由 App 底部“通知”标签打开这一页。点一条标为已读并跳转；页面重新可见时刷新（不新增推送通道）。
 */
const router = useRouter()
const uiMode = useUiModeStore()
const notifications = useNotificationStore()
const conversations = useCollabConversationStore()

const badge = computed(() => (notifications.unread > 99 ? '99+' : String(notifications.unread)))
const emptyText = computed(() => (notifications.tab === 'unread' ? '暂时没有未读通知' : '暂时没有通知'))

function onVisibilityChange() {
  if (document.visibilityState === 'visible') void notifications.load()
}

function switchTab(next: NotificationTab) {
  if (next !== notifications.tab) void notifications.load(next)
}

/** 读过 @ 通知后，对话列表的“[有人@我]”随之更新（功能规则 3.7）。 */
function syncConversationMentions() {
  if (conversations.loaded) void conversations.refresh()
}

async function readAll() {
  try {
    const hadMention = notifications.items.some(item => item.kind === 'mention' && !item.read)
    await notifications.markAllRead()
    if (hadMention || conversations.hasMention) syncConversationMentions()
  } catch (cause) {
    ElMessage.error(cause instanceof Error ? cause.message : '标记已读失败，请稍后重试')
  }
}

async function openItem(item: UserNotification) {
  const location = notificationLocation(item, uiMode.mode)
  const wasUnreadMention = item.kind === 'mention' && !item.read
  void notifications.markRead(item).then(() => {
    if (wasUnreadMention) syncConversationMentions()
  })
  if (!location) {
    ElMessage.warning('该内容已不可见')
    return
  }
  await router.push(location)
}

function itemTime(item: UserNotification) {
  const time = formatActivityTime(item.createdAt)
  return item.visible && item.workspace ? `${time} · ${item.workspace.name}` : time
}

function itemLabel(item: UserNotification) {
  return `${item.read ? '' : '未读：'}${notificationPlainText(item)}，${itemTime(item)}`
}

onMounted(() => {
  void notifications.load()
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<template>
  <section class="notifications-page" aria-label="通知">
    <header class="notifications-page__header">
      <h1>通知</h1>
      <el-button link type="primary" :disabled="notifications.unread === 0" @click="readAll">全部标为已读</el-button>
    </header>
    <div class="notifications-page__tabs" role="tablist" aria-label="通知筛选">
      <button
        id="notifications-page-tab-all"
        role="tab"
        type="button"
        aria-controls="notifications-page-panel"
        :aria-selected="notifications.tab === 'all'"
        :class="{ 'is-active': notifications.tab === 'all' }"
        @click="switchTab('all')"
      >全部</button>
      <button
        id="notifications-page-tab-unread"
        role="tab"
        type="button"
        aria-controls="notifications-page-panel"
        :aria-selected="notifications.tab === 'unread'"
        :class="{ 'is-active': notifications.tab === 'unread' }"
        @click="switchTab('unread')"
      >{{ notifications.unread > 0 ? `未读 ${badge}` : '未读' }}</button>
    </div>

    <div id="notifications-page-panel" class="notifications-page__body" role="tabpanel" :aria-labelledby="`notifications-page-tab-${notifications.tab}`">
      <div v-if="notifications.loading && !notifications.items.length" class="notifications-page__state">正在加载…</div>
      <div v-else-if="notifications.error && !notifications.items.length" class="notifications-page__state" role="alert">
        <p>{{ notifications.error }}</p>
        <el-button size="small" @click="notifications.load()">重试</el-button>
      </div>
      <div v-else-if="!notifications.items.length" class="notifications-page__state">{{ emptyText }}</div>
      <ul v-else class="notifications-page__list" aria-label="通知列表">
        <li v-for="item in notifications.items" :key="item.id">
          <button
            class="notifications-page__item"
            :class="{ 'is-unread': !item.read, 'is-hidden': !item.visible }"
            type="button"
            :aria-label="itemLabel(item)"
            data-testid="notification-page-item"
            @click="openItem(item)"
          >
            <span class="notifications-page__glyph" aria-hidden="true">{{ notificationGlyph(item) }}</span>
            <span class="notifications-page__copy">
              <span class="notifications-page__text">
                <template v-for="(part, index) in notificationText(item)" :key="index">
                  <strong v-if="part.strong">{{ part.text }}</strong><template v-else>{{ part.text }}</template>
                </template>
              </span>
              <span class="notifications-page__meta">{{ itemTime(item) }}</span>
            </span>
          </button>
        </li>
      </ul>
      <div v-if="notifications.nextCursor" class="notifications-page__more">
        <el-button link :loading="notifications.loadingMore" @click="notifications.loadMore()">加载更早的通知</el-button>
      </div>
      <p v-else-if="notifications.items.length && notifications.tab === 'all'" class="notifications-page__footnote">只保留最近 {{ notifications.retentionDays }} 天的通知</p>
    </div>
  </section>
</template>

<style scoped>
.notifications-page { display: flex; height: 100%; min-height: 0; flex-direction: column; background: #fff; }
.notifications-page__header { display: flex; align-items: center; justify-content: space-between; padding: 16px 16px 8px 20px; }
.notifications-page__header h1 { margin: 0; color: #171817; font-size: var(--dsh-font-size-section); font-weight: 650; }
.notifications-page__tabs { display: flex; gap: 20px; padding: 0 20px; border-bottom: 1px solid var(--dsh-color-border); }
.notifications-page__tabs button {
  padding: 8px 0;
  border: 0;
  border-bottom: 2px solid transparent;
  color: #6b6c68;
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-body);
}
.notifications-page__tabs button.is-active { border-bottom-color: #171817; color: #171817; font-weight: 600; }
.notifications-page__body { min-height: 0; flex: 1; overflow-y: auto; padding: 6px 8px 16px; }
.notifications-page__state { display: grid; gap: 10px; justify-items: center; padding: 72px 20px; color: #6b6c68; text-align: center; }
.notifications-page__state p { margin: 0; }
.notifications-page__list { margin: 0; padding: 0; list-style: none; }
.notifications-page__item {
  display: flex;
  width: 100%;
  gap: 10px;
  margin-top: 2px;
  padding: 12px;
  border: 0;
  border-radius: 10px;
  color: #20211f;
  background: transparent;
  cursor: pointer;
  text-align: left;
}
.notifications-page__item.is-unread { background: #f3f6fd; }
.notifications-page__glyph {
  display: grid;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 50%;
  color: #344054;
  background: #eef0f3;
  font-size: var(--dsh-font-size-title);
  font-weight: 700;
}
.notifications-page__copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 4px; }
.notifications-page__text { font-size: var(--dsh-font-size-body); line-height: 1.5; overflow-wrap: anywhere; }
.notifications-page__item.is-hidden .notifications-page__text { color: #6b6c68; }
.notifications-page__meta { color: #6b6c68; font-size: var(--dsh-font-size-caption); }
.notifications-page__more { display: flex; justify-content: center; padding-top: 8px; }
.notifications-page__footnote { margin: 14px 0 0; color: #6b6c68; font-size: var(--dsh-font-size-caption); text-align: center; }
</style>
