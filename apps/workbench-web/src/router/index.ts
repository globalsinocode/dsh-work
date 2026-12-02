import { createRouter, createWebHistory } from 'vue-router'

import { pinia } from '@/stores'
import { useAuthStore } from '@/stores/auth'
import { setContainerTitle } from '@/container/dingtalk'
import { handOffAgentChat, handOffAuthExpired, handOffChatList, handOffPasswordChange, isAndroidAppContainer } from '@/container/android'
import { useUiModeStore } from '@/stores/ui-mode'
import { locationForMode } from './mode-routes'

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
    { path: '/', redirect: '/workbench' },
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
      path: '/workbench',
      name: 'workbench',
      component: () => import('@/views/WorkbenchView.vue'),
      meta: { title: '新对话', section: '员工工作台', mode: 'work' },
    },
    {
      path: '/skills',
      name: 'skills',
      component: () => import('@/views/SkillPlazaView.vue'),
      meta: { title: 'Skill 广场', section: '员工工作台' },
    },
    {
      path: '/agents',
      name: 'agents',
      component: () => import('@/views/AgentPlazaView.vue'),
      meta: { title: 'AI 同事', section: '员工工作台', mode: 'work' },
    },
    {
      path: '/conversations/:id',
      name: 'conversation',
      component: () => import('@/views/ConversationView.vue'),
      meta: { title: '对话', section: '员工工作台', mode: 'work' },
    },
    { path: '/tasks/:id', redirect: (to) => ({ name: 'conversation', params: { id: to.params.id } }) },
    {
      path: '/workspaces',
      name: 'workspaces',
      component: () => import('@/views/WorkspacesView.vue'),
      meta: { title: '项目空间', section: '员工工作台', mode: 'work' },
    },
    {
      path: '/workspaces/:id',
      name: 'workspace-detail',
      component: () => import('@/views/WorkspaceEntryView.vue'),
      // 子路由（空间内对话、任务详情）合并父级 meta，同属 A 工作模式。
      meta: { title: '项目空间', section: '员工工作台', mode: 'work' },
      children: [
        {
          // TW-10 空间内对话视图：团队会话在空间外壳内打开，不再跳到
          // 独立 /conversations 页；:conversationId 兼容 Run ID 与 Session ID。
          path: 'conversations/:conversationId',
          name: 'workspace-conversation',
          component: () => import('@/views/ConversationView.vue'),
          meta: { title: '对话', section: '员工工作台', spaceView: 'conversation' },
        },
        {
          // 项目任务详情：在“任务”页签内展示任务信息与操作，由任务面板自行渲染（本记录不挂组件）；
          // Agent 任务的任务线程作为子路由嵌在详情下方，:conversationId 同样兼容 Run ID 与 Session ID。
          path: 'tasks/:taskId',
          name: 'workspace-task',
          meta: { title: '任务', section: '员工工作台', spaceView: 'task' },
          children: [
            {
              path: 'thread/:conversationId',
              name: 'workspace-task-thread',
              component: () => import('@/views/ConversationView.vue'),
              meta: { title: '任务', section: '员工工作台', spaceView: 'task-thread' },
            },
          ],
        },
      ],
    },
    // B 协作模式专属路由（项目空间方案 12.5）：对话页（单聊 S5c、群聊 S5d）、AI 同事与群组目录（S5d）。
    { path: '/c', redirect: { name: 'collab-chats' } },
    { path: '/c/chats', name: 'collab-chats', component: collabChats, meta: { title: '对话', section: '协作模式', mode: 'collab' } },
    { path: '/c/chats/agent/:agentId', name: 'collab-agent-chat', component: collabChats, meta: { title: '对话', section: '协作模式', mode: 'collab' } },
    {
      // 群组即项目空间（D20）：子路由与 A 的 /workspaces/:id 同构，任务详情、任务对话与执行详情
      // 复用同一组件（经 space-routes 取地址），参数名保持 :id / :taskId / :conversationId。
      path: '/c/chats/group/:id',
      name: 'collab-group-chat',
      component: collabChats,
      meta: { title: '群组', section: '协作模式', mode: 'collab' },
      children: [
        {
          path: 'conversations/:conversationId',
          name: 'collab-group-conversation',
          component: () => import('@/views/ConversationView.vue'),
          meta: { title: '执行详情', section: '协作模式', mode: 'collab', spaceView: 'conversation' },
        },
        {
          path: 'tasks/:taskId',
          name: 'collab-group-task',
          meta: { title: '任务', section: '协作模式', mode: 'collab', spaceView: 'task' },
          children: [
            {
              path: 'thread/:conversationId',
              name: 'collab-group-task-thread',
              component: () => import('@/views/ConversationView.vue'),
              meta: { title: '任务', section: '协作模式', mode: 'collab', spaceView: 'task-thread' },
            },
          ],
        },
      ],
    },
    // 通知整页（移动端方案 v0.1）：Android App 隐藏了带铃铛的导航栏，通知由 App 底部标签打开这一页；浏览器里也可直接访问。
    { path: '/c/notifications', name: 'collab-notifications', component: () => import('@/views/collab/CollabNotificationsView.vue'), meta: { title: '通知', section: '协作模式', mode: 'collab' } },
    // 钉钉内底部“我的”（功能规则：B 主导航的钉钉例外）：通知、定时任务与原头像菜单的入口。
    { path: '/c/me', name: 'collab-me', component: () => import('@/views/collab/CollabMeView.vue'), meta: { title: '我的', section: '协作模式', mode: 'collab' } },
    { path: '/c/groups', name: 'collab-groups', component: collabGroups, meta: { title: '群组', section: '协作模式', mode: 'collab' } },
    { path: '/c/groups/:id', name: 'collab-group', component: collabGroups, meta: { title: '群组', section: '协作模式', mode: 'collab' } },
    { path: '/c/agents', name: 'collab-agents', component: collabAgents, meta: { title: 'AI 同事', section: '协作模式', mode: 'collab' } },
    { path: '/c/agents/:agentId', name: 'collab-agent', component: collabAgents, meta: { title: 'AI 同事', section: '协作模式', mode: 'collab' } },
    { path: '/files', name: 'my-files', component: () => import('@/views/MyFilesView.vue'), meta: { title: '我的文件', section: '员工工作台' } },
    { path: '/history', name: 'history', component: () => import('@/views/HistoryView.vue'), meta: { title: '历史对话', section: '员工工作台' } },
    { path: '/sessions/:id', name: 'session-detail', component: () => import('@/views/SessionResumeView.vue'), meta: { title: '对话', section: '员工工作台' } },
    // 企业知识库（WK-S2）：两种模式共用，与定时任务一样不绑定模式。
    { path: '/knowledge', name: 'knowledge', component: () => import('@/views/KnowledgeBasesView.vue'), meta: { title: '知识库', section: '员工工作台' } },
    { path: '/knowledge/:id', name: 'knowledge-detail', component: () => import('@/views/KnowledgeBaseDetailView.vue'), meta: { title: '知识库', section: '员工工作台' } },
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
      redirect: () => ({ name: 'workbench' }),
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue'),
      meta: { title: '页面不存在', section: 'dsh-work' },
    },
  ],
})

router.beforeEach(async (to) => {
  // Android App 内登录与改密都在原生页面完成（移动端方案 M0）。
  if (isAndroidAppContainer() && (to.name === 'local-login' || to.name === 'change-password')) {
    if (to.name === 'local-login' ? handOffAuthExpired() : handOffPasswordChange()) return false
  }
  // Android App 里对话列表与 AI 同事单聊是原生页面（移动端方案 v0.1）：网页内跳往这两处时交给原生，网页停在原处。
  // 带 conversation / skill 参数的列表地址要先在网页里解析成具体对话，不拦截。
  if (isAndroidAppContainer()) {
    if (to.name === 'collab-agent-chat') {
      const session = typeof to.query.session === 'string' ? to.query.session : undefined
      if (handOffAgentChat(String(to.params.agentId ?? ''), session)) return false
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
  // 链接与模式无关：按本人当前模式把另一模式的专属地址映射到对应页（12.5）。
  const uiMode = useUiModeStore(pinia)
  await uiMode.ensureLoaded(authStore.user.id)
  return locationForMode(to, uiMode.mode) ?? true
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
