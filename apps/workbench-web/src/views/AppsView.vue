<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Delete, EditPen, Loading, Plus, TopRight } from '@element-plus/icons-vue'

import PageHeader from '@/components/PageHeader.vue'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { useOpenAgentChat } from '@/composables/useOpenRecommendedAgent'
import { APP_DEVELOPER_AGENT_ID, useAppShortcutsStore } from '@/stores/app-shortcuts'
import { useContentStore } from '@/stores/content'
import type { AppShortcutItem } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'

const appShortcuts = useAppShortcutsStore()
const contentStore = useContentStore()
const openAgentChat = useOpenAgentChat()

const removingId = ref<string | null>(null)
const noHover = useMediaQuery('(hover: none)')

const canUseAppDeveloper = computed(() =>
  contentStore.agents.some(agent => agent.id === APP_DEVELOPER_AGENT_ID),
)

function safeExternalUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

const ICON_TONES = ['green', 'blue', 'amber', 'violet', 'rose'] as const

function toneOf(key: string): (typeof ICON_TONES)[number] {
  let hash = 0
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return ICON_TONES[hash % ICON_TONES.length]
}

function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

function createApp() {
  if (!canUseAppDeveloper.value) return
  void openAgentChat(APP_DEVELOPER_AGENT_ID)
}

function modifyApp(item: AppShortcutItem) {
  if (!canUseAppDeveloper.value || removingId.value === item.id) return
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
  } catch (cause) {
    notifyActionFailure('移除应用', item.name, cause, '请稍后重试。')
  } finally {
    removingId.value = null
  }
}

async function load() {
  await appShortcuts.refresh()
}

onMounted(() => {
  void load()
  if (!contentStore.agents.length) void contentStore.refreshAgents().catch(() => undefined)
})
</script>

<template>
  <PageHeader title="应用">
    <template v-if="canUseAppDeveloper && appShortcuts.hasItems" #actions>
      <el-button type="primary" :icon="Plus" @click="createApp">新建应用</el-button>
    </template>
  </PageHeader>

  <div class="page-container page-container--wide apps-page">
    <div v-if="(!appShortcuts.loaded || appShortcuts.loading) && !appShortcuts.hasItems" class="apps-grid" aria-label="正在加载应用">
      <div v-for="index in 3" :key="index" class="app-card app-card--skeleton">
        <el-skeleton :rows="2" animated />
      </div>
    </div>

    <el-empty v-else-if="appShortcuts.error && !appShortcuts.hasItems" :description="appShortcuts.error">
      <el-button @click="load">重试</el-button>
    </el-empty>

    <div v-else-if="appShortcuts.hasItems" class="apps-grid" aria-label="应用列表">
      <article v-for="item in appShortcuts.items" :key="item.id" class="app-card" :data-app-key="item.appKey">
        <div class="app-card__heading">
          <span class="app-card__icon" :class="`app-card__icon--${toneOf(item.appKey)}`" aria-hidden="true">{{ initialOf(item.name) }}</span>
          <h2 :title="item.name">{{ item.name }}</h2>
          <a
            v-if="safeExternalUrl(item.url)"
            class="app-card__open"
            :href="safeExternalUrl(item.url)"
            target="_blank"
            rel="noopener noreferrer"
            :aria-label="`打开 ${item.name}`"
          >
            <span>打开</span>
            <el-icon aria-hidden="true"><TopRight /></el-icon>
          </a>
        </div>
        <p v-if="item.description" class="app-card__description">{{ item.description }}</p>
        <div class="app-card__footer">
          <el-tooltip v-if="canUseAppDeveloper" content="修改" placement="top" :show-after="300" :disabled="noHover">
            <button
              type="button"
              class="app-card__tool"
              :aria-label="`修改 ${item.name}`"
              :aria-disabled="removingId === item.id ? 'true' : undefined"
              @click="modifyApp(item)"
            >
              <el-icon aria-hidden="true"><EditPen /></el-icon>
            </button>
          </el-tooltip>
          <el-tooltip content="移除" placement="top" :show-after="300" :disabled="noHover">
            <button
              type="button"
              class="app-card__tool app-card__tool--danger"
              :aria-label="`移除 ${item.name}`"
              :aria-disabled="removingId ? 'true' : undefined"
              :aria-busy="removingId === item.id ? 'true' : undefined"
              @click="removeApp(item)"
            >
              <el-icon aria-hidden="true" :class="{ 'is-loading': removingId === item.id }">
                <Loading v-if="removingId === item.id" />
                <Delete v-else />
              </el-icon>
            </button>
          </el-tooltip>
        </div>
      </article>
    </div>

    <el-empty v-else description="暂无应用">
      <el-button v-if="canUseAppDeveloper" type="primary" :icon="Plus" @click="createApp">新建应用</el-button>
    </el-empty>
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
  min-height: 160px;
  flex-direction: column;
  padding: 20px;
  border: 1px solid #e8eae8;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 8px 24px rgb(35 48 40 / 4%);
  transition: transform 160ms ease, box-shadow 160ms ease, border-color 160ms ease;
}


.app-card--skeleton {
  pointer-events: none;
}

.app-card__heading {
  display: flex;
  align-items: center;
  gap: 10px;
}

.app-card__icon {
  display: grid;
  width: 38px;
  height: 38px;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 11px;
  font-size: var(--dsh-font-size-body);
  font-weight: 700;
}

.app-card__icon--green { color: #19765a; background: #e5f5ed; }
.app-card__icon--blue { color: #2a55c9; background: #e8efff; }
.app-card__icon--amber { color: #9a5b0b; background: #fbf0dc; }
.app-card__icon--violet { color: #6a3fc1; background: #f0eafd; }
.app-card__icon--rose { color: #b23a5a; background: #fcebef; }

.app-card h2 {
  min-width: 0;
  flex: 1;
  margin: 0;
  overflow: hidden;
  color: #222522;
  font-size: var(--dsh-font-size-body);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-card__open {
  display: inline-flex;
  height: 36px;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
  padding: 0 12px;
  border-radius: 9px;
  color: #242624;
  background: #f1f2f0;
  font-size: var(--dsh-font-size-caption);
  font-weight: 620;
  text-decoration: none;
  transition: background 140ms ease, transform 140ms ease;
}


.app-card__open:focus-visible,
.app-card__tool:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

.app-card__description {
  display: -webkit-box;
  min-height: 44px;
  margin: 15px 0 10px;
  overflow: hidden;
  color: #666c67;
  font-size: var(--dsh-font-size-caption);
  line-height: 1.65;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-card__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  margin-top: auto;
}

.app-card__tool {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 8px;
  color: #8a918c;
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-body);
  transition: color 140ms ease, background 140ms ease;
}

.app-card__tool[aria-disabled='true'] {
  cursor: not-allowed;
  opacity: 0.5;
}

@media (hover: hover) {
  .app-card:hover {
    border-color: #c7e0d4;
    box-shadow: 0 12px 28px rgb(35 80 60 / 9%);
    transform: translateY(-2px);
  }

  .app-card__open:hover {
    background: #e4eee9;
    transform: scale(1.04);
  }

  .app-card__tool:not([aria-disabled='true']):hover {
    color: #222522;
    background: #f1f2f0;
  }

  .app-card__tool--danger:not([aria-disabled='true']):hover {
    color: var(--dsh-color-danger);
    background: #fdeeee;
  }
}

@media (hover: none) {
  .app-card__tool {
    width: 36px;
    height: 36px;
  }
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

  .app-card__description {
    min-height: 0;
  }
}
</style>
