import ElementPlus, { ElMessage, ElMessageBox, ElNotification } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h, inject, provide } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import CapabilityManagementView from './CapabilityManagementView.vue'
import { useAuthStore } from '../stores/auth'
import { useContentStore } from '../stores/content'
import { adminApi } from '../api/client'

/** 把 el-dropdown 的 command 事件桥接给桩按钮，让测试能点击“更多”里的启用/停用。 */
const dropdownCommandKey = Symbol('dropdown-command')

const ElDropdownStub = defineComponent({
  emits: ['command'],
  setup(_props, { slots, emit }) {
    provide(dropdownCommandKey, (command: string) => emit('command', command))
    return () => h('div', { class: 'el-dropdown-stub' }, [slots.default?.(), slots.dropdown?.()])
  },
})

const ElDropdownItemStub = defineComponent({
  props: { command: { type: String, default: '' } },
  setup(props, { slots }) {
    const run = inject<(command: string) => void>(dropdownCommandKey, () => undefined)
    return () => h('button', { type: 'button', onClick: () => run(props.command) }, slots.default?.())
  },
})

const wrappers: VueWrapper[] = []
const categorySelect = (wrapper: VueWrapper) => wrapper.findAllComponents({ name: 'ElSelect' })
  .find(component => component.attributes('aria-label') === 'Skill 分类')!
afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function render(canManage = true, initial = '/skills') {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().$patch({ permissions: canManage ? ['admin:write'] : ['admin:read'] })
  const content = useContentStore()
  vi.spyOn(content, 'load').mockResolvedValue(undefined)
  vi.spyOn(adminApi, 'getSkillSubmissions').mockResolvedValue([])
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/skills', component: CapabilityManagementView },
    { path: '/skills/review', component: CapabilityManagementView },
    { path: '/skills/install', component: CapabilityManagementView },
    { path: '/connectors', component: CapabilityManagementView },
  ] })
  await router.push(initial)
  await router.isReady()
  const wrapper = mount(CapabilityManagementView, {
    global: {
      plugins: [pinia, router, ElementPlus],
      stubs: {
        teleport: true,
        ElSelect: {
          name: 'ElSelect',
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: '<div class="el-select-stub"><slot /></div>',
        },
        ElOption: true,
        ElDropdown: ElDropdownStub,
        ElDropdownMenu: { template: '<div class="el-dropdown-menu-stub"><slot /></div>' },
        ElDropdownItem: ElDropdownItemStub,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, router, auth: useAuthStore(), content }
}

function strictDraftSkill(): import('../types/domain').SkillDefinition {
  return {
    packageSha256: 'sha256-package',
    id: 'skill-strict-test',
    name: '严格试运行 Skill',
    version: '0.1.0',
    category: '通用协作',
    owner: '平台管理员',
    status: 'draft',
    description: '用于验证严格试运行交互反馈。',
    instructions: '先激活 Skill，然后按照测试输入完成验证并返回结果。',
    toolIds: [],
    testPrompt: '验证当前 Skill',
    updatedAt: '2026-09-13 15:00',
  }
}

function offlinePendingMcp(): import('../types/domain').ConnectorDefinition {
  return {
    id: 'connector-mcp-offline', name: '离线待审核 MCP', system: 'MCP', status: 'offline',
    toolCount: 1, protocol: 'mcp', endpoint: 'https://mcp.example.invalid/mcp', authType: 'bearer',
    credentialRef: '已加密存储', scopeDescription: '只读测试范围', latency: '—', lastCheckedAt: '刚刚',
    lastHealthMessage: 'MCP 认证失败：Bearer Token 已过期',
    createdAt: '2026-09-20T02:30:00.000Z', createdBy: '陈默', updatedAt: '2026-09-22T00:05:00.000Z',
    mcp: {
      serverName: 'offline_pending', transport: 'streamable-http', approvalStatus: 'pending_review',
      capabilityDigest: 'a'.repeat(64), approvedDigest: null, capabilityCount: 1,
      capabilities: [{ name: 'query', description: '查询', inputSchema: { type: 'object' } }],
      pendingCapabilities: [],
      discoveredAt: '2026-09-22T00:00:00.000Z', reviewedAt: null, reviewedBy: null,
    },
  }
}

describe('Skill installation sibling tab', () => {
  it('opens the dedicated tab, removes the old create dialog, and preserves inputs across tabs', async () => {
    const { wrapper, router } = await render()
    expect(wrapper.findAll('[role="tablist"][aria-label="Skill 管理"] [role="tab"]').map(tab => tab.text())).toEqual(['Skill 列表 0', '待审核 0', '新增 Skill'])
    expect(wrapper.find('[data-action="create-skills"]').exists()).toBe(false)
    await wrapper.get('#capability-tab-install').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/skills/install')
    expect(wrapper.get('#capability-panel-install').isVisible()).toBe(true)
    expect(wrapper.find('.capability-toolbar').exists()).toBe(false)
    const fileInput = wrapper.get('input[type="file"]')
    Object.defineProperty(fileInput.element, 'files', { value: [new File(['demo'], 'sample.zip')], configurable: true })
    await fileInput.trigger('change')
    await flushPromises()
    await wrapper.get('#capability-tab-skills').trigger('click')
    await flushPromises()
    await wrapper.get('#capability-tab-install').trigger('click')
    await flushPromises()
    expect(wrapper.get('#capability-panel-install').text()).toContain('sample.zip')
    expect(wrapper.find('textarea').exists()).toBe(false)
  })

  it('hides installation from readers even for a direct URL and responds to permission revocation', async () => {
    const { wrapper, auth } = await render(false, '/skills/install')
    expect(wrapper.find('#capability-tab-install').exists()).toBe(false)
    expect(wrapper.find('#capability-panel-install').exists()).toBe(false)
    expect(wrapper.get('#capability-tab-skills').attributes('aria-selected')).toBe('true')
    auth.$patch({ permissions: ['admin:write'] })
    await flushPromises()
    expect(wrapper.get('#capability-panel-install').isVisible()).toBe(true)
    auth.$patch({ permissions: ['admin:read'] })
    await flushPromises()
    expect(wrapper.find('#capability-panel-install').exists()).toBe(false)
  })

  it('supports keyboard tab navigation', async () => {
    const { wrapper, router } = await render()
    await wrapper.get('#capability-tab-skills').trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/skills/review')
    await wrapper.get('#capability-tab-review').trigger('keydown', { key: 'End' })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/skills/install')
    await wrapper.get('#capability-tab-install').trigger('keydown', { key: 'Home' })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/skills')
  })

  it('renders connectors as an independent page without the Skill tabs or a DSH tool page', async () => {
    const { wrapper } = await render(true, '/connectors')
    expect(wrapper.find('[role="tablist"][aria-label="Skill 管理"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="MCP 连接器列表"]').attributes('aria-label')).toBe('MCP 连接器列表')
    expect(wrapper.get('.capability-toolbar input').attributes('placeholder')).toBe('搜索 MCP 名称、标识或 serverName')
    expect(wrapper.find('[data-action="sync-dsh-tools"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="tool-admission-filter"]').exists()).toBe(false)
  })

  it('shows Skill tool references by name and explains platform defaults when none are declared', async () => {
    const { wrapper, content } = await render()
    content.skills.push({ ...strictDraftSkill(), status: 'published', toolIds: ['read@1.0.0', 'web_search@1.0.0'] })
    content.skills.push({ ...strictDraftSkill(), id: 'skill-plain', name: '纯文本 Skill', status: 'published', toolIds: [] })
    await flushPromises()
    const buttons = wrapper.findAll('[data-action="view-skill"]')
    await buttons[0]!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('read、web_search')
    await buttons[1]!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('无（使用平台默认装配的内置工具）')
  })

  it('lists read-only built-in Skills and saves an installed Skill\'s covered scenarios', async () => {
    const { wrapper, content } = await render()
    content.builtinSkills = {
      skills: [{ id: 'dsh-work-html-page', name: 'HTML 页面（平台内置）', description: '生成单文件页面', version: '1.0.0', scenario: 'html-page', instructions: '生成单个离线可用的 HTML 文件。', tools: ['read@1.0.0'], files: [] }],
      scenarios: [{ id: 'file-analysis', label: '文件分析' }, { id: 'html-page', label: 'HTML 页面' }, { id: 'office-document', label: 'Office 文档' }],
      disabledBuiltinSkills: ['dsh-work-html-page'],
    }
    content.skills.push({ ...strictDraftSkill(), status: 'published', coveredBuiltinScenarios: [] })
    await flushPromises()

    const section = wrapper.get('[aria-labelledby="builtin-skills-title"]')
    expect(section.text()).toContain('HTML 页面（平台内置）')
    expect(section.text()).toContain('已紧急停用')
    await section.get('[data-action="view-builtin-skill"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('不能编辑、发布、回滚或停用')
    expect(wrapper.text()).toContain('生成单个离线可用的 HTML 文件。')

    const save = vi.spyOn(content, 'setSkillBuiltinCoverage').mockImplementation(async (_skillId, scenarios) => {
      const skill = { ...content.skills[0]!, coveredBuiltinScenarios: scenarios }
      content.skills.splice(0, 1, skill)
      return skill
    })
    await wrapper.get('[data-action="view-skill"]').trigger('click')
    await flushPromises()
    const coverage = wrapper.get('[aria-labelledby="skill-coverage-title"]')
    expect(coverage.get('[data-action="save-builtin-coverage"]').attributes('disabled')).toBeDefined()
    await coverage.findAll('input[type="checkbox"]')[1]!.setValue(true)
    await coverage.get('[data-action="save-builtin-coverage"]').trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledWith('skill-strict-test', ['html-page'])
  })

  it('edits the Skill-level category only with a reason', async () => {
    const { wrapper, content } = await render()
    content.skillCategories.push('MES 生产', 'PLM 研发', '品质管理', '文档办公', 'AI 方法', '研发技术', '通用协作')
    content.skills.push({ ...strictDraftSkill(), status: 'published' })
    const save = vi.spyOn(content, 'setSkillCategory').mockImplementation(async (_skillId, category) => {
      const skill = { ...content.skills[0]!, category }
      content.skills.splice(0, 1, skill)
      return skill
    })
    await flushPromises()
    await wrapper.get('[data-action="view-skill"]').trigger('click')
    await flushPromises()
    const section = wrapper.get('[aria-labelledby="skill-category-title"]')
    const button = () => section.get('[data-action="save-skill-category"]')
    expect(button().attributes('disabled')).toBeDefined()
    categorySelect(wrapper).vm.$emit('update:modelValue', 'MES 生产')
    await flushPromises()
    expect(button().attributes('disabled'), '没有原因不能保存').toBeDefined()
    await section.get('input[aria-label="分类调整原因"]').setValue('改为生产取数类')
    await button().trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledWith('skill-strict-test', 'MES 生产', '改为生产取数类')
  })

  it('restores a role-limited Skill to everyone only with a reason', async () => {
    vi.spyOn(adminApi, 'getIdentityRoles').mockResolvedValue([
      { id: 'role-sales', code: 'sales', name: '销售部', description: '', status: 'active', permissions: [], dataScopes: [], userCount: 3, system: false, updatedAt: '2026-10-30 10:00' },
    ])
    const { wrapper, content } = await render()
    content.skills.push({ ...strictDraftSkill(), status: 'published', visibleRoleIds: ['role-sales'] })
    const save = vi.spyOn(content, 'setSkillVisibility').mockImplementation(async (_skillId, roleIds) => {
      const skill = { ...content.skills[0]!, visibleRoleIds: roleIds }
      content.skills.splice(0, 1, skill)
      return skill
    })
    await flushPromises()
    await wrapper.get('[data-action="view-skill"]').trigger('click')
    await flushPromises()

    const section = wrapper.get('[aria-labelledby="skill-visibility-title"]')
    const button = () => section.get('[data-action="save-skill-visibility"]')
    expect(button().attributes('disabled')).toBeDefined()
    await section.findAll('input[type="radio"]')[0]!.setValue(true)
    await flushPromises()
    expect(button().attributes('disabled'), '没有原因不能保存').toBeDefined()
    await section.get('input[aria-label="调整原因"]').setValue('改为全员试用')
    await button().trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledWith('skill-strict-test', null, '改为全员试用')
  })

  it('keeps offline status ahead of a retained legacy MCP review state', async () => {
    const { wrapper, content } = await render(true, '/connectors')
    const connector = offlinePendingMcp()
    content.connectors.push(connector)
    vi.spyOn(content, 'getMcpInvocationAudits').mockResolvedValue([])
    const check = vi.spyOn(content, 'checkConnector').mockResolvedValue(connector)
    const error = vi.spyOn(ElNotification, 'error').mockImplementation(() => ({ close: () => undefined }))
    const info = vi.spyOn(ElNotification, 'info').mockImplementation(() => ({ close: () => undefined }))
    await flushPromises()

    expect(wrapper.find('.mcp-summary').exists()).toBe(false)
    const headers = wrapper.findAll('.el-table__header th')
    expect(headers.map(header => header.text())).toEqual([
      '名称', 'Endpoint', '认证方式', '工具数量', '状态', '更新时间', '添加时间', '添加人员', '操作',
    ])
    expect(headers[3]?.classes()).toContain('is-center')
    expect(headers[7]?.classes()).toContain('is-center')
    expect(wrapper.get('.el-table__row').text()).toContain('离线')
    expect(wrapper.get('.el-table__row').text()).toContain('https://mcp.example.invalid/mcp')
    expect(wrapper.get('.el-table__row').text()).toContain('Bearer Token')
    expect(wrapper.get('.el-table__row').text()).toContain('陈默')
    expect(wrapper.get('.el-table__row').findAll('td')[7]?.classes()).toContain('is-center')
    expect(wrapper.find('.mcp-row-actions').exists()).toBe(true)
    expect(wrapper.get('[data-action="mcp-more"]').text()).toContain('更多')
    expect(wrapper.find('[data-action="manage-mcp-agent-access"]').exists()).toBe(false)
    expect(wrapper.get('.el-table__row').text()).not.toContain('连通，待审核')
    expect(wrapper.find('[data-action="approve-mcp-connector"]').exists()).toBe(false)
    await wrapper.get('[data-action="view-connector"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('适用 Agent')
    expect(wrapper.text()).toContain('在 Agent 能力配置中选择')
    await wrapper.get('[data-action="view-mcp-tools"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[aria-label="MCP 工具清单"]').text()).toContain('query')
    expect(wrapper.get('[aria-label="MCP 工具清单"]').text()).toContain('查询')
    expect(wrapper.get('[aria-label="MCP 工具清单"]').text()).toContain('"type": "object"')
    await wrapper.get('[data-action="check-connector"]').trigger('click')
    await flushPromises()

    expect(check).toHaveBeenCalledWith(connector.id)
    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      title: `连接器异常：${connector.name}`,
      message: expect.stringContaining('原因：MCP 认证失败：Bearer Token 已过期。'),
    }))
    expect(info).not.toHaveBeenCalled()
  })

  it('turns on “发送员工身份” only after confirming, and explains why it cannot be turned on', async () => {
    const { wrapper, content } = await render(true, '/connectors')
    const connector = offlinePendingMcp()
    connector.mcp!.employeeIdentity = { enabled: false, available: true }
    content.connectors.push(connector)
    vi.spyOn(content, 'getMcpInvocationAudits').mockResolvedValue([{
      id: 'audit-1', runId: 'run-1', attemptId: 'attempt-1', connectorId: connector.id, actorUserId: 'U1',
      capabilityName: 'query', parameterDigest: 'b'.repeat(64), result: 'success', callContext: 'personal',
      occurredAt: '2026-11-19T08:00:00.000Z', resolvedResult: null, resolvedBy: null, resolvedAt: null, resolutionNote: null,
    }])
    const enabled = { ...connector, mcp: { ...connector.mcp!, employeeIdentity: { enabled: true, available: true } } }
    const update = vi.spyOn(adminApi, 'setMcpEmployeeIdentity').mockResolvedValue(enabled)
    const { ElMessageBox } = await import('element-plus')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    await flushPromises()
    expect(wrapper.find('[data-testid="employee-identity-tag"]').exists()).toBe(false)

    await wrapper.get('[data-action="view-connector"]').trigger('click')
    await flushPromises()
    const section = wrapper.get('[data-testid="employee-identity-section"]')
    expect(section.text()).toContain('发送员工身份')
    expect(section.text()).toContain('Agent 主动任务')
    expect(section.text()).toContain('平台用户 ID、手机号、邮箱和钉钉账号')
    expect(wrapper.text()).toContain('调用上下文 个人')
    await section.get('[data-action="toggle-employee-identity"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.anything(), `向“${connector.name}”发送员工身份？`, expect.anything())
    const message = confirm.mock.calls[0]![0] as unknown as { children: Array<{ children: string }> }
    expect(message.children.map(child => child.children)).toEqual([expect.stringContaining('结果只给一个人看的调用'), '开启只影响此后新启动的运行。'])
    expect(update).toHaveBeenCalledWith({ connectorId: connector.id, enabled: true })
    expect(wrapper.get('[data-testid="employee-identity-tag"]').text()).toBe('发送员工身份')

    // 无认证或凭据共用时不能开启，说明原因。
    content.connectors.splice(0, content.connectors.length, { ...connector, mcp: { ...connector.mcp!, employeeIdentity: { enabled: false, available: false, unavailableReason: '无认证的连接器任何人都能伪造员工身份' } } })
    await flushPromises()
    const blocked = wrapper.get('[data-testid="employee-identity-section"]')
    expect(blocked.text()).toContain('无认证的连接器任何人都能伪造员工身份')
    expect(blocked.get('[data-action="toggle-employee-identity"]').classes()).toContain('is-disabled')

    // 已开启但当前不满足条件（如凭据变为共用）：列表标为“未生效”，开关仍可关闭。
    content.connectors.splice(0, content.connectors.length, { ...connector, mcp: { ...connector.mcp!, employeeIdentity: { enabled: true, available: false, unavailableReason: 'Bearer 凭据与其他连接器共用' } } })
    await flushPromises()
    expect(wrapper.get('[data-testid="employee-identity-tag"]').text()).toBe('发送员工身份（未生效）')
    expect(wrapper.get('[data-testid="employee-identity-section"]').text()).toContain('当前不满足开启条件，运行时不发送员工身份')
    expect(wrapper.get('[data-action="toggle-employee-identity"]').classes()).not.toContain('is-disabled')
  })

  it('shows the “发送员工身份” switch read-only to readers', async () => {
    const { wrapper, content } = await render(false, '/connectors')
    const connector = offlinePendingMcp()
    connector.mcp!.employeeIdentity = { enabled: true, available: true }
    content.connectors.push(connector)
    vi.spyOn(content, 'getMcpInvocationAudits').mockResolvedValue([])
    await flushPromises()
    expect(wrapper.find('[data-testid="employee-identity-tag"]').exists()).toBe(true)
    await wrapper.get('[data-action="view-connector"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-action="toggle-employee-identity"]').classes()).toContain('is-disabled')
  })

  it('does not expose the DSH Runtime internal connector in MCP management', async () => {
    const { wrapper, content } = await render(true, '/connectors')
    content.connectors.push({
      id: 'connector-dsh-workspace', name: 'DSH Runtime 内置工具连接器', system: 'DSH Runtime',
      status: 'healthy', toolCount: 4, protocol: 'runtime', endpoint: 'dsh://workspace',
      authType: 'Runtime Manifest + Sandbox', credentialRef: '无独立凭据',
      scopeDescription: '当前 Run 工作区', latency: '0 ms', lastCheckedAt: '刚刚',
    }, offlinePendingMcp())
    await flushPromises()

    expect(wrapper.text()).toContain('离线待审核 MCP')
    expect(wrapper.text()).not.toContain('DSH Runtime 内置工具连接器')
    expect(wrapper.findAll('.el-table__row')).toHaveLength(1)
  })

  it('groups dependency Skills under their installation entry', async () => {
    const { wrapper, content } = await render()
    const root = {
      ...strictDraftSkill(),
      id: 'skill-grill-me',
      name: 'grill-me',
      installationRole: 'root' as const,
      dependencies: [{ id: 'skill-grilling', name: 'grilling', version: '0.1.0', status: 'published' as const, depth: 1 }],
    }
    const dependency = {
      ...strictDraftSkill(),
      id: 'skill-grilling',
      name: 'grilling',
      status: 'published' as const,
      installationRole: 'dependency' as const,
    }
    content.skills.splice(0, content.skills.length, root, dependency)
    await flushPromises()

    expect(wrapper.get('#capability-tab-skills').text()).toContain('Skill 列表 1')
    expect(wrapper.findAll('[data-action="view-skill"]')).toHaveLength(1)
    expect(wrapper.get('.skill-primary-cell').text()).toContain('入口 Skill')
    expect(wrapper.get('.skill-dependencies').text()).toContain('依赖 1')
    expect(wrapper.get('.skill-dependency-chip').text()).toContain('grilling')

    await wrapper.get('.skill-dependency-chip').trigger('click')
    await flushPromises()
    expect(wrapper.get('.el-drawer').text()).toContain('依赖 Skill（员工端不单独展示）')
  })

  it('flags a published Skill whose Python dependencies the execution image lacks', async () => {
    const { wrapper, content } = await render()
    const skill = { ...strictDraftSkill(), status: 'published' as const, activeVersion: '0.1.0', missingPythonDependencies: ['pandas', '模块 sklearn'] }
    content.skills.splice(0, content.skills.length, skill)
    await flushPromises()

    const label = wrapper.get('.skill-dependency-gap-label')
    expect(label.text()).toBe('依赖缺失')
    expect(label.attributes('title')).toBe('执行镜像缺少：pandas、模块 sklearn')

    await wrapper.get('[data-action="view-skill"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.el-drawer [role="alert"]').text()).toContain('当前执行镜像缺少已发布版本需要的 Python 依赖：pandas、模块 sklearn')

    content.skills.splice(0, content.skills.length, { ...skill, missingPythonDependencies: undefined })
    await flushPromises()
    expect(wrapper.find('.skill-dependency-gap-label').exists()).toBe(false)
  })

  it('opens a progress dialog immediately and polls the real strict test run', async () => {
    const { wrapper, content } = await render()
    const skill = strictDraftSkill()
    content.skills.push(skill)
    await flushPromises()
    let resolveStart!: (value: import('../types/domain').SkillTestRunProgress) => void
    vi.spyOn(content, 'startSkillTestRun').mockReturnValue(new Promise(resolve => { resolveStart = resolve }))
    const getProgress = vi.spyOn(content, 'getSkillTestRun').mockResolvedValue({
      runId: 'run-strict-1', skillId: skill.id, version: skill.version, status: 'passed', resultSummary: '这是一段不应直接展示的 DSH 详细回复。', testedAt: '2026-09-13T15:01:00.000Z',
      steps: [
        { id: `activation:${skill.id}`, title: '激活根 Skill', description: '已验证锁定内容', status: 'completed' },
        { id: 'result', title: '核验发布条件', description: '这是一段不应在进度步骤中展示的 DSH 完整业务回复。', status: 'completed' },
      ],
    })
    await wrapper.get('[data-action="publish-skill"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('.skill-test-dialog').text()).toContain('正在创建 DSH 严格试运行')
    expect(wrapper.find('[data-testid="skill-action-feedback"]').exists()).toBe(false)

    vi.useFakeTimers()
    resolveStart({
      runId: 'run-strict-1', skillId: skill.id, version: skill.version, status: 'running',
      steps: [{ id: 'activation', title: '激活根 Skill', description: '等待 DSH 调用 activate_skill', status: 'running' }],
    })
    await flushPromises()
    expect(wrapper.get('.skill-test-dialog').text()).toContain('Run run-strict-1')
    expect(wrapper.get('.skill-test-dialog').text()).toContain('激活根 Skill')

    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(getProgress).toHaveBeenCalledWith(skill.id, 'run-strict-1')
    expect(wrapper.get('.skill-test-dialog').text()).toContain('试运行通过')
    expect(wrapper.get('.skill-test-dialog__result').text()).toContain('可以发布')
    expect(wrapper.get('.skill-test-dialog__result').text()).toContain('1 个 Skill 已验证，DSH 已返回有效结果')
    expect(wrapper.get('.skill-test-dialog').text()).not.toContain('不应直接展示的 DSH 详细回复')
    expect(wrapper.get('.skill-test-dialog').text()).not.toContain('不应在进度步骤中展示的 DSH 完整业务回复')
    expect(wrapper.get('.skill-test-progress').text()).toContain('全部发布条件均已通过')
    expect(wrapper.get('[data-testid="skill-action-feedback"]').text()).toContain('请在试运行窗口确认结果后发布')
  })

  it('publishes only after the administrator confirms the completed result', async () => {
    const { wrapper, content } = await render()
    const skill = strictDraftSkill()
    content.skills.push(skill)
    await flushPromises()
    vi.spyOn(content, 'startSkillTestRun').mockResolvedValue({
      runId: 'run-strict-2', skillId: skill.id, version: skill.version, status: 'passed', resultSummary: '根 Skill 与依赖均已激活。', testedAt: '2026-09-13T15:01:00.000Z',
      steps: [{ id: 'result', title: '生成并核验试运行结果', description: '全部门禁通过', status: 'completed' }],
    })
    const publish = vi.spyOn(content, 'setSkillStatus').mockResolvedValue({ ...skill, status: 'published', activeVersion: skill.version })
    await wrapper.get('[data-action="publish-skill"]').trigger('click')
    await flushPromises()

    expect(publish).not.toHaveBeenCalled()
    const publishButton = wrapper.findAll('button').find(button => button.text() === '确认结果并发布')
    expect(publishButton).toBeDefined()
    await publishButton!.trigger('click')
    await flushPromises()
    expect(publish).toHaveBeenCalledWith(skill.id, 'published')
    expect(wrapper.get('.skill-test-dialog').text()).toContain('Skill 已发布')
    expect(wrapper.get('[data-testid="skill-action-feedback"]').text()).toContain('Skill 已发布')
  })

  it('limits “全部检查” to three concurrent connector checks and reports per-item failures', async () => {
    const { wrapper, content } = await render(true, '/connectors')
    const connectors = Array.from({ length: 7 }, (_, index) => ({
      ...offlinePendingMcp(),
      id: `connector-mcp-batch-${index}`,
      name: `批量检查 MCP ${index}`,
      status: 'disabled' as const,
    }))
    content.connectors.splice(0, content.connectors.length, ...connectors)
    await flushPromises()

    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<() => void> = []
    const check = vi.spyOn(content, 'checkConnector').mockImplementation((connectorId: string) => {
      const connector = connectors.find(item => item.id === connectorId)!
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise((resolve, reject) => {
        pending.push(() => {
          inFlight -= 1
          if (connector.id === 'connector-mcp-batch-4') reject(new Error('MCP 探测失败：timeout'))
          else resolve({ ...connector, status: 'healthy' })
        })
      })
    })
    const error = vi.spyOn(ElNotification, 'error').mockImplementation(() => ({ close: () => undefined }))
    const success = vi.spyOn(ElMessage, 'success').mockImplementation(() => undefined as never)

    await wrapper.get('[data-action="refresh-connectors"]').trigger('click')
    await flushPromises()
    expect(inFlight, '最多同时 3 个连接器在途检查').toBe(3)

    // 每释放一轮，队列补位；任何时刻在途都不超过 3。
    for (let wave = 0; wave < 3; wave += 1) {
      const batch = pending.splice(0)
      expect(batch.length).toBeGreaterThan(0)
      batch.forEach(release => release())
      await flushPromises()
      expect(inFlight).toBeLessThanOrEqual(3)
    }
    expect(maxInFlight).toBe(3)
    expect(check).toHaveBeenCalledTimes(7)
    expect(pending).toHaveLength(0)

    // 逐项失败与部分成功：失败项保留自己的原因，其余 6 项照常更新并计数。
    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      title: '1 个连接器检查失败',
      message: expect.stringContaining('批量检查 MCP 4（MCP 探测失败：timeout）'),
    }))
    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('其余 6 个连接器已按本次结果更新'),
    }))
    expect(success).not.toHaveBeenCalled()
  })

  it('confirms that enabling probes first and keeps the connector disabled when the probe fails', async () => {
    const { wrapper, content } = await render(true, '/connectors')
    const connector = { ...offlinePendingMcp(), status: 'disabled' as const }
    content.connectors.splice(0, content.connectors.length, connector)
    await flushPromises()

    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const failure = 'MCP Connector「离线待审核 MCP」启用探测失败（timeout），连接器保持停用'
    const enable = vi.spyOn(content, 'setMcpConnectorStatus').mockRejectedValue(new Error(failure))
    const error = vi.spyOn(ElMessage, 'error').mockImplementation(() => undefined as never)

    const enableButton = wrapper.findAll('button').find(button => button.text().trim() === '启用')
    expect(enableButton).toBeDefined()
    await enableButton!.trigger('click')
    await flushPromises()

    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('启用前会先探测连接器'),
      `启用“${connector.name}”？`,
      expect.anything(),
    )
    expect(confirm.mock.calls[0]![0]).not.toContain('仅能力摘要')
    expect(enable).toHaveBeenCalledWith(connector.id, 'enabled')
    expect(error).toHaveBeenCalledWith(failure)
    // 失败不得乐观显示“已生效”，连接器保持停用。
    expect(wrapper.get('.el-table__row').text()).toContain('已停用')
    expect(wrapper.get('.el-table__row').text()).not.toContain('已生效')
  })
})
