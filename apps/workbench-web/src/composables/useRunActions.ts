import { ref, watch, type Ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { useTaskStore } from '@/stores/tasks'
import type { Artifact, TaskRun } from '@/types/domain'
import { downloadArtifactFile, notifyActionFailure } from '@/utils/feedback'

export interface ReferencedArtifact {
  fileId: string
  name: string
  /** 成果版本；从“我的文件”选的个人材料与对话附件没有版本。 */
  version: number | null
}

const maxReferencedFiles = 5

/**
 * 一次执行（Run）上的操作：停止、重新执行、复制与下载，以及 EX-02「继续修改」的成果引用。
 * A 的对话详情与 B 的对话页共用；写权限由调用方按服务端角色判定后传入 `canOperate`，
 * 函数本身也 fail-closed，服务端写轨仍是最终裁决。
 */
export function useRunActions(task: Ref<TaskRun | undefined>, options: {
  canOperate: Ref<boolean>
  /** 重新执行产生了新的 Run 时由调用方决定如何导航。 */
  knowledgeRetryMember?: () => string | undefined
  onRetried?: (next: TaskRun, previous: TaskRun) => void | Promise<void>
}) {
  const taskStore = useTaskStore()
  const stopping = ref(false)

  async function stopRun() {
    if (!task.value || stopping.value || !options.canOperate.value) return
    try {
      await ElMessageBox.confirm(
        '停止后这一轮不会继续执行，已有对话和结果会保留。',
        '停止本轮执行？',
        {
          confirmButtonText: '停止本轮执行',
          cancelButtonText: '继续等待',
          type: 'warning',
        },
      )
      stopping.value = true
      await taskStore.cancelTask(task.value.id)
      ElMessage.success('本轮执行已停止，对话记录已保留')
    } catch {
      // User cancelled the confirmation.
    } finally {
      stopping.value = false
    }
  }

  async function retryRun(): Promise<boolean> {
    // 等待期间员工可能已切到别的对话：task 随之变化，这里始终指点击时的那一轮。
    const current = task.value
    if (!current || !options.canOperate.value) return false
    try {
      const next = await taskStore.retryTask(current.id)
      ElMessage.success('已重新执行本轮')
      if (next && next.id !== current.id) await options.onRetried?.(next, current)
      return true
    } catch (error) {
      notifyActionFailure('重新执行', `运行 ${current.id}`, error, '刷新对话状态；确认本轮仍为失败或已停止后再重试。')
      return false
    }
  }

  const retryingKnowledge = ref(false)
  async function retryKnowledge(): Promise<boolean> {
    const original = task.value
    if (!original || retryingKnowledge.value || !options.canOperate.value
      || original.workspaceStatus === 'archived' || !original.knowledgeUnavailable
      || original.status !== 'succeeded') return false
    retryingKnowledge.value = true
    try {
      try {
        await ElMessageBox.confirm('将在当前会话发送一条新的检索提问，保留原回答。请核对新回答后再处理业务操作。', '重试知识库', {
          confirmButtonText: '重新检索并回答', cancelButtonText: '取消', type: 'info',
        })
      } catch { return false }
      if (task.value?.id !== original.id || task.value.status !== 'succeeded' || !options.canOperate.value) return false
      const member = options.knowledgeRetryMember?.()
      if (original.workspaceType === 'team' && !member) {
        ElMessage.warning('请在输入框 @ 原 AI 同事，重新检索知识库')
        return false
      }
      const next = await taskStore.sendMessage(original.id,
        `请仅重新检索企业知识库并回答以下问题，不要重复执行其他业务操作。\n\n${original.prompt}`, [], member)
      if (!next) return false
      await options.onRetried?.(next, original)
      return true
    } catch (error) {
      notifyActionFailure('重试知识库', '当前对话', error, '检查服务与会话权限后再试。')
      return false
    } finally { retryingKnowledge.value = false }
  }

  function copyAnswer(content: string) {
    void navigator.clipboard.writeText(content)
    ElMessage.success('回答已复制')
  }

  function copyConversationLink(url = window.location.href) {
    void navigator.clipboard.writeText(url)
    ElMessage.success('对话链接已复制')
  }

  function download(item: Artifact) {
    void downloadArtifactFile(item)
  }

  /**
   * EX-02「继续修改」：把本轮成果作为只读输入带进下一条消息。服务端按会话与空间权限
   * 重新校验；Agent 输出同名文件时登记为该成果的下一版本，旧版本保持可下载。
   */
  const referencedArtifacts = ref<ReferencedArtifact[]>([])

  function continueEditing(artifact: Artifact) {
    if (!artifact.fileId || !artifact.canReference) return
    if (referencedArtifacts.value.some(item => item.fileId === artifact.fileId)) return
    if (referencedArtifacts.value.length >= maxReferencedFiles) {
      ElMessage.warning(`每条消息最多引用 ${maxReferencedFiles} 个文件`)
      return
    }
    referencedArtifacts.value.push({ fileId: artifact.fileId, name: artifact.name, version: artifact.version })
    ElMessage.success(`已引用 ${artifact.name}，在下方说明要怎么修改`)
  }

  /** “从我的文件选择”：追加选中的文件，跳过已引用的；选择框已按剩余名额限制数量。 */
  function addReferences(items: ReferencedArtifact[]) {
    const added = items.filter(item => !referencedArtifacts.value.some(existing => existing.fileId === item.fileId))
    referencedArtifacts.value = [...referencedArtifacts.value, ...added].slice(0, maxReferencedFiles)
  }

  function removeReferencedArtifact(fileId: string) {
    referencedArtifacts.value = referencedArtifacts.value.filter(item => item.fileId !== fileId)
  }

  // 引用只在当前会话内有效：切到其他会话时清空，避免把成果带进无关对话。
  // 首次加载出会话（之前没有）不算切换：单聊输入框先于最近一轮出现，此时选的文件要保留。
  watch(() => task.value?.sessionId, (sessionId, previous) => {
    if (previous !== undefined && sessionId !== previous) referencedArtifacts.value = []
  })

  return {
    retryingKnowledge,
    retryKnowledge,
    stopping,
    stopRun,
    retryRun,
    copyAnswer,
    copyConversationLink,
    download,
    referencedArtifacts,
    continueEditing,
    addReferences,
    removeReferencedArtifact,
  }
}
