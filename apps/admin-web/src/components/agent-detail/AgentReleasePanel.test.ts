import ElementPlus, { ElMessage } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type {
  AgentAccess,
  AgentDefinition,
  AgentReleaseOverview,
  AgentValidation,
  ValidationCase,
} from '@/types/domain'
import AgentReleasePanel from './AgentReleasePanel.vue'

afterEach(() => vi.restoreAllMocks())

const agentId = 'agent-validation-ui'

const agent: AgentDefinition = {
  id: agentId, name: '验证页 Agent', description: '验证与发布页面测试', owner: '平台管理员',
  department: '治理', visibility: '指定角色',
  allowWorkspaceJoin: false, status: 'draft', version: '0.1.0',
  welcomeMessage: '', examplePrompts: ['示例：总结周报'], systemPrompt: '你是测试 Agent。',
  maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
  skills: [], capabilities: { webSearchEnabled: false, projectTasksEnabled: false }, updatedAt: '2026-10-16T00:00:00.000Z',
}

function validationCase(overrides: Partial<ValidationCase>): ValidationCase {
  return {
    id: 'case-1', position: 0, source: 'example', sourceRef: null, prompt: '示例：总结周报',
    status: 'succeeded', runId: 'run-1', attemptId: 'attempt-1', runCount: 1,
    checks: { runRecorded: true, executionSucceeded: true, outputNonEmpty: true },
    output: '本周完成三项工作。', error: null, verdict: null, verdictNote: null, verdictBy: null,
    verdictAt: null, startedAt: '2026-10-16T00:00:00.000Z', finishedAt: '2026-10-16T00:00:05.000Z', mcpSkips: [],
    ...overrides,
  }
}

function validation(cases: ValidationCase[]): AgentValidation {
  return {
    id: 'validation-1', agentId, agentVersionId: 'agent-version-1', version: '0.1.0',
    status: 'completed', createdBy: 'admin', createdAt: '2026-10-16T00:00:00.000Z',
    completedAt: '2026-10-16T00:00:06.000Z', cases,
    publishable: cases.every(item => item.verdict === 'passed'),
  }
}

function overview(current: AgentValidation | null): AgentReleaseOverview {
  return {
    agentId,
    revision: '3',
    catalogOnlyChangeOf: null,
    activeVersion: null,
    draft: { id: 'agent-version-1', version: '0.1.0', status: 'candidate' },
    candidate: { id: 'agent-version-1', version: '0.1.0' },
    draftChanged: false,
    testCases: [{ id: 'test-case-1', prompt: '自定义：列出风险' }],
    plannedCases: [
      { source: 'example', sourceRef: null, prompt: '示例：总结周报' },
      { source: 'custom', sourceRef: 'test-case-1', prompt: '自定义：列出风险' },
    ],
    checks: [
      { id: 'audience', label: '可见范围', passed: true, detail: '全体员工' },
      { id: 'cases', label: '验证案例', passed: true, detail: '2 个案例' },
    ],
    usesMcp: false,
    validation: current,
  }
}

async function mountView(props: { active?: boolean } = {}) {
  const access: AgentAccess = {
    agentId, revision: 1, principalId: `principal-agent-${agentId}`, principalStatus: 'active',
    visibility: { all: true, departments: [], users: [] },
    capabilities: [{ key: 'knowledge', kind: 'knowledge', label: '检索企业知识库', approved: true, platformDefault: true }],
    routines: [],
  }
  vi.spyOn(adminApi, 'getAgentAccess').mockResolvedValue(access)
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions: ['admin:write'] })
  const content = useContentStore()
  content.$patch({ agents: [agent] })
  vi.spyOn(content, 'load').mockResolvedValue(undefined)
  vi.spyOn(adminApi, 'getKnowledgeOverview').mockRejectedValue(new Error('未配置'))
  vi.spyOn(adminApi, 'getAgentLimits').mockRejectedValue(new Error('不可用'))
  const wrapper = mount(AgentReleasePanel, {
    props: { agentId, ...props },
    global: { plugins: [pinia, ElementPlus], stubs: { teleport: true } },
  })
  await flushPromises()
  return wrapper
}

function button(wrapper: Awaited<ReturnType<typeof mountView>>, text: string) {
  const found = wrapper.findAll('button').find(item => item.text() === text)
  if (!found) throw new Error(`未找到按钮：${text}`)
  return found
}

it('全部案例判定通过后才能发布，发布提交当前验证', async () => {
  const pending = validation([
    validationCase({}),
    validationCase({ id: 'case-2', position: 1, source: 'custom', sourceRef: 'test-case-1', prompt: '自定义：列出风险' }),
  ])
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(pending) })
  vi.spyOn(adminApi, 'getAgentValidation').mockResolvedValue(pending)
  const judged = validation(pending.cases.map(item => ({ ...item, verdict: 'passed' as const })))
  const verdict = vi.spyOn(adminApi, 'setAgentValidationVerdict')
    .mockResolvedValueOnce(validation([judged.cases[0]!, pending.cases[1]!]))
    .mockResolvedValueOnce(judged)
  const publish = vi.spyOn(adminApi, 'publishAgent').mockResolvedValue({ ...overview(null), draft: null, candidate: null })

  const wrapper = await mountView()
  try {
    expect(wrapper.get('[aria-label="发布清单"]').text()).toContain('谁能用全体员工')
    expect(wrapper.text()).toContain('自定义：列出风险')
    expect(wrapper.text()).toContain('2/2 运行结束 · 0 通过')
    expect(wrapper.get('[data-action="publish-agent"]').attributes('disabled')).toBeDefined()

    const passButtons = () => wrapper.findAll('button').filter(item => item.text() === '通过')
    await passButtons()[0]!.trigger('click')
    await flushPromises()
    await passButtons()[0]!.trigger('click')
    await flushPromises()
    expect(verdict).toHaveBeenCalledWith(agentId, 'validation-1', 'case-1', { verdict: 'passed' })
    expect(verdict).toHaveBeenCalledWith(agentId, 'validation-1', 'case-2', { verdict: 'passed' })
    expect(wrapper.get('[data-action="publish-agent"]').attributes('disabled')).toBeUndefined()

    await wrapper.get('[data-action="publish-agent"]').trigger('click')
    await flushPromises()
    expect(publish).toHaveBeenCalledWith(agentId, { validationId: 'validation-1', note: '' })
    expect(wrapper.text()).toContain('v0.1.0 已发布')
    // 草稿流程据此回到详情页；版本历史与回滚不在验证与发布中。
    expect(wrapper.emitted('published')).toEqual([['0.1.0']])
    expect(wrapper.find('[aria-label="版本历史"]').exists()).toBe(false)
    expect(wrapper.find('[data-action="rollback-agent"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('机器检查未通过时只能判为不通过，且必须填写原因', async () => {
  const failed = validation([validationCase({
    status: 'interrupted', checks: { runRecorded: true, executionSucceeded: false, outputNonEmpty: false },
    output: '', error: '服务重启中断',
  })])
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(failed) })
  vi.spyOn(adminApi, 'getAgentValidation').mockResolvedValue(failed)
  const verdict = vi.spyOn(adminApi, 'setAgentValidationVerdict').mockResolvedValue(validation([
    { ...failed.cases[0]!, verdict: 'failed', verdictNote: '中断后没有回答' },
  ]))
  const rerun = vi.spyOn(adminApi, 'rerunAgentValidationCase').mockResolvedValue({ ...failed, status: 'completed' })

  const wrapper = await mountView()
  try {
    expect(wrapper.text()).toContain('服务重启中断')
    expect(button(wrapper, '通过').attributes('disabled')).toBeDefined()

    await button(wrapper, '不通过').trigger('click')
    expect(button(wrapper, '确认不通过').attributes('disabled')).toBeDefined()
    await wrapper.get('textarea[aria-label="案例 1 不通过原因"]').setValue('中断后没有回答')
    await button(wrapper, '确认不通过').trigger('click')
    await flushPromises()
    expect(verdict).toHaveBeenCalledWith(agentId, 'validation-1', 'case-1', { verdict: 'failed', note: '中断后没有回答' })
    expect(wrapper.text()).toContain('不通过原因：中断后没有回答')

    await button(wrapper, '重跑本项').trigger('click')
    await flushPromises()
    expect(rerun).toHaveBeenCalledWith(agentId, 'validation-1', 'case-1')
  } finally {
    wrapper.unmount()
  }
})

it('自定义测试问题未保存时不能开始验证', async () => {
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({
    agent, release: { ...overview(null), draft: { id: 'agent-version-1', version: '0.1.0', status: 'draft' }, candidate: null },
  })
  const replace = vi.spyOn(adminApi, 'replaceAgentTestCases').mockImplementation(async (_id, prompts) => ({
    ...overview(null), draft: { id: 'agent-version-1', version: '0.1.0', status: 'draft' }, candidate: null,
    testCases: prompts.map((prompt, index) => ({ id: `test-case-${index + 1}`, prompt })),
  }))
  const start = vi.spyOn(adminApi, 'startAgentValidation').mockResolvedValue(overview(validation([
    validationCase({ status: 'running', checks: null, output: '', finishedAt: null }),
  ])))

  const wrapper = await mountView()
  try {
    expect(wrapper.get('[data-action="start-validation"]').attributes('disabled')).toBeUndefined()
    await button(wrapper, '添加问题').trigger('click')
    await wrapper.get('textarea[aria-label="自定义测试问题 2"]').setValue('自定义：说明权限边界')
    expect(wrapper.get('[data-action="start-validation"]').attributes('disabled')).toBeDefined()
    await button(wrapper, '保存测试问题').trigger('click')
    await flushPromises()
    expect(replace).toHaveBeenCalledWith(agentId, ['自定义：列出风险', '自定义：说明权限边界'])
    await wrapper.get('[data-action="start-validation"]').trigger('click')
    await flushPromises()
    expect(start).toHaveBeenCalledWith(agentId)
    expect(wrapper.text()).toContain('正在运行，完成后自动刷新。')
  } finally {
    wrapper.unmount()
  }
})

it('案例列出没有使用的个人授权 MCP，去授权在新标签页打开员工端', async () => {
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(validation([validationCase({
    mcpSkips: [
      { connectorId: 'jira', name: 'Jira', reason: 'not_authorized', authorizable: true },
      { connectorId: 'github', name: 'GitHub', reason: 'needs_reauth', authorizable: true },
      { connectorId: 'wiki', name: 'Wiki', reason: 'unavailable', authorizable: true },
      { connectorId: 'off', name: '旧系统', reason: 'not_authorized', authorizable: false },
    ],
  })])) })
  const wrapper = await mountView()
  try {
    const rows = wrapper.findAll('[aria-label="本次没有使用的 MCP"] li')
    expect(rows.map(row => row.text().replace(/\s+/g, ' '))).toEqual([
      'Jira 未授权，本次没有使用 去授权', 'GitHub 需要重新授权，本次没有使用 重新授权', 'Wiki 暂时连不上，本次没有使用',
      '旧系统 未授权，本次没有使用',
    ])
    const link = rows[0]!.get('a')
    expect(link.attributes('href')).toMatch(/\/settings\?section=connections$/)
    expect(link.attributes('target')).toBe('_blank')

    useAuthStore().$patch({ permissions: ['agent:read'] })
    await flushPromises()
    expect(wrapper.findAll('[aria-label="本次没有使用的 MCP"] li')).toHaveLength(4)
    expect(wrapper.find('[aria-label="本次没有使用的 MCP"] a').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('验证前检查展示不阻断的提示', async () => {
  const release = overview(null)
  release.checks = [
    ...release.checks,
    {
      id: 'authorization', label: '能力所需工具', passed: true, detail: '所选 Skill 需要的工具都可用',
      warning: '示例提示：验证中不执行 MCP 调用。',
    },
  ]
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release })
  const wrapper = await mountView()
  try {
    expect(wrapper.findAll('[aria-label="验证前检查"] li.is-passed')).toHaveLength(2)
    expect(wrapper.get('[data-testid="release-check-warning"]').text()).toContain('验证中不执行 MCP 调用')
  } finally {
    wrapper.unmount()
  }
})

it('分区重新显示时重新读取，隐藏时停止轮询（P2-19/P2-21）', async () => {
  const load = vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(null) })
  const wrapper = await mountView()
  try {
    expect(load).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ active: false })
    await flushPromises()
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
  }
})

it('轮询连续失败后暂停自动刷新，并在页面内重试（P2-21）', async () => {
  vi.useFakeTimers()
  let wrapper: Awaited<ReturnType<typeof mountView>> | undefined
  try {
    const running = validation([validationCase({ status: 'running', checks: null, verdict: null })])
    running.status = 'running'
    running.completedAt = null
    running.publishable = false
    vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(running) })
    const getValidation = vi.spyOn(adminApi, 'getAgentValidation').mockRejectedValue(new Error('网络中断'))
    const toast = vi.spyOn(ElMessage, 'error')

    const mounting = mountView()
    await vi.advanceTimersByTimeAsync(0)
    wrapper = await mounting
    // 概览里的验证已是最新结果，挂载时不再另读验证详情；轮询间隔到后才读取。
    expect(getValidation).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(wrapper.text()).toContain('网络中断')
    await vi.advanceTimersByTimeAsync(2000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(getValidation.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(wrapper.text()).toContain('已暂停自动刷新')
    expect(toast).not.toHaveBeenCalled()

    getValidation.mockResolvedValue(validation([validationCase({ verdict: null })]))
    const retry = wrapper.findAll('button').find(item => item.text() === '重试读取')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await vi.advanceTimersByTimeAsync(0)
    expect(wrapper.text()).not.toContain('已暂停自动刷新')
  } finally {
    wrapper?.unmount()
    vi.useRealTimers()
  }
})

it('按状态筛选案例：机器检查全部通过的案例已自动判定通过', async () => {
  const current = validation([
    validationCase({ output: '## 周报\n\n- 完成 **三项** 工作', verdict: 'passed', verdictNote: '机器检查全部通过，自动判定' }),
    validationCase({ id: 'case-2', position: 1, prompt: '第二个问题', verdict: 'passed', verdictNote: '机器检查全部通过，自动判定' }),
    validationCase({
      id: 'case-3', position: 2, prompt: '第三个问题', status: 'failed', output: '', error: '执行失败',
      checks: { runRecorded: true, executionSucceeded: false, outputNonEmpty: false },
    }),
  ])
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(current) })

  const wrapper = await mountView()
  try {
    // 回答按 Markdown 显示。
    expect(wrapper.find('[aria-label="案例 1 的回答"] h4').text()).toBe('周报')
    expect(wrapper.find('[aria-label="案例 1 的回答"] strong').text()).toBe('三项')
    expect(wrapper.findAll('article.case-item')).toHaveLength(3)

    await wrapper.get('[data-filter="checks-failed"] input').setValue(true)
    await flushPromises()
    expect(wrapper.findAll('article.case-item').map(item => item.attributes('aria-label'))).toEqual(['案例 3'])

    expect(wrapper.find('[data-action="pass-checked-cases"]').exists()).toBe(false)

    await wrapper.get('[data-filter="passed"] input').setValue(true)
    await flushPromises()
    expect(wrapper.findAll('article.case-item').map(item => item.attributes('aria-label'))).toEqual(['案例 1', '案例 2'])
    expect(wrapper.text()).toContain('自动判定通过')
  } finally {
    wrapper.unmount()
  }
})

it('已发布的 Agent 可以放弃草稿，回传修订号', async () => {
  const release = { ...overview(null), activeVersion: { id: 'agent-version-0', version: '0.0.9' },
    draft: { id: 'agent-version-1', version: '0.1.0', status: 'draft' as const }, candidate: null }
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release })
  const discard = vi.spyOn(adminApi, 'discardAgentDraft').mockResolvedValue({ ...release, draft: null, revision: '4' })
  const { ElMessageBox } = await import('element-plus')
  vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

  const wrapper = await mountView()
  try {
    await wrapper.get('[data-action="discard-draft"]').trigger('click')
    await flushPromises()
    expect(discard).toHaveBeenCalledWith(agentId, '3')
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(wrapper.find('[data-action="discard-draft"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="release-empty"]').text()).toContain('没有待发布的修改')
  } finally {
    wrapper.unmount()
  }
})

it('从未发布的 Agent 不显示放弃草稿', async () => {
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(null) })
  const wrapper = await mountView()
  try {
    expect(wrapper.find('[data-action="discard-draft"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
  }
})

it('只改了展示内容时可沿用当前版本的验证直接发布', async () => {
  const release = { ...overview(null), activeVersion: { id: 'agent-version-0', version: '0.0.9' },
    draft: { id: 'agent-version-1', version: '0.1.0', status: 'draft' as const }, candidate: null, catalogOnlyChangeOf: '0.0.9' }
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release })
  const publishCatalog = vi.spyOn(adminApi, 'publishAgentCatalogChange').mockResolvedValue({
    ...release, activeVersion: { id: 'agent-version-1', version: '0.1.0' }, draft: null, catalogOnlyChangeOf: null,
  })

  const wrapper = await mountView()
  try {
    const action = wrapper.get('[data-action="publish-catalog-change"]')
    expect(action.text()).toBe('沿用 v0.0.9 的验证直接发布')
    await action.trigger('click')
    await flushPromises()
    expect(publishCatalog).toHaveBeenCalledWith(agentId, { note: undefined })
    expect(wrapper.emitted('published')).toEqual([['0.1.0']])
    expect(wrapper.text()).toContain('v0.1.0 已发布')
  } finally {
    wrapper.unmount()
  }
})

it('页面切到后台时暂停轮询，回到页面立即读取一次', async () => {
  vi.useFakeTimers()
  let wrapper: Awaited<ReturnType<typeof mountView>> | undefined
  let visibility: DocumentVisibilityState = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  try {
    const running = validation([validationCase({ status: 'running', checks: null, verdict: null })])
    running.status = 'running'
    running.publishable = false
    vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(running) })
    const getValidation = vi.spyOn(adminApi, 'getAgentValidation').mockResolvedValue(running)

    const mounting = mountView()
    await vi.advanceTimersByTimeAsync(0)
    wrapper = await mounting
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(6000)
    expect(getValidation).not.toHaveBeenCalled()

    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(getValidation).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(getValidation).toHaveBeenCalledTimes(2)
  } finally {
    wrapper?.unmount()
    vi.useRealTimers()
  }
})

it('回到页面时读取失败不会停止自动刷新，按正常间隔继续', async () => {
  vi.useFakeTimers()
  let wrapper: Awaited<ReturnType<typeof mountView>> | undefined
  let visibility: DocumentVisibilityState = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  try {
    const running = validation([validationCase({ status: 'running', checks: null, verdict: null })])
    running.status = 'running'
    running.publishable = false
    vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: overview(running) })
    const getValidation = vi.spyOn(adminApi, 'getAgentValidation').mockRejectedValueOnce(new Error('网关超时')).mockResolvedValue(running)

    const mounting = mountView()
    await vi.advanceTimersByTimeAsync(0)
    wrapper = await mounting
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(getValidation).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('网关超时')
    await vi.advanceTimersByTimeAsync(2000)
    expect(getValidation).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('网关超时')
  } finally {
    wrapper?.unmount()
    vi.useRealTimers()
  }
})

it('进入验证与发布时，草稿检查全部通过且还没有验证就自动开始验证，只开始一次', async () => {
  const fresh: AgentReleaseOverview = { ...overview(null), draft: { id: 'agent-version-1', version: '0.1.0', status: 'draft' }, candidate: null }
  vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release: fresh })
  const running = validation([validationCase({ status: 'running', checks: null })])
  const start = vi.spyOn(adminApi, 'startAgentValidation').mockResolvedValue({ ...fresh, validation: { ...running, status: 'running' } })
  vi.spyOn(adminApi, 'getAgentValidation').mockResolvedValue({ ...running, status: 'running' })
  const wrapper = await mountView({ active: true })
  try {
    expect(start).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('changed')).toHaveLength(1)
    // 检查在右侧发布清单中逐项列出。
    expect(wrapper.find('.check-list').exists()).toBe(true)
    // 切走再回来：同一草稿不会再次自动开始。
    vi.mocked(adminApi.getAgentRelease).mockResolvedValue({ agent, release: fresh })
    await wrapper.setProps({ active: false })
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(start).toHaveBeenCalledTimes(1)
  } finally {
    wrapper.unmount()
  }
})

it('已有验证结果、只改了展示内容或检查未通过时不自动开始验证', async () => {
  const start = vi.spyOn(adminApi, 'startAgentValidation')
  const draft = { id: 'agent-version-2', version: '0.2.0', status: 'draft' as const }
  const cases: AgentReleaseOverview[] = [
    { ...overview(validation([validationCase({})])), draft, draftChanged: true },
    { ...overview(null), draft, candidate: null, activeVersion: { id: 'agent-version-1', version: '0.1.0' }, catalogOnlyChangeOf: '0.1.0' },
    { ...overview(null), draft, candidate: null, checks: [{ id: 'audience', label: '可见角色', passed: false, detail: '还没有设置可见角色' }] },
  ]
  for (const release of cases) {
    vi.spyOn(adminApi, 'getAgentRelease').mockResolvedValue({ agent, release })
    const wrapper = await mountView({ active: true })
    wrapper.unmount()
  }
  expect(start).not.toHaveBeenCalled()
})
