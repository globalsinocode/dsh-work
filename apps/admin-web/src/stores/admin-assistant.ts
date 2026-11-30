import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { adminApi } from '../api/client'
import { useAuthStore } from './auth'
import type { AdminConversation } from '../types/assistant'

export type AssistantContext = 'general' | 'skills' | 'agents' | 'operations'
interface Conversation extends AdminConversation { draft: string; context: AssistantContext; loaded: boolean; saved: boolean }
export const useAdminAssistantStore = defineStore('admin-assistant', () => {
  const auth = useAuthStore()
  const conversations = ref<Conversation[]>([])
  const selectedId = ref('')
  const loading = ref(false)
  const error = ref('')
  const busyIds = ref<string[]>([])
  const installationCategory = ref('')
  const skillCategories = ref<string[]>([])
  const current = computed(() => conversations.value.find(item => item.id === selectedId.value)!)
  const active = computed(() => current.value.runs.some(run => ['queued', 'running', 'waiting', 'cancel_requested'].includes(run.status)))
  const requests = new Map<string, { text: string; id: string }>()
  let generation = 0
  let selection = 0
  let refreshing = false

  function start(context: AssistantContext = 'general') {
    const blank = conversations.value.find(item => !item.saved && !item.draft)
    if (blank) { selectedId.value = blank.id; blank.context = context; return }
    const id = `admin-session-${crypto.randomUUID()}`
    conversations.value.unshift({ id, title: '管理助手', messages: [], runs: [], installations: [], proposals: [], actions: [], draft: '', context, loaded: true, saved: false })
    selectedId.value = id
  }
  watch(() => [auth.user.id, auth.canReadAdmin], () => {
    generation++
    conversations.value = []; busyIds.value = []; requests.clear(); error.value = ''; loading.value = false
    start()
  }, { immediate: true })

  function merge(data: AdminConversation) {
    const existing = conversations.value.find(item => item.id === data.id)
    if (existing) Object.assign(existing, data, { loaded: true, saved: true })
    else conversations.value.unshift({ ...data, draft: '', context: 'skills', loaded: true, saved: true })
  }
  async function load() {
    if (!auth.canReadAdmin) return
    const epoch = generation
    loading.value = true; error.value = ''
    try {
      const rows = await adminApi.getAssistantConversations()
      if (epoch !== generation) return
      for (const row of rows) {
        if (!conversations.value.some(item => item.id === row.id)) conversations.value.push({ ...row, messages: [], runs: [], installations: [], proposals: [], actions: [], draft: '', context: 'general', loaded: false, saved: true })
      }
    } catch (cause) { if (epoch === generation) error.value = message(cause) }
    finally { if (epoch === generation) loading.value = false }
  }
  async function select(id: string) {
    if (!auth.canReadAdmin) return
    const choice = ++selection
    let found = conversations.value.find(item => item.id === id)
    const epoch = generation
    error.value = ''
    try {
      if (!found?.loaded) {
        mergeIfCurrent(await adminApi.getAssistantConversation(id), epoch)
        found = conversations.value.find(item => item.id === id)
      }
      if (found && epoch === generation && choice === selection) selectedId.value = id
    } catch (cause) { if (epoch === generation) error.value = message(cause) }
  }
  function mergeIfCurrent(data: AdminConversation, epoch: number) { if (epoch === generation) merge(data) }
  async function refresh() {
    if (!auth.canReadAdmin || !current.value.saved || refreshing) return
    const id = selectedId.value, epoch = generation
    refreshing = true
    try { mergeIfCurrent(await adminApi.getAssistantConversation(id), epoch) }
    catch (cause) { if (epoch === generation) error.value = message(cause) }
    finally { refreshing = false }
  }
  async function loadSkillCategories() {
    try { skillCategories.value = (await adminApi.getSkillCategories()).categories }
    catch { skillCategories.value = [] }
  }
  async function send() {
    if (!auth.canReadAdmin || active.value || busyIds.value.includes(selectedId.value)) return
    const conversation = current.value, text = conversation.draft.trim()
    if (!text) return
    let request = requests.get(conversation.id)
    if (request?.text !== text) { request = { text, id: crypto.randomUUID() }; requests.set(conversation.id, request) }
    await act(conversation.id, async () => {
      const result = await adminApi.sendAssistantMessage({
        sessionId: conversation.id, message: text, requestId: request!.id,
        ...(installationCategory.value ? { installationCategory: installationCategory.value } : {}),
      })
      if (conversation.draft.trim() === text) conversation.draft = ''
      requests.delete(conversation.id)
      return result
    }, false)
  }
  /** 任一模块管理员都能使用管理助手；确认类操作由服务端按目标模块复核（功能规则第 13 节）。 */
  async function act(id: string, perform: () => Promise<AdminConversation>, replyOnFailure = false) {
    if (!auth.canReadAdmin || busyIds.value.includes(id)) return
    const epoch = generation
    const messageIds = new Set(conversations.value.find(item => item.id === id)?.messages.map(item => item.id) ?? [])
    busyIds.value.push(id); error.value = ''
    try { mergeIfCurrent(await perform(), epoch) }
    catch (cause) {
      if (epoch !== generation) return
      let hasConversationReply = false
      try {
        const refreshed = await adminApi.getAssistantConversation(id)
        hasConversationReply = refreshed.messages.some(item => item.role === 'assistant' && !messageIds.has(item.id))
        mergeIfCurrent(refreshed, epoch)
      }
      catch { /* Keep the action error; polling can recover the conversation later. */ }
      if (!replyOnFailure || !hasConversationReply) error.value = message(cause)
    }
    finally { if (epoch === generation) busyIds.value = busyIds.value.filter(value => value !== id) }
  }
  async function confirm(runId: string, planSha256: string) {
    // 确认安装计划需要 Skill 修改权限（功能规则第 13 节），服务端同样复核。
    if (!auth.canWrite('skill')) return
    await act(selectedId.value, () => adminApi.confirmSkillInstallation(runId, planSha256), true)
  }
  async function confirmProposal(proposalId: string, proposalSha256: string) { await act(selectedId.value, () => adminApi.confirmAssistantProposal(proposalId, proposalSha256), true) }
  async function cancelProposal(proposalId: string) { await act(selectedId.value, () => adminApi.cancelAssistantProposal(proposalId), true) }
  async function confirmAction(actionId: string, planSha256: string) { await act(selectedId.value, () => adminApi.confirmAssistantAction(actionId, planSha256), true) }
  async function cancelAction(actionId: string) { await act(selectedId.value, () => adminApi.cancelAssistantAction(actionId), true) }
  async function cancel(runId: string) { await act(selectedId.value, () => adminApi.cancelAssistantRun(runId)) }
  async function retry(runId: string) { await act(selectedId.value, () => adminApi.retryAssistantRun(runId)) }
  return { conversations, selectedId, current, active, loading, error, busyIds, installationCategory, skillCategories, loadSkillCategories, start, load, select, refresh, send, confirm, confirmProposal, cancelProposal, confirmAction, cancelAction, cancel, retry }
})
function message(cause: unknown) { return cause instanceof Error ? cause.message : '管理助手请求失败，请重试' }
