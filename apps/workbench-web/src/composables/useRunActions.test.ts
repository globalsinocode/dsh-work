import { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useTaskStore } from '@/stores/tasks'
import type { Artifact, TaskRun } from '@/types/domain'
import { useRunActions } from './useRunActions'

vi.mock('@/api/client', () => ({ workbenchApi: {} }))
const feedback = vi.hoisted(() => ({ notifyActionFailure: vi.fn(), downloadArtifactFile: vi.fn() }))
vi.mock('@/utils/feedback', () => feedback)
vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), warning: vi.fn() },
  ElMessageBox: { confirm: vi.fn().mockResolvedValue('confirm') },
}))

function run(overrides: Partial<TaskRun> = {}) {
  return { id: 'run-1', sessionId: 'session-1', status: 'failed', ...overrides } as TaskRun
}

function file(id: string): Artifact {
  return { id, name: `${id}.md`, version: 1, fileId: `file-${id}`, canReference: true } as Artifact
}

function setup(canOperate = true) {
  const task = ref<TaskRun | undefined>(run())
  const onRetried = vi.fn()
  const scope = effectScope()
  const actions = scope.run(() => useRunActions(task, { canOperate: ref(canOperate), onRetried }))!
  return { task, actions, onRetried, store: useTaskStore() }
}

describe('useRunActions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    feedback.notifyActionFailure.mockReset()
  })

  it('retries and hands a new run to the caller', async () => {
    const { actions, onRetried, store } = setup()
    vi.spyOn(store, 'retryTask').mockResolvedValue(run({ id: 'run-2' }))
    await expect(actions.retryRun()).resolves.toBe(true)
    expect(onRetried).toHaveBeenCalledWith(expect.objectContaining({ id: 'run-2' }), expect.objectContaining({ id: 'run-1' }))
  })

  it('fails closed without write permission', async () => {
    const { actions, store } = setup(false)
    const retry = vi.spyOn(store, 'retryTask')
    const cancel = vi.spyOn(store, 'cancelTask')
    await expect(actions.retryRun()).resolves.toBe(false)
    await actions.stopRun()
    expect(retry).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('reports a failed retry and keeps the current run', async () => {
    const { actions, onRetried, store } = setup()
    vi.spyOn(store, 'retryTask').mockRejectedValue(new Error('不可重试'))
    await expect(actions.retryRun()).resolves.toBe(false)
    expect(onRetried).not.toHaveBeenCalled()
    expect(feedback.notifyActionFailure).toHaveBeenCalled()
  })

  it('knowledge retry sends one explicit new turn, preserving the successful Run and preventing double clicks', async () => {
    const { task, actions, store, onRetried } = setup()
    task.value = run({ status: 'succeeded', knowledgeUnavailable: true, prompt: '库存制度是什么？' })
    let confirm!: () => void
    vi.mocked(ElMessageBox.confirm).mockImplementationOnce(() => new Promise(resolve => { confirm = () => resolve('confirm' as never) }))
    const send = vi.spyOn(store, 'sendMessage').mockResolvedValue(run({ id: 'run-new' }))
    const replay = vi.spyOn(store, 'retryTask')
    const pending = actions.retryKnowledge()
    await expect(actions.retryKnowledge()).resolves.toBe(false)
    confirm()
    await expect(pending).resolves.toBe(true)
    expect(send).toHaveBeenCalledExactlyOnceWith('run-1', expect.stringContaining('库存制度是什么？'), [], undefined)
    expect(replay).not.toHaveBeenCalled()
    expect(task.value.id).toBe('run-1')
    expect(onRetried).toHaveBeenCalledWith(expect.objectContaining({ id: 'run-new' }), expect.objectContaining({ id: 'run-1' }))
  })

  it('knowledge retry refuses read-only, archived, active, wrong status, cancelled confirmation and changed Run', async () => {
    for (const overrides of [{ status: 'running' as const }, { workspaceStatus: 'archived' as const }, { knowledgeUnavailable: false }]) {
      const { task, actions, store } = setup()
      task.value = run({ status: 'succeeded', knowledgeUnavailable: true, ...overrides })
      const send = vi.spyOn(store, 'sendMessage')
      await expect(actions.retryKnowledge()).resolves.toBe(false)
      expect(send).not.toHaveBeenCalled()
    }
    const { task, actions, store } = setup(false)
    task.value = run({ status: 'succeeded', knowledgeUnavailable: true })
    const send = vi.spyOn(store, 'sendMessage')
    await expect(actions.retryKnowledge()).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    const writable = setup()
    writable.task.value = run({ status: 'succeeded', knowledgeUnavailable: true })
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await expect(writable.actions.retryKnowledge()).resolves.toBe(false)
    vi.mocked(ElMessageBox.confirm).mockImplementationOnce(async () => {
      writable.task.value = run({ id: 'changed' })
      return 'confirm' as never
    })
    await expect(writable.actions.retryKnowledge()).resolves.toBe(false)
  })

  it('stops after confirmation', async () => {
    const { actions, store } = setup()
    const cancel = vi.spyOn(store, 'cancelTask').mockResolvedValue(undefined as never)
    await actions.stopRun()
    expect(cancel).toHaveBeenCalledWith('run-1')
    expect(actions.stopping.value).toBe(false)
  })

  it('references at most five results once each and clears them on another session', async () => {
    const { task, actions } = setup()
    for (const id of ['a', 'a', 'b', 'c', 'd', 'e', 'f']) actions.continueEditing(file(id))
    expect(actions.referencedArtifacts.value.map(item => item.fileId)).toEqual(['file-a', 'file-b', 'file-c', 'file-d', 'file-e'])
    actions.removeReferencedArtifact('file-b')
    expect(actions.referencedArtifacts.value).toHaveLength(4)
    actions.continueEditing({ ...file('g'), canReference: false })
    expect(actions.referencedArtifacts.value).toHaveLength(4)

    task.value = run({ sessionId: 'session-2' })
    await nextTick()
    expect(actions.referencedArtifacts.value).toEqual([])
  })

  it('keeps files picked before the newest round has loaded, and adds picks once each', async () => {
    const { task, actions } = setup()
    task.value = undefined
    await nextTick()
    actions.addReferences([{ fileId: 'f-1', name: '制度.pdf', version: null }])
    actions.addReferences([{ fileId: 'f-1', name: '制度.pdf', version: null }, { fileId: 'f-2', name: '明细.xlsx', version: null }])
    task.value = run({ sessionId: 'session-1' })
    await nextTick()
    expect(actions.referencedArtifacts.value.map(item => item.fileId)).toEqual(['f-1', 'f-2'])
  })
})
