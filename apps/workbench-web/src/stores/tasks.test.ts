import { ApiError } from '@dsh-work/ui-core'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TaskResult, TaskRun } from '../types/domain'

const api = vi.hoisted(() => ({
  getTasks: vi.fn(),
  createSession: vi.fn(),
  setSessionKnowledgeBases: vi.fn(),
  uploadSessionFile: vi.fn(),
  deleteSessionFile: vi.fn(),
  startRun: vi.fn(),
  cancelRun: vi.fn(),
  retryRun: vi.fn(),
  deleteSession: vi.fn(),
  getRun: vi.fn(),
  runEventsUrl: vi.fn((runId: string) => `/events/${runId}`),
  workspaceSessionEventsUrl: vi.fn((workspaceId: string) => `/session-events/${workspaceId}`),
}))

const report = vi.hoisted(() => vi.fn())

vi.mock('../api/client', () => ({ workbenchApi: api }))
vi.mock('@dsh-work/ui-core', async original => ({ ...await original<typeof import('@dsh-work/ui-core')>(), errorReporter: () => ({ report }) }))

class FakeEventSource {
  static instances: FakeEventSource[] = []
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  readonly listeners = new Map<string, (event: MessageEvent<string>) => void>()
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null
  closed = false
  readyState = FakeEventSource.OPEN

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    this.listeners.set(type, listener as (event: MessageEvent<string>) => void)
  }

  close() {
    this.closed = true
    this.readyState = FakeEventSource.CLOSED
  }

  open() {
    this.readyState = FakeEventSource.OPEN
    this.onopen?.()
  }

  /** 应答不是 200：浏览器关闭连接，不再自动重连。 */
  reject() {
    this.readyState = FakeEventSource.CLOSED
    this.onerror?.()
  }

  emit(type: string, payload: unknown) {
    this.listeners.get(type)?.({ data: JSON.stringify(payload) } as MessageEvent<string>)
  }
}

const baseTask: TaskRun = {
  id: 'run-001',
  title: '库存分析',
  prompt: '分析库存',
  status: 'running',
  attemptId: 'attempt-001',
  workspaceId: 'ws-supply',
  workspaceName: '供应链经营分析',
  workspaceType: 'team',
  workspaceStatus: 'active',
  sessionId: 'session-001',
  agentVersion: 'assistant@1.0.0',
  createdAt: '刚刚',
  updatedAt: '刚刚',
  owner: '林岚',
  requestedBy: 'user-1',
  messages: [],
  steps: [],
  attachments: [],
  result: {
    version: 'task-result/v1',
    runId: 'run-001',
    attemptId: 'attempt-001',
    execution: 'running',
    outcome: 'pending',
    summary: '执行进行中，业务结果尚未生成。',
    primaryOutput: null,
    receipts: [],
    pendingItems: [],
    sources: [],
    artifacts: [],
    error: null,
    evidence: {
      stopReason: null,
      toolCalls: null,
      toolResults: null,
      artifactsClaimed: null,
      artifactsRegistered: 0,
      inputTokens: null,
      outputTokens: null,
      elapsedMs: null,
      outputTruncated: false,
      interrupted: null,
    },
    completedAt: null,
  } satisfies TaskResult,
}

describe('task store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    api.getTasks.mockResolvedValue([])
    api.deleteSession.mockResolvedValue({ sessionId: 'session-001', title: '库存分析', archived: true })
    api.deleteSessionFile.mockResolvedValue({ id: 'file-001', removed: true })
  })

  it('creates a server Session and Run, then subscribes to persisted events', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.startRun.mockResolvedValue(baseTask)
    const store = useTaskStore()

    const created = await store.createTask('分析库存', [], 'ws-supply')

    expect(api.createSession).toHaveBeenCalledWith({
      title: '分析库存',
      workspaceId: 'ws-supply',
    })
    expect(api.startRun).toHaveBeenCalledWith('session-001', expect.objectContaining({
      prompt: '分析库存',
      fileIds: [],
    }))
    expect(created.id).toBe('run-001')
    expect(store.tasks[0]?.id).toBe('run-001')
    expect(FakeEventSource.instances[0]?.url).toBe('/events/run-001')
  })

  it('shows five distinct conversations after loading repeated Runs from the server', async () => {
    const { useTaskStore } = await import('./tasks')
    const latest = { ...baseTask, id: 'run-latest', status: 'succeeded' as const }
    const older = Array.from({ length: 6 }, (_, index) => ({
      ...latest, id: `run-older-${index}`,
    }))
    const others = Array.from({ length: 5 }, (_, index) => ({
      ...latest, id: `run-other-${index}`, sessionId: `session-other-${index}`,
    }))
    api.getTasks.mockResolvedValue([latest, ...older, ...others])
    const store = useTaskStore()
    await store.load()

    expect(store.recentTasks.map(task => task.id)).toEqual([
      'run-latest', 'run-other-0', 'run-other-1', 'run-other-2', 'run-other-3',
    ])
    expect(store.getTask('run-older-0')).toBeDefined()
  })

  it('updates and moves the existing conversation on consecutive messages without adding sidebar entries', async () => {
    const { useTaskStore } = await import('./tasks')
    const initial = { ...baseTask, status: 'succeeded' as const }
    const other = { ...initial, id: 'run-other', sessionId: 'session-other' }
    api.getTasks.mockResolvedValue([other, initial])
    const store = useTaskStore()
    await store.load()

    for (const id of ['run-followup-1', 'run-followup-2']) {
      api.startRun.mockResolvedValue({ ...baseTask, id, status: 'queued', updatedAt: '刚刚' })
      await store.sendMessage(store.recentTasks.find(task => task.sessionId === baseTask.sessionId)!.id, '继续分析', [])
      expect(store.recentTasks.map(task => task.id)).toEqual([id, other.id])
      expect(store.recentTasks[0]).toMatchObject({ status: 'queued', updatedAt: '刚刚' })
    }
    expect(api.createSession).not.toHaveBeenCalled()
    expect(api.startRun).toHaveBeenLastCalledWith(baseTask.sessionId, expect.objectContaining({ prompt: '继续分析' }))

    // A late refresh for an earlier Run must not replace the latest conversation entry.
    api.getRun.mockResolvedValue({ ...initial, updatedAt: '刚刚' })
    await store.refreshRun(initial.id)
    expect(store.recentTasks.map(task => task.id)).toEqual(['run-followup-2', other.id])
    expect(store.getTask(initial.id)).toBeDefined()
  })

  it('启动时的执行列表后到时，不盖掉已读到的详情（列表不带草稿、推荐等卡片）', async () => {
    const { useTaskStore } = await import('./tasks')
    const listed = (id: string): TaskRun => ({ ...structuredClone(baseTask), id, sessionId: `session-${id}`, status: 'succeeded' })
    const detail = (id: string): TaskRun => ({ ...listed(id), messages: [{ id: 'reply', role: 'assistant', content: '草稿已生成', createdAt: '刚刚' }] })
    let arrive!: (tasks: TaskRun[]) => void
    api.getTasks.mockReturnValueOnce(new Promise<TaskRun[]>((resolve) => { arrive = resolve }))
    const store = useTaskStore()
    const loading = store.load()
    api.getRun.mockImplementation((id: string) => Promise.resolve(detail(id)))
    await store.refreshRun('run-listed')
    await store.refreshRun('run-older')
    arrive([listed('run-other'), listed('run-listed')])
    await loading
    expect(store.tasks.map(task => task.id)).toEqual(['run-older', 'run-other', 'run-listed'])
    expect(store.getTask('run-listed')?.messages).toHaveLength(1)
    expect(store.getTask('run-older')?.messages).toHaveLength(1)
  })

  it('EX-STATE-01: keeps a cached conversation when a refresh fails temporarily, drops it once it is missing', async () => {
    const { useTaskStore } = await import('./tasks')
    api.getTasks.mockResolvedValue([structuredClone(baseTask)])
    const store = useTaskStore()
    await store.load()

    api.getRun.mockRejectedValueOnce(Object.assign(new Error('服务暂时不可用'), { status: 503 }))
    await expect(store.refreshRun(baseTask.id)).rejects.toThrow('服务暂时不可用')
    expect(store.getTask(baseTask.id)).toBeDefined()

    api.getRun.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(store.refreshRun(baseTask.id)).rejects.toThrow('Failed to fetch')
    expect(store.getTask(baseTask.id)).toBeDefined()

    api.getRun.mockRejectedValueOnce(Object.assign(new Error('不存在'), { status: 404 }))
    await expect(store.refreshRun(baseTask.id)).rejects.toThrow('不存在')
    expect(store.getTask(baseTask.id)).toBeUndefined()
  })

  it('discards uploaded session files when Run creation is rejected', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.uploadSessionFile.mockResolvedValue({ id: 'file-001' })
    api.startRun.mockRejectedValue(new Error('prompt 不能为空'))
    const store = useTaskStore()

    await expect(store.createTask('分析库存', [new File(['x'], 'input.txt')], 'ws-supply'))
      .rejects.toThrow('prompt 不能为空')

    expect(api.deleteSessionFile).toHaveBeenCalledWith('session-001', 'file-001')
  })

  it('discards successfully uploaded session files when another attachment upload fails', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.uploadSessionFile
      .mockResolvedValueOnce({ id: 'file-001' })
      .mockRejectedValueOnce(new ApiError({
        code: 'invalid_request', message: 'Excel 单元格过多', traceId: 'trace-upload', suggestion: '拆分文件',
      }, 422, '', ''))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const store = useTaskStore()

    await expect(store.createTask('分析库存', [
      new File(['ok'], 'input.txt'),
      new File(['bad'], 'broken.txt'),
      new File(['bad'], 'offline.xlsx'),
    ], 'ws-supply')).rejects.toMatchObject({
      message: '文件上传失败：broken.txt（Excel 单元格过多）；offline.xlsx',
      traceId: 'trace-upload', suggestion: '拆分文件', code: 'invalid_request',
    })

    expect(api.deleteSessionFile).toHaveBeenCalledWith('session-001', 'file-001')
    expect(api.startRun).not.toHaveBeenCalled()
  })

  it('removes the new empty conversation and keeps the server reason when an attachment is rejected', async () => {
    const { ApiError } = await import('@dsh-work/ui-core')
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.uploadSessionFile
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new ApiError({
        code: 'invalid_request', message: '文件内容过大：单个工作表展开后约 40 MB，上限 32 MB', suggestion: '请减少内容后重新上传。', traceId: 'trace-1',
      }, 422, '', ''))
    api.deleteSession.mockResolvedValue({})
    const store = useTaskStore()

    await expect(store.createTask('分析库存', [new File(['a'], 'a.txt'), new File(['b'], '明细.xlsx')])).rejects.toMatchObject({
      message: '文件上传失败：a.txt；明细.xlsx（文件内容过大：单个工作表展开后约 40 MB，上限 32 MB）',
      suggestion: '请减少内容后重新上传。',
      code: 'invalid_request',
      traceId: 'trace-1',
    })
    expect(api.deleteSession).toHaveBeenCalledWith('session-001')
  })

  it('keeps the conversation when the Run outcome is unknown or the conversation already existed', async () => {
    const { useTaskStore } = await import('./tasks')
    const store = useTaskStore()
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.startRun.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(store.createTask('分析库存', [])).rejects.toThrow('Failed to fetch')

    api.uploadSessionFile.mockRejectedValueOnce(new Error('上传失败'))
    await expect(store.startRunWithSessionFiles('session-existing', { prompt: '继续', attachments: [new File(['a'], 'a.txt')] })).rejects.toThrow('文件上传失败')
    expect(api.deleteSession).not.toHaveBeenCalled()
  })

  it('binds an authorized workspace file id to the immutable Run input', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-001' })
    api.startRun.mockResolvedValue(baseTask)
    const store = useTaskStore()

    await store.createTask('分析共享文件', [], 'ws-supply', '供应链经营分析', undefined, ['file-workspace-001'])

    expect(api.startRun).toHaveBeenCalledWith('session-001', expect.objectContaining({
      fileIds: ['file-workspace-001'],
    }))
  })

  it('binds the team Agent member association when starting a conversation from an Agent row', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-agent-001', workspaceId: 'ws-team' })
    api.startRun.mockResolvedValue({ ...baseTask, sessionId: 'session-agent-001', workspaceId: 'ws-team' })
    const store = useTaskStore()

    await store.createTask(
      '分析订单波动',
      [],
      'ws-team',
      '供应链团队',
      undefined,
      [],
      undefined,
      'wam-001',
    )

    // TW-10：会话保持未绑定的共享讨论形态，成员关联随首条触发消息进入 startRun。
    expect(api.createSession).toHaveBeenCalledWith({
      title: '分析订单波动',
      workspaceId: 'ws-team',
    })
    expect(api.startRun).toHaveBeenCalledWith('session-agent-001', expect.objectContaining({
      workspaceAgentMemberId: 'wam-001',
    }))
  })

  it('omits the team Agent member association for personal conversations (AC-23)', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-personal-002', workspaceId: 'ws-personal-U00001' })
    api.startRun.mockResolvedValue(baseTask)
    const store = useTaskStore()

    await store.createTask('整理个人材料', [], undefined, undefined, undefined, [], undefined, undefined)

    expect(api.createSession).toHaveBeenCalledWith({ title: '整理个人材料' })
  })

  it('binds the selected Skill to the new Session while keeping the DSH run API unchanged', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-skill-001' })
    api.startRun.mockResolvedValue({ ...baseTask, sessionId: 'session-skill-001' })
    const store = useTaskStore()

    await store.createTask('分析本月订单交付风险', [], undefined, undefined, undefined, [], 'order-analysis@1.3.0')

    expect(api.createSession).toHaveBeenCalledWith({
      title: '分析本月订单交付风险',
      skillId: 'order-analysis@1.3.0',
    })
    expect(api.startRun).toHaveBeenCalledWith('session-skill-001', expect.objectContaining({
      prompt: '分析本月订单交付风险',
      fileIds: [],
    }))
  })

  it('lets the server choose the personal workspace when the caller omits a workspace', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'session-personal-001', workspaceId: 'ws-personal-U00001' })
    api.startRun.mockResolvedValue({
      ...baseTask,
      sessionId: 'session-personal-001',
      workspaceId: 'ws-personal-U00001',
      workspaceName: '我的空间',
    })
    const store = useTaskStore()

    await store.createTask('整理个人材料', [])

    expect(api.createSession).toHaveBeenCalledWith({ title: '整理个人材料' })
  })

  it('projects durable permission requests as administrator approval without employee actions', async () => {
    const { useTaskStore } = await import('./tasks')
    const approvalTask = { ...structuredClone(baseTask), id: 'run-approval-001' }
    api.getTasks.mockResolvedValue([approvalTask])
    const store = useTaskStore()
    await store.load()

    FakeEventSource.instances[0]?.emit('approval.required', {
      event_id: 'event-approval-1',
      run_id: 'run-approval-001',
      attempt_id: 'attempt-001',
      sequence: 1,
      event_type: 'approval.required',
      occurred_at: new Date().toISOString(),
      display_message: '请求 read 权限',
      safe_metadata: { tool_name: 'read', approval_id: 'approval-001', checkpoint_id: 'checkpoint-001' },
      trace_id: 'trace-001',
    })
    await Promise.resolve()

    expect(store.tasks[0]?.status).toBe('awaiting_approval')
    expect(store.tasks[0]?.approval).toMatchObject({
      object: '工具 read',
      toolName: 'read',
      nextStep: expect.stringContaining('平台管理员'),
    })
    expect(Object.keys(store)).not.toContain('approveTask')
  })

  it('keeps a stopped Run terminal when snapshots lag behind the terminal event', async () => {
    const { useTaskStore } = await import('./tasks')
    const running = { ...structuredClone(baseTask), status: 'running' as const }
    const cancelled = { ...running, status: 'cancelled' as const, updatedAt: '已落库' }
    api.getTasks.mockResolvedValue([structuredClone(running)])
    api.getRun.mockResolvedValueOnce(structuredClone(running)).mockResolvedValue(cancelled)
    api.cancelRun.mockResolvedValue(structuredClone(running))
    const store = useTaskStore()
    await store.load()
    store.subscribe(baseTask.id, true)
    const stream = FakeEventSource.instances.at(-1)

    stream?.emit('run.cancelled', {
      event_id: 'event-terminal',
      run_id: baseTask.id,
      attempt_id: baseTask.attemptId,
      sequence: 3,
      event_type: 'run.cancelled',
      occurred_at: new Date().toISOString(),
      display_message: '已取消',
      safe_metadata: {},
      trace_id: 'trace-terminal',
    })
    await new Promise(resolve => setTimeout(resolve, 130))
    expect(store.tasks[0]?.status).toBe('cancelled')

    await store.cancelTask(baseTask.id)
    expect(store.tasks[0]?.status).toBe('cancelled')

    await vi.waitFor(() => expect(store.tasks[0]?.updatedAt).toBe('已落库'), { timeout: 2000 })
    expect(api.getRun).toHaveBeenCalledTimes(2)
    expect(store.tasks[0]?.status).toBe('cancelled')
    expect(stream?.closed).toBe(true)
    api.getRun.mockReset()
  })

  it('keeps the new Attempt and its stream when retry happens during the terminal snapshot wait', async () => {
    const { useTaskStore } = await import('./tasks')
    const running = { ...structuredClone(baseTask), status: 'running' as const }
    const retrying = { ...structuredClone(baseTask), status: 'queued' as const, attemptId: 'attempt-002' }
    let resolveSnapshot: (task: TaskRun) => void = () => {}
    api.getTasks.mockResolvedValue([structuredClone(running)])
    api.getRun.mockReset()
    api.getRun.mockImplementationOnce(() => new Promise<TaskRun>((resolve) => { resolveSnapshot = resolve }))
    api.retryRun.mockResolvedValue(retrying)
    const store = useTaskStore()
    await store.load()
    store.subscribe(baseTask.id, true)

    FakeEventSource.instances.at(-1)?.emit('run.cancelled', {
      event_id: 'event-terminal-before-retry',
      run_id: baseTask.id,
      attempt_id: 'attempt-001',
      sequence: 3,
      event_type: 'run.cancelled',
      occurred_at: new Date().toISOString(),
      display_message: '已取消',
      safe_metadata: {},
      trace_id: 'trace-terminal',
    })
    await vi.waitFor(() => expect(api.getRun).toHaveBeenCalledTimes(1), { timeout: 1000 })

    await store.retryTask(baseTask.id)
    const retryStream = FakeEventSource.instances.at(-1)
    resolveSnapshot({ ...structuredClone(running), status: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, 350))

    expect(store.tasks[0]).toMatchObject({ status: 'queued', attemptId: 'attempt-002' })
    expect(retryStream?.closed).toBe(false)
    expect(api.getRun).toHaveBeenCalledTimes(1)
  })

  it('ignores terminal events from an old Attempt after retry and follows the new Attempt', async () => {
    const { useTaskStore } = await import('./tasks')
    const cancelled = { ...structuredClone(baseTask), status: 'cancelled' as const }
    const retrying = {
      ...structuredClone(baseTask),
      status: 'queued' as const,
      attemptId: 'attempt-002',
    }
    const completed = { ...retrying, status: 'succeeded' as const }
    api.getTasks.mockResolvedValue([cancelled])
    api.retryRun.mockResolvedValue(retrying)
    api.getRun.mockResolvedValue(completed)
    const store = useTaskStore()
    await store.load()

    await store.retryTask(baseTask.id)
    const stream = FakeEventSource.instances.at(-1)
    stream?.emit('run.cancelled', {
      event_id: 'event-old-terminal',
      run_id: baseTask.id,
      attempt_id: 'attempt-001',
      sequence: 3,
      event_type: 'run.cancelled',
      occurred_at: new Date().toISOString(),
      display_message: '旧 Attempt 已取消',
      safe_metadata: {},
      trace_id: 'trace-old',
    })
    expect(store.tasks[0]?.status).toBe('queued')

    stream?.emit('run.completed', {
      event_id: 'event-new-terminal',
      run_id: baseTask.id,
      attempt_id: 'attempt-002',
      sequence: 3,
      event_type: 'run.completed',
      occurred_at: new Date().toISOString(),
      display_message: '新 Attempt 已完成',
      safe_metadata: {},
      trace_id: 'trace-new',
    })
    await new Promise(resolve => setTimeout(resolve, 150))

    expect(api.getRun).toHaveBeenCalledWith(baseTask.id)
    expect(store.tasks[0]?.status).toBe('succeeded')
  })

  it('switches a waiting Run to its server-confirmed resumed Attempt before applying events', async () => {
    const { useTaskStore } = await import('./tasks')
    const waiting = {
      ...structuredClone(baseTask),
      status: 'awaiting_approval' as const,
      approval: {
        object: '工具 erp.update', reason: '等待管理员审批', nextStep: '审批后继续',
        toolName: 'erp.update',
      },
    }
    const resumed = {
      ...structuredClone(waiting),
      status: 'queued' as const,
      attemptId: 'attempt-resumed-002',
      approval: undefined,
    }
    api.getTasks.mockResolvedValue([waiting])
    api.getRun.mockResolvedValue(resumed)
    const store = useTaskStore()
    await store.load()

    FakeEventSource.instances[0]?.emit('run.started', {
      event_id: 'event-resumed-started',
      run_id: baseTask.id,
      attempt_id: 'attempt-resumed-002',
      sequence: 1,
      event_type: 'run.started',
      occurred_at: new Date().toISOString(),
      display_message: '恢复 Attempt 已开始',
      safe_metadata: {},
      trace_id: 'trace-resumed',
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(api.getRun).toHaveBeenCalledWith(baseTask.id)
    expect(store.tasks[0]?.attemptId).toBe('attempt-resumed-002')
    expect(store.tasks[0]?.status).toBe('running')

    FakeEventSource.instances[0]?.emit('run.failed', {
      event_id: 'event-late-old',
      run_id: baseTask.id,
      attempt_id: 'attempt-001',
      sequence: 99,
      event_type: 'run.failed',
      occurred_at: new Date().toISOString(),
      display_message: '旧 Attempt 迟到事件',
      safe_metadata: {},
      trace_id: 'trace-old',
    })
    await Promise.resolve()
    expect(store.tasks[0]?.status).toBe('running')
    store.reset()
  })

  it('serializes the first resumed Attempt events behind one authoritative refresh', async () => {
    const { useTaskStore } = await import('./tasks')
    const waiting = {
      ...structuredClone(baseTask),
      status: 'awaiting_approval' as const,
      approval: {
        object: '工具 erp.update', reason: '等待管理员审批', nextStep: '审批后继续',
        toolName: 'erp.update',
      },
    }
    const resumed = {
      ...structuredClone(waiting), status: 'queued' as const,
      attemptId: 'attempt-resumed-003', approval: undefined, messages: [],
    }
    let releaseRefresh!: (task: TaskRun) => void
    api.getTasks.mockResolvedValue([waiting])
    api.getRun.mockImplementation(() => new Promise<TaskRun>(resolve => { releaseRefresh = resolve }))
    const store = useTaskStore()
    await store.load()
    const stream = FakeEventSource.instances[0]

    stream?.emit('run.queued', {
      event_id: 'event-resumed-queued', run_id: baseTask.id, attempt_id: 'attempt-resumed-003',
      sequence: 1, event_type: 'run.queued', occurred_at: new Date().toISOString(),
      display_message: '恢复 Attempt 已排队', safe_metadata: {}, trace_id: 'trace-resumed',
    })
    stream?.emit('assistant.delta', {
      event_id: 'event-resumed-output', run_id: baseTask.id, attempt_id: 'attempt-resumed-003',
      sequence: 2, event_type: 'assistant.delta', occurred_at: new Date().toISOString(),
      display_message: '恢复后的回复', safe_metadata: {}, trace_id: 'trace-resumed',
    })
    stream?.emit('run.started', {
      event_id: 'event-resumed-started-2', run_id: baseTask.id, attempt_id: 'attempt-resumed-003',
      sequence: 3, event_type: 'run.started', occurred_at: new Date().toISOString(),
      display_message: '恢复 Attempt 已开始', safe_metadata: {}, trace_id: 'trace-resumed',
    })

    await vi.waitFor(() => expect(api.getRun).toHaveBeenCalledTimes(1))
    releaseRefresh(resumed)
    await vi.waitFor(() => {
      expect(store.tasks[0]?.status).toBe('running')
      expect(store.tasks[0]?.messages.at(-1)?.content).toBe('恢复后的回复')
    })
    expect(api.getRun).toHaveBeenCalledTimes(1)
    store.reset()
  })

  it('names the live reply after the run\'s colleague instead of falling back to dsh-work', async () => {
    const { useTaskStore } = await import('./tasks')
    api.getTasks.mockResolvedValue([{ ...structuredClone(baseTask), agentVersion: '呆滞物料分析智能体@1.0.0', messages: [] }])
    const store = useTaskStore()
    await store.load()
    const stream = FakeEventSource.instances[0]
    const event = (sequence: number, type: string, text: string) => ({
      event_id: `event-live-${sequence}`, run_id: baseTask.id, attempt_id: baseTask.attemptId,
      sequence, event_type: type, occurred_at: new Date().toISOString(),
      display_message: text, safe_metadata: {}, trace_id: 'trace-live',
    })

    stream?.emit('assistant.delta', event(1, 'assistant.delta', '我先激活技能。'))
    await vi.waitFor(() => expect(store.tasks[0]?.messages.at(-1)?.agentName).toBe('呆滞物料分析智能体'))
    stream?.emit('assistant.completed', event(2, 'assistant.completed', '分析完成'))
    await vi.waitFor(() => expect(store.tasks[0]?.messages.at(-1)?.content).toBe('分析完成'))
    expect(store.tasks[0]?.messages.filter(message => message.role === 'assistant')).toHaveLength(1)
    expect(store.tasks[0]?.messages.at(-1)?.agentName).toBe('呆滞物料分析智能体')
    store.reset()
  })

  it('leaves the live reply unnamed when only the dsh-work placeholder is known', async () => {
    const { useTaskStore } = await import('./tasks')
    api.getTasks.mockResolvedValue([{ ...structuredClone(baseTask), agentVersion: '', messages: [] }])
    const store = useTaskStore()
    await store.load()
    FakeEventSource.instances[0]?.emit('assistant.delta', {
      event_id: 'event-team-live', run_id: baseTask.id, attempt_id: baseTask.attemptId,
      sequence: 1, event_type: 'assistant.delta', occurred_at: new Date().toISOString(),
      display_message: '正在核对', safe_metadata: {}, trace_id: 'trace-team-live',
    })
    await vi.waitFor(() => expect(store.tasks[0]?.messages.at(-1)?.content).toBe('正在核对'))
    expect(store.tasks[0]?.messages.at(-1)?.agentName).toBeUndefined()
    store.reset()
  })

  it('deletes every Run in the archived conversation and closes their event streams', async () => {
    const { useTaskStore } = await import('./tasks')
    const secondRun = { ...structuredClone(baseTask), id: 'run-002', attemptId: 'attempt-002' }
    const otherConversation = {
      ...structuredClone(baseTask),
      id: 'run-003',
      attemptId: 'attempt-003',
      sessionId: 'session-002',
    }
    api.getTasks.mockResolvedValue([structuredClone(baseTask), secondRun, otherConversation])
    const store = useTaskStore()
    await store.load()

    await store.deleteConversation('session-001')

    expect(api.deleteSession).toHaveBeenCalledWith('session-001')
    expect(store.tasks.map(task => task.id)).toEqual(['run-003'])
    expect(FakeEventSource.instances.slice(0, 2).every(stream => stream.closed)).toBe(true)
    expect(FakeEventSource.instances[2]?.closed).toBe(false)
  })

  it('shares one workspace session stream across subscribers and bumps sessionActivity on events', async () => {
    const { useTaskStore } = await import('./tasks')
    const store = useTaskStore()

    store.subscribeWorkspaceSessions('ws-team')
    store.subscribeWorkspaceSessions('ws-team')
    store.subscribeWorkspaceSessions('ws-other')
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.instances[0]?.url).toBe('/session-events/ws-team')

    FakeEventSource.instances[0]?.emit('session.updated', {
      session_id: 's-1',
      activity_at: '2026-09-12T08:01:00.000Z',
    })
    expect(store.sessionActivity['s-1']).toMatch(/^updated:2026-09-12T08:01:00\.000Z:\d+$/)

    // 相同 activity_at 的连续事件也必须产生不同标记，否则视图 watch 不触发。
    FakeEventSource.instances[0]?.emit('session.updated', {
      session_id: 's-1',
      activity_at: '2026-09-12T08:01:00.000Z',
    })
    expect(store.sessionActivity['s-1']).not.toBe('updated:2026-09-12T08:01:00.000Z:1')
    expect(store.sessionActivity['s-1']).toMatch(/^updated:2026-09-12T08:01:00\.000Z:2$/)

    FakeEventSource.instances[0]?.emit('session.archived', { session_id: 's-2' })
    expect(store.sessionActivity['s-2']).toMatch(/^archived:/)
    // 空间级标记只记在事件所属的空间上，其他空间的视图不被惊动。
    expect(store.workspaceActivity['ws-team']).toBe(store.sessionActivity['s-2'])
    expect(store.workspaceActivity['ws-other']).toBeUndefined()

    // 引用计数归零才关闭连接。
    store.unsubscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances[0]?.closed).toBe(false)
    store.unsubscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances[0]?.closed).toBe(true)
    expect(FakeEventSource.instances[1]?.closed).toBe(false)
  })

  it('rebuilds a CLOSED workspace session stream in place instead of stacking refs on a dead connection', async () => {
    const { useTaskStore } = await import('./tasks')
    const store = useTaskStore()

    store.subscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances).toHaveLength(1)

    FakeEventSource.instances[0]!.reject()
    expect(FakeEventSource.instances[0]?.closed).toBe(true)

    // 新订阅者不得挂在死连接上，也不用等到下一次重连：同一条目原地重建，引用计数随订阅关系延续。
    store.subscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances).toHaveLength(2)
    expect(FakeEventSource.instances[1]?.url).toBe('/session-events/ws-team')
    expect(FakeEventSource.instances[1]?.readyState).toBe(FakeEventSource.OPEN)

    // 新连接照常投递事件。
    FakeEventSource.instances[1]?.emit('session.updated', {
      session_id: 's-9',
      activity_at: '2026-09-12T08:02:00.000Z',
    })
    expect(store.sessionActivity['s-9']).toMatch(/^updated:/)

    // 两个订阅者各退一次才关闭新连接。
    store.unsubscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances[1]?.closed).toBe(false)
    store.unsubscribeWorkspaceSessions('ws-team')
    expect(FakeEventSource.instances[1]?.closed).toBe(true)
  })

  it('drops the pushed auto-reply prompt once the stream is closed, until it is connected again', async () => {
    const { useTaskStore } = await import('./tasks')
    const store = useTaskStore()
    store.subscribeWorkspaceSessions('ws-team')
    const stream = FakeEventSource.instances[0]!
    const searching = { text: '群助手正在查找解答…', searching: true }
    stream.emit('auto_reply.prompt', { prompt: searching })
    expect(store.autoReplyPrompts).toEqual({ 'ws-team': searching })

    // 浏览器自己会重连的断开：保留，重连后服务端重新推送。
    stream.readyState = FakeEventSource.CONNECTING
    stream.onerror?.()
    expect(store.autoReplyPrompts).toEqual({ 'ws-team': searching })
    expect(store.closedWorkspaceStreams.has('ws-team')).toBe(false)

    stream.reject()
    expect(store.autoReplyPrompts).toEqual({})
    expect(store.closedWorkspaceStreams.has('ws-team')).toBe(true)
    // 正在重连、还没连上：不恢复，否则每试一次提示就闪一下。
    store.subscribeWorkspaceSessions('ws-team')
    expect(store.closedWorkspaceStreams.has('ws-team')).toBe(true)
    FakeEventSource.instances[1]!.open()
    expect(store.closedWorkspaceStreams.has('ws-team')).toBe(false)
    store.reset()
  })

  describe('应答不是 200、浏览器不再重连时', () => {
    const seconds = (value: number) => vi.advanceTimersByTimeAsync(value * 1000)
    const latest = () => FakeEventSource.instances.at(-1)!

    beforeEach(() => { vi.useFakeTimers() })
    afterEach(async () => {
      const { useTaskStore } = await import('./tasks')
      useTaskStore().reset()
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
    })

    it('空间活动流按 3、6、12、24、30 秒重连，连上后整体重取并重新计时', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      store.subscribeWorkspaceSessions('ws-down', '2026-12-26T08:00:00.000Z')
      latest().open()
      expect(store.workspaceActivity['ws-down']).toBeUndefined()

      latest().reject()
      let connections = 1
      for (const delay of [3, 6, 12, 24, 30, 30]) {
        await seconds(delay - 1)
        expect(FakeEventSource.instances).toHaveLength(connections)
        await seconds(1)
        connections += 1
        expect(FakeEventSource.instances).toHaveLength(connections)
        expect(store.closedWorkspaceStreams.has('ws-down')).toBe(true)
        if (connections < 7) latest().reject()
      }
      expect(api.workspaceSessionEventsUrl).toHaveBeenLastCalledWith('ws-down', '2026-12-26T08:00:00.000Z')

      latest().open()
      expect(store.closedWorkspaceStreams.has('ws-down')).toBe(false)
      expect(store.sessionActivity['*']).toMatch(/^resync:/)
      expect(store.workspaceActivity['ws-down']).toBe(store.sessionActivity['*'])

      latest().reject()
      await seconds(3)
      expect(FakeEventSource.instances).toHaveLength(8)
    })

    it('第一次就没连上的，连上后同样整体重取', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      store.subscribeWorkspaceSessions('ws-first')
      latest().reject()
      await seconds(3)
      latest().open()
      expect(store.workspaceActivity['ws-first']).toMatch(/^resync:/)
    })

    it('重连不改变订阅数：两个订阅者都离开才关闭，离开后不再重连', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      store.subscribeWorkspaceSessions('ws-shared')
      store.subscribeWorkspaceSessions('ws-shared')
      latest().reject()
      await seconds(3)
      latest().open()
      store.unsubscribeWorkspaceSessions('ws-shared')
      expect(latest().closed).toBe(false)

      latest().reject()
      store.unsubscribeWorkspaceSessions('ws-shared')
      await seconds(60)
      expect(FakeEventSource.instances).toHaveLength(2)
      expect(store.closedWorkspaceStreams.has('ws-shared')).toBe(false)
    })

    it('等待期间有新订阅时立即重连，且只有一条连接', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      store.subscribeWorkspaceSessions('ws-again')
      latest().reject()
      store.subscribeWorkspaceSessions('ws-again')
      expect(FakeEventSource.instances).toHaveLength(2)
      latest().open()
      await seconds(60)
      expect(FakeEventSource.instances).toHaveLength(2)
    })

    it('运行事件流重连前先重取这次运行：正文不重复，新 Attempt 的进度继续显示', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      const task = (attemptId: string) => ({ ...structuredClone(baseTask), id: 'run-drop', attemptId })
      const delta = (attemptId: string, text: string) => latest().emit('assistant.delta', {
        event_id: `event-${attemptId}`, run_id: 'run-drop', attempt_id: attemptId, sequence: 1, event_type: 'assistant.delta',
        occurred_at: '2026-12-26T08:00:00.000Z', display_message: text, safe_metadata: {}, trace_id: 'trace-drop',
      })
      store.upsert(task('attempt-1'))
      store.subscribe('run-drop')
      latest().open()
      delta('attempt-1', '库存')
      await seconds(0)

      // 后端还没起来：重取失败，继续等。
      api.getRun.mockRejectedValueOnce(new Error('bad gateway'))
      latest().reject()
      await seconds(3)
      expect(FakeEventSource.instances).toHaveLength(1)
      expect(store.getTask('run-drop')?.messages.map(item => item.content)).toEqual(['库存'])

      api.getRun.mockResolvedValue(task('attempt-1'))
      await seconds(6)
      expect(FakeEventSource.instances).toHaveLength(2)
      latest().open()
      delta('attempt-1', '库存')
      await seconds(0)
      expect(store.getTask('run-drop')?.messages.map(item => item.content)).toEqual(['库存'])

      api.getRun.mockResolvedValue(task('attempt-2'))
      latest().reject()
      await seconds(3)
      latest().open()
      delta('attempt-2', '重新分析')
      await seconds(0)
      expect(store.getTask('run-drop')?.messages.map(item => item.content)).toEqual(['重新分析'])
    })

    it('断开期间已结束的运行显示结果，不再重连；已无权查看的移出，不再重试', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      const task = (id: string, status: TaskRun['status'] = 'running') => ({ ...structuredClone(baseTask), id, status })
      store.upsert(task('run-ended'))
      store.subscribe('run-ended')
      api.getRun.mockResolvedValueOnce(task('run-ended', 'failed'))
      latest().reject()
      await seconds(3)
      expect(store.getTask('run-ended')?.status).toBe('failed')

      store.upsert(task('run-denied'))
      store.subscribe('run-denied')
      api.getRun.mockRejectedValueOnce(Object.assign(new Error('无权访问'), { status: 403 }))
      latest().reject()
      await seconds(3)
      expect(store.getTask('run-denied')).toBeUndefined()

      const calls = api.getRun.mock.calls.length
      await seconds(120)
      expect(FakeEventSource.instances).toHaveLength(2)
      expect(api.getRun).toHaveBeenCalledTimes(calls)
    })

    describe('重取还没返回时', () => {
      const run = (attemptId: string, status: TaskRun['status']) => ({ ...structuredClone(baseTask), id: 'run-late', attemptId, status })
      /** 断线 3 秒后发出重取，返回放行它的函数。 */
      async function dropAndHold() {
        const { useTaskStore } = await import('./tasks')
        const store = useTaskStore()
        store.upsert(run('attempt-1', 'running'))
        store.subscribe('run-late')
        let release!: (task: TaskRun) => void
        let refuse!: (cause: Error) => void
        api.getRun.mockReturnValueOnce(new Promise<TaskRun>((resolve, reject) => { release = resolve; refuse = reject }))
        latest().reject()
        await seconds(3)
        return { store, release, refuse }
      }

      it('停止后重新执行：迟到的结果不盖掉新的执行', async () => {
        const { store, release } = await dropAndHold()
        api.cancelRun.mockResolvedValue(run('attempt-1', 'cancelled'))
        await store.cancelTask('run-late')
        api.retryRun.mockResolvedValue(run('attempt-2', 'queued'))
        await store.retryTask('run-late')
        release(run('attempt-1', 'cancelled'))
        await seconds(0)
        expect(store.getTask('run-late')).toMatchObject({ attemptId: 'attempt-2', status: 'queued' })
        expect(latest().closed).toBe(false)
      })

      it('重新执行后迟到的 404 不移出新的执行', async () => {
        const { store, refuse } = await dropAndHold()
        api.retryRun.mockResolvedValue(run('attempt-2', 'queued'))
        await store.retryTask('run-late')
        refuse(Object.assign(new Error('不存在'), { status: 404 }))
        await seconds(0)
        expect(store.getTask('run-late')?.attemptId).toBe('attempt-2')
        expect(latest().closed).toBe(false)
      })

      it('删除对话：迟到的结果不让它重新出现', async () => {
        const { store, release } = await dropAndHold()
        await store.deleteConversation('session-001')
        release(run('attempt-1', 'failed'))
        await seconds(60)
        expect(store.getTask('run-late')).toBeUndefined()
        expect(FakeEventSource.instances).toHaveLength(1)
      })

      it('别处已重取并订阅：迟到的结果不冲掉已显示的正文', async () => {
        const { store, release } = await dropAndHold()
        api.getRun.mockResolvedValueOnce(run('attempt-1', 'running'))
        await store.refreshRun('run-late')
        const delta = (text: string) => latest().emit('assistant.delta', {
          event_id: `event-${text}`, run_id: 'run-late', attempt_id: 'attempt-1', sequence: 1, event_type: 'assistant.delta',
          occurred_at: '2026-12-26T08:00:00.000Z', display_message: text, safe_metadata: {}, trace_id: 'trace-late',
        })
        delta('前半段')
        await seconds(0)
        release(run('attempt-1', 'running'))
        await seconds(0)
        delta('后半段')
        await seconds(0)
        expect(store.getTask('run-late')?.messages.at(-1)?.content).toBe('前半段后半段')
      })
    })

    it('运行事件流四次都没重连上时上报一次', async () => {
      const { useTaskStore } = await import('./tasks')
      const store = useTaskStore()
      store.upsert({ ...structuredClone(baseTask), id: 'run-lost' })
      store.subscribe('run-lost')
      api.getRun.mockRejectedValue(new Error('bad gateway'))
      latest().reject()
      await seconds(3 + 6 + 12)
      expect(report).not.toHaveBeenCalled()
      await seconds(24 + 300)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stream', runId: 'run-lost' }))
      // 对话删除或账号切换后停止。
      store.reset()
      const calls = api.getRun.mock.calls.length
      await seconds(120)
      expect(api.getRun).toHaveBeenCalledTimes(calls)
    })
  })

  it('measures the clock offset from live events and keeps it across refreshes (EX-PROGRESS-01)', async () => {
    const { useTaskStore } = await import('./tasks')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-10-17T12:00:00.000Z'))
      // 其他用例把共享的 baseTask 直接交给 store，可能已带上时钟差；这里从一份干净的副本开始。
      const fresh = (): TaskRun => ({
        ...structuredClone(baseTask),
        clockOffsetMs: undefined,
        steps: [{
          id: 'event-started-old', title: '正在调用工具', detail: '', status: 'running', tool: 'read',
          callId: 'call-old', event: 'tool.started', at: '2026-10-17T11:59:20.000Z', startedAt: '2026-10-17T11:59:20.000Z',
        }],
      })
      api.getTasks.mockResolvedValue([fresh()])
      const store = useTaskStore()
      await store.load()
      expect(store.tasks[0]?.clockOffsetMs).toBeUndefined()

      // 本机时钟比服务端快 5 秒：事件发生于 12:00:35，本机在 12:00:40 收到。
      vi.setSystemTime(new Date('2026-10-17T12:00:40.000Z'))
      // 先到的是重放：快照里已有的工具调用（40 秒前开始），不能拿来测时钟差。
      FakeEventSource.instances[0]?.emit('tool.started', {
        event_id: 'event-started-old', run_id: 'run-001', attempt_id: 'attempt-001', sequence: 2,
        event_type: 'tool.started', occurred_at: '2026-10-17T11:59:20.000Z', display_message: 'read：正在调用',
        safe_metadata: { call_id: 'call-old', tool_name: 'read' }, trace_id: 'trace-001',
      })
      await Promise.resolve()
      expect(store.tasks[0]?.clockOffsetMs).toBeUndefined()
      FakeEventSource.instances[0]?.emit('approval.resolved', {
        event_id: 'event-live-1', run_id: 'run-001', attempt_id: 'attempt-001', sequence: 3,
        event_type: 'approval.resolved', occurred_at: '2026-10-17T12:00:35.000Z', display_message: '已允许本次操作',
        safe_metadata: {}, trace_id: 'trace-001',
      })
      // vi.waitFor 在假时钟下每次轮询都会推进时钟，因此只断言落在合理区间。
      await vi.waitFor(() => expect(store.tasks[0]?.clockOffsetMs).toBeGreaterThanOrEqual(5_000))
      const measured = store.tasks[0]!.clockOffsetMs!
      expect(measured).toBeLessThan(6_000)

      api.getRun.mockResolvedValue(fresh())
      await store.refreshRun('run-001')
      expect(store.tasks[0]?.clockOffsetMs).toBe(measured)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a tool call live and updates the same row when its result arrives (EX-01)', async () => {
    const { useTaskStore } = await import('./tasks')
    // 事件流登记在模块级、跨用例保留，因此用独立的 Run，避免沿用其他用例未关闭的流。
    api.getTasks.mockResolvedValue([{ ...structuredClone(baseTask), id: 'run-tool-live', status: 'running', attemptId: 'attempt-001', steps: [] }])
    const store = useTaskStore()
    await store.load()
    const stream = FakeEventSource.instances.find((item) => item.url === '/events/run-tool-live')
    expect(stream).toBeDefined()
    const emit = (eventType: string, eventId: string, display: string, metadata: Record<string, unknown>, occurredAt = new Date().toISOString()) =>
      stream?.emit(eventType, {
        event_id: eventId, run_id: 'run-tool-live', attempt_id: 'attempt-001', sequence: 1, event_type: eventType,
        occurred_at: occurredAt, display_message: display, safe_metadata: metadata, trace_id: 'trace-001',
      })

    emit('tool.started', 'event-start-read', 'read：正在调用', { call_id: 'call-read', tool_name: 'read', status: 'running', live: true }, '2026-10-28T10:00:11.000Z')
    await vi.waitFor(() => expect(store.tasks[0]?.steps).toHaveLength(1))
    expect(store.tasks[0]?.steps[0]).toMatchObject({
      id: 'tool-call-call-read', title: '正在调用工具', status: 'running', tool: 'read',
      event: 'tool.started', startedAt: '2026-10-28T10:00:11.000Z',
    })

    emit('tool.completed', 'event-done-read', 'read：调用失败，工具返回失败', { call_id: 'call-read', tool_name: 'read', status: 'failed', live: true }, '2026-10-28T10:00:13.000Z')
    await vi.waitFor(() => expect(store.tasks[0]?.steps[0]?.status).toBe('failed'))
    expect(store.tasks[0]?.steps).toHaveLength(1)
    // EX-PROGRESS-01：结果原地替代后保留开始时间，结束时间取结果事件，供计算该步耗时。
    expect(store.tasks[0]?.steps[0]).toMatchObject({
      id: 'tool-call-call-read', title: '工具调用失败', detail: 'read：调用失败，工具返回失败',
      event: 'tool.completed', startedAt: '2026-10-28T10:00:11.000Z', at: '2026-10-28T10:00:13.000Z',
    })

    // 结束时由会话日志补齐、从未实时开始的调用照常追加一行。
    emit('tool.completed', 'event-done-fetch', 'web_fetch：未收到调用结果', { call_id: 'call-fetch', tool_name: 'web_fetch', status: 'unknown' })
    await vi.waitFor(() => expect(store.tasks[0]?.steps).toHaveLength(2))
    expect(store.tasks[0]?.steps[1]).toMatchObject({ id: 'event-done-fetch', status: 'pending' })
  })

  it('merges live tool events into the snapshot row of the same call across a reconnect (EX-01)', async () => {
    const { useTaskStore } = await import('./tasks')
    // 快照中的步骤 id 是服务端事件 id，与实时行的 id 不同；合并只依据 callId。
    api.getTasks.mockResolvedValue([{
      ...structuredClone(baseTask), id: 'run-tool-snapshot', status: 'running', attemptId: 'attempt-001',
      steps: [
        { id: 'event-start-grep', title: '正在调用工具', detail: 'grep：正在调用', status: 'running', tool: 'grep', callId: 'call-grep' },
        { id: 'event-done-read', title: '调用工具', detail: 'read：调用成功', status: 'succeeded', tool: 'read', callId: 'call-read' },
      ],
    }])
    const store = useTaskStore()
    await store.load()
    const stream = FakeEventSource.instances.find((item) => item.url === '/events/run-tool-snapshot')
    expect(stream).toBeDefined()
    const emit = (eventType: string, eventId: string, display: string, metadata: Record<string, unknown>) =>
      stream?.emit(eventType, {
        event_id: eventId, run_id: 'run-tool-snapshot', attempt_id: 'attempt-001', sequence: 1, event_type: eventType,
        occurred_at: new Date().toISOString(), display_message: display, safe_metadata: metadata, trace_id: 'trace-001',
      })

    // 重连后重放：已在快照中的调用不再追加。
    emit('tool.started', 'event-start-read', 'read：正在调用', { call_id: 'call-read', tool_name: 'read', status: 'running', live: true })
    emit('tool.completed', 'event-done-read', 'read：调用成功', { call_id: 'call-read', tool_name: 'read', status: 'succeeded', live: true })
    // 快照之后才到达的结果原地替换“正在调用”。
    emit('tool.completed', 'event-done-grep', 'grep：调用成功', { call_id: 'call-grep', tool_name: 'grep', status: 'succeeded', live: true })
    await vi.waitFor(() => expect(store.tasks[0]?.steps[0]?.status).toBe('succeeded'))
    expect(store.tasks[0]?.steps).toHaveLength(2)
    expect(store.tasks[0]?.steps.map(step => step.callId)).toEqual(['call-grep', 'call-read'])
    expect(store.tasks[0]?.steps.some(step => step.status === 'running')).toBe(false)
  })
})

describe('new conversation knowledge selection', () => {
  beforeEach(() => { vi.clearAllMocks(); setActivePinia(createPinia()); vi.stubGlobal('EventSource', FakeEventSource) })
  it('writes selection before the first Run and keeps the active session', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'fresh-session' })
    api.setSessionKnowledgeBases.mockResolvedValue([])
    api.startRun.mockResolvedValue(baseTask)
    await useTaskStore().createTask('知识库问题', [], undefined, undefined, undefined, [], undefined, undefined, [], ['kb-1'])
    expect(api.setSessionKnowledgeBases).toHaveBeenCalledWith('fresh-session', ['kb-1'])
    expect(api.setSessionKnowledgeBases.mock.invocationCallOrder[0]).toBeLessThan(api.startRun.mock.invocationCallOrder[0]!)
    expect(api.deleteSession).not.toHaveBeenCalled()
  })
  it('surfaces selection failure without starting a Run; only cleans its own newly created empty session', async () => {
    const { useTaskStore } = await import('./tasks')
    api.createSession.mockResolvedValue({ id: 'fresh-empty-session' })
    api.setSessionKnowledgeBases.mockRejectedValue(new Error('知识库已不可见'))
    api.deleteSession.mockRejectedValue(new Error('cleanup unavailable'))
    await expect(useTaskStore().createTask('知识库问题', [], undefined, undefined, undefined, [], undefined, undefined, [], ['kb-1'])).rejects.toThrow('知识库已不可见')
    expect(api.startRun).not.toHaveBeenCalled()
    expect(api.deleteSession).toHaveBeenCalledExactlyOnceWith('fresh-empty-session')
  })
})
