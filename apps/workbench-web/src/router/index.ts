import { createRouter, createWebHistory } from 'vue-router'

import { pinia } from '@/stores'
import { useAuthStore } from '@/stores/auth'
import { setContainerTitle } from '@/container/dingtalk'
import { handOffAgentChat, handOffAuthExpired, handOffChatList, handOffPasswordChange, isAndroidAppContainer } from '@/container/android'
import { legacyToCollab } from './mode-routes'
import { opensWithPrefill } from '@/utils/recommendation-prefill'

const collabAgents = () => import('@/views/collab/CollabAgentsView.vue')
const collabGroups = () => import('@/views/collab/CollabGroupsView.vue')
const collabChats = () => import('@/views/collab/CollabChatsView.vue')

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior: () => ({ top: 0 }),
  routes: [
    { path: '/login', name: 'local-login', component: () => import('@/views/LocalLoginView.vue'), meta: { title: '登录', public: true } },
    // Android App 下载页（无需登录，扫码打开）。
    { path: '/app/android', name: 'android-download', component: () => import('@/views/AndroidDownloadView.vue'), meta: { title: '下载手机 App', public: true } },
    { path: '/change-password', name: 'change-password', component: () => import('@/views/LocalLoginView.vue'), meta: { title: '修改密码', public: true } },
    // 员工 OAuth 的新标签页（UA-S2b）：没有登录时由接口的 401 转到登录页。回调地址登记在提供方，与服务端常量一致，不能改。
    { path: '/oauth/mcp/start', name: 'mcp-oauth-start', component: () => import('@/views/McpAuthorizationView.vue'), meta: { title: '授权', public: true } },
    { path: '/oauth/mcp/callback', name: 'mcp-oauth-callback', component: () => import('@/views/McpAuthorizationView.vue'), meta: { title: '授权', public: true } },
    { path: '/', redirect: { name: 'collab-chats' } },
    {
      path: '/login-error',
      name: 'auth-error',
      component: () => import('@/views/AuthErrorView.vue'),
      meta: { title: '登录失败', section: 'dsh-work', public: true },
    },
    {
      path: '/forbidden',
      name: 'forbidden',
      component: () => import('@/views/AccessDeniedView.vue'),
      meta: { title: '无权访问', section: 'dsh-work', public: true },
    },
    {
      path: '/skills',
      name: 'skills',
      component: () => import('@/views/SkillPlazaView.vue'),
      meta: { title: 'Skill 广场', section: '员工工作台' },
    },
    // 旧工作模式（A）地址（2026-12 第 7 步下线）：只保留为跳转，换到协作模式的对应页（mode-routes）。
    { path: '/workbench', name: 'workbench', redirect: legacyToCollab },
    { path: '/agents', name: 'agents', redirect: legacyToCollab },
    { path: '/conversations/:id', name: 'conversation', redirect: legacyToCollab },
    { path: '/tasks/:id', redirect: (to) => ({ name: 'collab-chats', query: { conversation: String(to.params.id) } }) },
    { path: '/workspaces', name: 'workspaces', redirect: legacyToCollab },
    { path: '/workspaces/:id', name: 'workspace-detail', redirect: legacyToCollab },
    { path: '/workspaces/:id/conversations/:conversationId', name: 'workspace-conversation', redirect: legacyToCollab },
    { path: '/workspaces/:id/tasks/:taskId', name: 'workspace-task', redirect: legacyToCollab },
    { path: '/workspaces/:id/tasks/:taskId/thread/:conversationId', name: 'workspace-task-thread', redirect: legacyToCollab },
    // B 协作模式专属路由（项目空间方案 12.5）：对话页（单聊 S5c、群聊 S5d）、AI 同事与群组目录（S5d）。
    { path: '/c', redirect: { name: 'collab-chats' } },
    { path: '/c/chats', name: 'collab-chats', component: collabChats, meta: { title: '对话', section: '协作模式' } },
    { path: '/c/chats/agent/:agentId', name: 'collab-agent-chat', component: collabChats, meta: { title: '对话', section: '协作模式' } },
    {
      // 群组即项目空间（D20）：子路由与 A 的 /workspaces/:id 同构，任务详情、任务对话与执行详情
      // 复用同一组件（经 space-routes 取地址），参数名保持 :id / :taskId / :conversationId。
      path: '/c/chats/group/:id',
      name: 'collab-group-chat',
      component: collabChats,
      meta: { title: '群组', section: '协作模式' },
      children: [
        {
          path: 'conversations/:conversationId',
          name: 'collab-group-conversation',
          component: () => import('@/views/ConversationView.vue'),
          meta: { title: '执行详情', section: '协作模式', spaceView: 'conversation' },
        },
        {
          path: 'tasks/:taskId',
          name: 'collab-group-task',
          meta: { title: '任务', section: '协作模式', spaceView: 'task' },
          children: [
            {
              path: 'thread/:conversationId',
              name: 'collab-group-task-thread',
              component: () => import('@/views/ConversationView.vue'),
              meta: { title: '任务', section: '协作模式', spaceView: 'task-thread' },
            },
          ],
        },
      ],
    },
    // 通知整页（移动端方案 v0.1）：Android App 隐藏了带铃铛的导航栏，通知由 App 底部标签打开这一页；浏览器里也可直接访问。
    { path: '/c/notifications', name: 'collab-notifications', component: () => import('@/views/collab/CollabNotificationsView.vue'), meta: { title: '通知', section: '协作模式' } },
    // 钉钉内底部“我的”（功能规则：B 主导航的钉钉例外）：通知、定时任务与原头像菜单的入口。
    { path: '/c/me', name: 'collab-me', component: () => import('@/views/collab/CollabMeView.vue'), meta: { title: '我的', section: '协作模式' } },
    { path: '/c/groups', name: 'collab-groups', component: collabGroups, meta: { title: '群组', section: '协作模式' } },
    { path: '/c/groups/:id', name: 'collab-group', component: collabGroups, meta: { title: '群组', section: '协作模式' } },
    { path: '/c/agents', name: 'collab-agents', component: collabAgents, meta: { title: 'AI 同事', section: '协作模式' } },
    { path: '/c/agents/:agentId', name: 'collab-agent', component: collabAgents, meta: { title: 'AI 同事', section: '协作模式' } },
    { path: '/files', name: 'my-files', component: () => import('@/views/MyFilesView.vue'), meta: { title: '我的文件', section: '员工工作台' } },
    { path: '/history', name: 'history', component: () => import('@/views/HistoryView.vue'), meta: { title: '历史对话', section: '员工工作台' } },
    // 对话地址（历史对话、我的文件、通知）：交给对话页按对话定位到所属单聊或群组。
    { path: '/sessions/:id', name: 'session-detail', redirect: (to) => ({ name: 'collab-chats', query: { conversation: String(to.params.id) } }) },
    // 企业知识库（WK-S2）：两种模式共用，与定时任务一样不绑定模式。
    { path: '/knowledge', name: 'knowledge', component: () => import('@/views/KnowledgeBasesView.vue'), meta: { title: '知识库', section: '员工工作台' } },
    { path: '/knowledge/:id', name: 'knowledge-detail', component: () => import('@/views/KnowledgeBaseDetailView.vue'), meta: { title: '知识库', section: '员工工作台' } },
    // 个人应用目录（功能规则 5.7）：仅本人可见，由应用开发专家发布后自动收录。
    { path: '/apps', name: 'apps', component: () => import('@/views/AppsView.vue'), meta: { title: '应用', section: '员工工作台' } },
    {
      path: '/automations',
      name: 'automations',
      component: () => import('@/views/AutomationsView.vue'),
      meta: { title: '定时任务', section: '员工工作台' },
    },
    {
      path: '/artifacts',
      name: 'artifacts',
      redirect: { path: '/files', query: { source: 'artifact' } },
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/SettingsView.vue'),
      meta: { title: '用户中心', section: '员工工作台' },
    },
    {
      path: '/admin/:pathMatch(.*)*',
      redirect: () => ({ name: 'collab-chats' }),
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue'),
      meta: { title: '页面不存在', section: 'dsh-work' },
    },
  ],
})

router.beforeEach(async (to, from) => {
  // Android App 内登录与改密都在原生页面完成（移动端方案 M0）。
  if (isAndroidAppContainer() && (to.name === 'local-login' || to.name === 'change-password')) {
    if (to.name === 'local-login' ? handOffAuthExpired() : handOffPasswordChange()) return false
  }
  // Android App 里对话列表与 AI 同事单聊是原生页面（移动端方案 v0.1）：网页内跳往这两处时交给原生，网页停在原处。
  // 带 conversation / skill 参数的列表地址要先在网页里解析成具体对话，不拦截；带着预填问题的单聊原生页面接收不了，
  // 在网页里打开，之后在同一单聊里的跳转也留在网页（GC-S4）。
  if (isAndroidAppContainer()) {
    if (to.name === 'collab-agent-chat') {
      const agentId = String(to.params.agentId ?? '')
      const session = typeof to.query.session === 'string' ? to.query.session : undefined
      const inWeb = opensWithPrefill(agentId) || (from.name === to.name && from.params.agentId === agentId)
      if (!inWeb && handOffAgentChat(agentId, session)) return false
    }
    if (to.name === 'collab-chats' && !to.query.conversation && !to.query.skill && handOffChatList()) return false
  }
  if (to.meta.public) return true
  const authStore = useAuthStore(pinia)
  try {
    await authStore.load()
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'password_change_required') {
      if (handOffPasswordChange()) return false
      return { name: 'change-password', query: { return_to: to.fullPath } }
    }
    const status = errorStatus(cause)
    if (status === 401) {
      authStore.login(to.fullPath)
      return false
    }
    if (status === 403) return { name: 'forbidden' }
    return { name: 'auth-error', query: { code: 'session_unavailable' } }
  }
  return true
})

router.afterEach((to) => {
  document.title = `${String(to.meta.title ?? '员工工作台')} · dsh-work`
  // 钉钉容器内导航栏标题随页面变化（钉钉接入方案 4.3 容器适配）；钉钉外不做任何事。
  setContainerTitle(String(to.meta.title ?? 'dsh-work'))
})

export default router

function errorStatus(cause: unknown) {
  if (typeof cause !== 'object' || cause === null || !('status' in cause)) return 0
  return typeof cause.status === 'number' ? cause.status : 0
}
