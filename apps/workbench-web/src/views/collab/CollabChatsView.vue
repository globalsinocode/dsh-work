<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'

import CollabAgentChat from '@/components/collab/CollabAgentChat.vue'
import CollabGroupPage from '@/components/collab/CollabGroupPage.vue'
import CollabTargetList from '@/components/collab/CollabTargetList.vue'
import { workbenchApi } from '@/api/client'
import { useCollabConversationStore } from '@/stores/collab-conversations'
import { useContentStore } from '@/stores/content'
import type { ConversationTarget } from '@/types/domain'
import { agentConversationsDeletionNotice, groupHideNotice } from '@/utils/content-lifecycle'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 协作模式对话页（S5c～S5e，D24～D29）：左栏统一对话列表，右栏为选中的单聊或群组。窄屏为
 * “列表 → 聊天”两级。打开中的对话对象在页面可见时标记已读；列表在页面重新可见时及每分钟
 * 刷新一次预览与未读（不新增推送通道，12.6）。
 */
const route = useRoute()
const router = useRouter()
const conversations = useCollabConversationStore()
const contentStore = useContentStore()

const agentId = computed(() => route.name === 'collab-agent-chat' ? String(route.params.agentId ?? '') : '')
const groupId = computed(() => ['collab-group-chat', 'collab-group-conversation', 'collab-group-task', 'collab-group-task-thread'].includes(String(route.name)) ? String(route.params.id ?? '') : '')
const activeKey = computed(() => agentId.value ? `agent:${agentId.value}` : groupId.value ? `group:${groupId.value}` : undefined)
const focusSessionId = computed(() => {
  const value = route.query.session
  return typeof value === 'string' && value ? value : undefined
})
/** Skill 广场“去对话”带来的 Skill（`/workbench?skill=` 在协作模式映射为 `/c/chats?skill=`，MODE-E2E-18）。 */
const skillId = computed(() => {
  const value = route.query.skill
  return typeof value === 'string' && value ? value : undefined
})

/** 选用 Skill 发送后，服务端选出的 AI 同事不是当前单聊时，转到它的单聊并定位到新会话。 */
function openAgentSession(id: string, sessionId: string) {
  void router.replace({ name: 'collab-agent-chat', params: { agentId: id }, query: { session: sessionId } })
}

/** 链接定位的那段对话被移除后去掉定位参数，刷新页面时不再去找它。 */
function clearFocusedSession(sessionId: string) {
  if (focusSessionId.value !== sessionId) return
  const query = { ...route.query }
  delete query.session
  void router.replace({ query })
}

function clearSkill() {
  const query = { ...route.query }
  delete query.skill
  void router.replace({ query })
}

/** 打开了尚无对话的 AI 同事：列表顶部临时显示它，发送第一条消息后成为正式的一行（D25）。 */
const pendingAgent = computed(() => {
  if (!agentId.value || conversations.targets.some(item => item.type === 'agent' && item.id === agentId.value)) return null
  const profile = contentStore.agents.find(item => item.id === agentId.value)
  return profile ? { id: profile.id, name: profile.name, description: profile.description } : null
})

const resolving = ref(false)
const resolveError = ref('')

function openTarget(target: { type: 'agent' | 'group'; id: string }) {
  resolveError.value = ''
  if (target.type === 'agent') void router.push({ name: 'collab-agent-chat', params: { agentId: target.id } })
  else void router.push({ name: 'collab-group-chat', params: { id: target.id } })
}

/**
 * 对话删除（方案 4.1）：AI 同事一行删除与它的全部对话，群组一行只从本人列表移除。正在打开的就是这一行时
 * 先关闭，右侧回到“选择一个对话”（先离开群组，避免打开中的群组又被恢复到列表）。
 */
async function removeTarget(target: ConversationTarget) {
  const agent = target.type === 'agent'
  try {
    await ElMessageBox.confirm(
      agent ? agentConversationsDeletionNotice : groupHideNotice,
      agent ? `删除与“${target.name}”的全部对话？` : `从对话列表移除“${target.name}”？`,
      { confirmButtonText: agent ? '删除' : '移除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger' },
    )
  } catch {
    return
  }
  if (target.type === 'group') {
    restoredGroups.delete(target.id)
    if (pendingGroup.value === target.id) pendingGroup.value = ''
  }
  try {
    await conversations.removeTarget(target.type, target.id)
  } catch (cause) {
    notifyActionFailure(agent ? '删除' : '移除', agent ? `与“${target.name}”的对话` : `群组“${target.name}”`, cause)
    return
  }
  // 成功后再关闭：失败时打开中的对话保持不动。打开中的群组已在核对之外（pendingGroup 只随打开变化）。
  if (activeKey.value === `${target.type}:${target.id}`) await router.push({ name: 'collab-chats' })
  ElMessage.success(agent ? '已删除' : '已从对话列表移除')
}

/**
 * 打开一个不在对话列表里的群组（例如从“群组”页进入本人移除过的群）时让它回到列表（CD6）。列表分页加载，
 * 不在已加载的几页里的群组也会调用，接口幂等，没有移除记录时不改动。
 */
/** 本页已恢复过的群组：不在已加载几页里的群组恢复后仍不在列表中，不再反复调用。 */
const restoredGroups = new Set<string>()
/** 打开过、尚待与列表核对的群组：列表加载完之前就离开也照样核对。 */
const pendingGroup = ref('')
watch(groupId, (id) => { if (id) pendingGroup.value = id }, { immediate: true })
watch([pendingGroup, () => conversations.loaded, () => conversations.loading, () => conversations.query.trim()], ([id, loaded, loading, query]) => {
  if (!id || loading) return
  // 窄屏打开群组时列表不在页面上、可能尚未加载：先加载第一页再核对（启动时列表会被重置，所以跟着加载状态走）。
  if (!loaded) {
    if (!conversations.error) void conversations.load('')
    return
  }
  // 搜索中的列表不全：清空搜索后再核对。
  if (query) return
  pendingGroup.value = ''
  if (restoredGroups.has(id) || conversations.targets.some(item => item.type === 'group' && item.id === id)) return
  restoredGroups.add(id)
  void conversations.restoreGroup(id).catch(() => undefined)
}, { immediate: true })

function startAgent(id: string) {
  void router.push({ name: 'collab-agent-chat', params: { agentId: id } })
}

/** `/c/chats?conversation=:id`：A 的对话链接（通知、复制的链接、旧书签）定位到所属对象。 */
watch(() => route.name === 'collab-chats' ? route.query.conversation : undefined, async (value) => {
  // 解析失败后会回到 /c/chats（不带参数）：此时保留提示，直到打开下一个链接或对话。
  if (typeof value !== 'string' || !value) return
  resolveError.value = ''
  resolving.value = true
  try {
    const location = await workbenchApi.resolveConversation(value)
    if (location.type === 'agent') {
      await router.replace({ name: 'collab-agent-chat', params: { agentId: location.agentId }, query: { session: location.sessionId } })
    } else {
      await router.replace({ name: 'collab-group-chat', params: { id: location.workspaceId }, query: { session: location.sessionId } })
    }
  } catch (cause) {
    resolveError.value = cause instanceof Error && 'status' in cause && cause.status === 404
      ? '对话不存在或你没有访问权限'
      : cause instanceof Error ? cause.message : '无法打开该对话'
    await router.replace({ name: 'collab-chats' })
  } finally {
    resolving.value = false
  }
}, { immediate: true })

/** 员工可见的 AI 同事：页面只请求一次，Skill 定位与“待开始的单聊”共用。 */
const agentsReady: Promise<unknown> = contentStore.agents.length ? Promise.resolve() : contentStore.refreshAgents()
// 列表加载失败只影响 Skill 定位（在下方提示），不作为未处理的拒绝。
agentsReady.catch(() => undefined)

/**
 * `/c/chats?skill=:id`（未指定 AI 同事）：先进入通用助手的单聊并带上 Skill，便于看到标签与提示。服务端把平台
 * 通用助手排在员工可见 AI 同事的第一位；员工看不到它时进入第一个可见的 AI 同事，一个都没有时说明原因。
 * 发送时不指定 AI 同事，由服务端选出能提供该 Skill 所需工具的一位（与工作模式相同），落到其他同事时转到它的单聊。
 */
watch(() => route.name === 'collab-chats' ? skillId.value : undefined, async (value) => {
  if (!value) return
  resolveError.value = ''
  resolving.value = true
  try {
    await agentsReady
    // 加载期间内容缓存被重置时上面的结果会被丢弃：列表仍为空就再读一次，避免误报“没有可用的 AI 同事”。
    if (!contentStore.agents.length) await contentStore.refreshAgents()
    // 新入口总是传 id@version；旧书签只在当前可见目录中解析一次并改写为精确引用。
    let reference = value
    if (!value.includes('@')) {
      if (!contentStore.skills.length) await contentStore.refreshSkills()
      const skill = contentStore.skills.find(item => item.id === value)
      if (!skill) throw new Error('所选 Skill 已不可用，请回到 Skill 广场重新选择')
      reference = `${skill.id}@${skill.version}`
    }
    const first = contentStore.agents[0]
    if (first) {
      await router.replace({ name: 'collab-agent-chat', params: { agentId: first.id }, query: { skill: reference } })
      return
    }
    resolveError.value = '当前没有可用的 AI 同事，无法用这个 Skill 发起对话'
  } catch (cause) {
    resolveError.value = cause instanceof Error ? cause.message : '无法加载 AI 同事'
  } finally {
    resolving.value = false
  }
  await router.replace({ name: 'collab-chats' })
}, { immediate: true })

/** 打开中的对话对象有未读、且页面可见时标记已读（窄屏只显示列表时没有打开的对象）。 */
const pageVisible = ref(typeof document === 'undefined' || document.visibilityState !== 'hidden')
const activeUnread = computed(() => {
  const key = activeKey.value
  const target = key ? conversations.targets.find(item => `${item.type}:${item.id}` === key) : undefined
  // @ 提醒（D38）与 Agent 执行结果通知（GC-S2）同样在打开时清除：没有未读数时也要标记。
  return target ? target.unreadCount + (target.mentioned || target.agentNotice ? 1 : 0) : 0
})
watch([activeKey, activeUnread, pageVisible], ([key, unread, visible]) => {
  if (!key || unread <= 0 || !visible) return
  const [type, ...rest] = key.split(':')
  void conversations.markRead(type as 'agent' | 'group', rest.join(':'))
}, { immediate: true })

const listRefreshMs = 60_000
let listTimer: ReturnType<typeof setInterval> | undefined
function onVisibilityChange() {
  pageVisible.value = document.visibilityState !== 'hidden'
  if (pageVisible.value && conversations.loaded) void conversations.refresh()
}
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  listTimer = setInterval(() => {
    if (pageVisible.value && conversations.loaded) void conversations.refresh()
  }, listRefreshMs)
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  clearInterval(listTimer)
})

</script>

<template>
  <div class="collab-chats" :class="{ 'collab-chats--has-target': Boolean(activeKey) }">
    <CollabTargetList
      class="collab-chats__list"
      :active-key="activeKey"
      :pending-agent="pendingAgent"
      @select="openTarget"
      @start-agent="startAgent"
      @remove="removeTarget"
    />
    <div class="collab-chats__pane">
      <CollabAgentChat
        v-if="agentId"
        :key="agentId"
        :agent-id="agentId"
        :focus-session-id="focusSessionId"
        :skill-id="skillId"
        @skill-cleared="clearSkill"
        @open-agent="openAgentSession"
        @session-removed="clearFocusedSession"
        @back="router.push({ name: 'collab-chats' })"
      />
      <CollabGroupPage
        v-else-if="groupId"
        :workspace-id="groupId"
        @back="router.push({ name: 'collab-chats' })"
      />
      <div v-else class="collab-chats__empty">
        <el-skeleton v-if="resolving" :rows="4" animated />
        <el-alert v-else-if="resolveError" type="warning" :closable="false" :title="resolveError" show-icon />
        <el-empty v-else description="选择一个对话，或点“＋”发起与 AI 同事的对话" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.collab-chats {
  display: grid;
  height: 100vh;
  grid-template-columns: minmax(240px, 280px) minmax(0, 1fr);
  background: #fff;
}

.collab-chats__list {
  min-height: 0;
  border-right: 1px solid var(--dsh-color-border);
}

.collab-chats__pane {
  min-width: 0;
  min-height: 0;
}

.collab-chats__empty {
  display: grid;
  height: 100%;
  padding: 24px;
  place-items: center;
}

@media (max-width: 820px) {
  /* 窄屏两级：没有选中对象时只显示列表，选中后只显示聊天（壳层已留出顶栏与底部标签栏）。 */
  .collab-chats {
    height: calc(100vh - var(--collab-chrome-height, 112px));
    /* 手机 WebView 的 100vh 含被浏览器工具栏遮住的部分；支持 dvh 时按实际可见高度。 */
    height: calc(100dvh - var(--collab-chrome-height, 112px));
    grid-template-columns: minmax(0, 1fr);
  }

  .collab-chats__list { border-right: 0; }
  .collab-chats__pane { display: none; }
  .collab-chats--has-target .collab-chats__list { display: none; }
  .collab-chats--has-target .collab-chats__pane { display: block; }
}
</style>
