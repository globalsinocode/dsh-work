<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { Delete, EditPen, Link, Plus } from '@element-plus/icons-vue'

import PageHeader from '@/components/PageHeader.vue'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { useOpenAgentChat } from '@/composables/useOpenRecommendedAgent'
import { NARROW_SCREEN_QUERY } from '@/container/host'
import { APP_DEVELOPER_AGENT_ID, useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useContentStore } from '@/stores/content'
import type { AppShortcutItem } from '@/types/domain'
import { formatActivityTime } from '@/utils/activity-time'
import { notifyActionFailure } from '@/utils/feedback'

const router = useRouter()
const appShortcuts = useAppShortcutsStore()
const contentStore = useContentStore()
const openAgentChat = useOpenAgentChat()
const narrow = useMediaQuery(NARROW_SCREEN_QUERY)

const checked = ref(false)
const removingId = ref<string | null>(null)
let redirecting = false

const canUseAppDeveloper = computed(() =>
  contentStore.agents.some(agent => agent.id === APP_DEVELOPER_AGENT_ID),
)

function fallbackPath() {
  return narrow.value ? '/c/me' : '/c/chats'
}

function redirectIfEmpty() {
  if (redirecting || !checked.value || appShortcuts.loading || appShortcuts.error || appShortcuts.hasItems) return
  redirecting = true
  void router.replace(fallbackPath())
}

watch(
  [checked, () => appShortcuts.loading, () => appShortcuts.hasItems, () => appShortcuts.error],
  () => redirectIfEmpty(),
)

function safeExternalUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

function createApp() {
  if (!canUseAppDeveloper.value) return
  void openAgentChat(APP_DEVELOPER_AGENT_ID)
}

function modifyApp(item: AppShortcutItem) {
  if (!canUseAppDeveloper.value) return
  const prompt = `请帮我修改应用「${item.name}」（标识：${item.appKey}，地址：${item.url}）：`
  void openAgentChat(APP_DEVELOPER_AGENT_ID, prompt)
}

async function removeApp(item: AppShortcutItem) {
  if (removingId.value) return
  try {
    await ElMessageBox.confirm(
      '仅从目录移除快捷入口，不影响 Ferry 上的应用。',
      `移除「${item.name}」`,
      {
        confirmButtonText: '移除',
        cancelButtonText: '取消',
        type: 'warning',
      },
    )
  } catch {
    return
  }

  removingId.value = item.id
  try {
    await appShortcuts.remove(item.id)
    redirectIfEmpty()
  } catch (cause) {
    notifyActionFailure('移除应用', item.name, cause, '请稍后重试。')
  } finally {
    removingId.value = null
  }
}

async function load() {
  await appShortcuts.refresh()
  checked.value = true
  redirectIfEmpty()
}

onMounted(() => {
  void load()
  if (!contentStore.agents.length) void contentStore.refreshAgents().catch(() => undefined)
})
</script>

<template>
  <PageHeader title="应用">
    <template v-if="canUseAppDeveloper" #actions>
      <el-button type="primary" :icon="Plus" @click="createApp">新建应用</el-button>
    </template>
  </PageHeader>

  <div class="page-container page-container--wide apps-page">
    <div v-if="!appShortcuts.loaded && appShortcuts.loading" class="apps-grid" aria-label="正在加载应用">
      <div v-for="index in 3" :key="index" class="app-card panel app-card--skeleton">
        <el-skeleton :rows="3" animated />
      </div>
    </div>

    <el-empty v-else-if="appShortcuts.error && !appShortcuts.hasItems" :description="appShortcuts.error">
      <el-button @click="load">重试</el-button>
    </el-empty>

    <div v-else-if="appShortcuts.hasItems" class="apps-grid" aria-label="应用列表">
      <article v-for="item in appShortcuts.items" :key="item.id" class="app-card panel" :data-app-key="item.appKey">
        <div class="app-card__body">
          <h2>{{ item.name }}</h2>
          <p v-if="item.description" class="app-card__description">{{ item.description }}</p>
        </div>
        <div class="app-card__footer">
          <time class="app-card__time" :datetime="item.updatedAt">{{ formatActivityTime(item.updatedAt) }}</time>
          <div class="app-card__actions">
            <a
              v-if="safeExternalUrl(item.url)"
              class="app-card__open"
              :href="safeExternalUrl(item.url)"
              target="_blank"
              rel="noopener noreferrer"
              :aria-label="`打开 ${item.name}`"
            >
              <el-icon aria-hidden="true"><Link /></el-icon>
              <span>打开</span>
            </a>
            <el-button
              v-if="canUseAppDeveloper"
              size="small"
              text
              :icon="EditPen"
              :aria-label="`修改 ${item.name}`"
              @click="modifyApp(item)"
            >
              修改
            </el-button>
            <el-button
              size="small"
              text
              type="danger"
              :icon="Delete"
              :loading="removingId === item.id"
              :disabled="Boolean(removingId && removingId !== item.id)"
              :aria-label="`移除 ${item.name}`"
              @click="removeApp(item)"
            >
              移除
            </el-button>
          </div>
        </div>
      </article>
    </div>
  </div>
</template>

<style scoped>
.apps-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.app-card {
  display: flex;
  min-height: 152px;
  flex-direction: column;
  padding: 20px;
  transition: transform 160ms ease, border-color 160ms ease, box-shadow 160ms ease;
}

.app-card:hover {
  border-color: #c7e0d4;
  box-shadow: 0 10px 28px rgb(35 80 60 / 8%);
  transform: translateY(-2px);
}

.app-card--skeleton {
  pointer-events: none;
}

.app-card__body {
  min-width: 0;
  flex: 1;
}

.app-card h2 {
  margin: 0;
  overflow: hidden;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-section);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-card__description {
  display: -webkit-box;
  margin: 8px 0 0;
  overflow: hidden;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-card__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid #eef0f2;
}

.app-card__time {
  flex: 0 0 auto;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.app-card__actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.app-card__actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.app-card__open {
  display: inline-flex;
  height: 28px;
  align-items: center;
  gap: 4px;
  padding: 0 10px;
  border-radius: var(--dsh-radius-sm);
  color: #1f5a49;
  background: #eaf4f0;
  font-size: var(--dsh-font-size-caption);
  font-weight: 600;
  text-decoration: none;
  transition: background 140ms ease;
}

.app-card__open:hover {
  background: #dceee7;
}

.app-card__open:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

@media (max-width: 1120px) {
  .apps-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 680px) {
  .apps-grid {
    grid-template-columns: 1fr;
    gap: 12px;
  }

  .app-card {
    min-height: 0;
    padding: 16px;
  }
}
</style>
