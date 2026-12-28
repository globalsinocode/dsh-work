import assert from 'node:assert/strict'
import { assertPlatformToolPurpose, platformToolContracts } from './platform-tool-contracts.ts'
import { test } from 'node:test'
import {
  APP_DEVELOPER_AGENT_ID,
  appShortcutToolNames,
  artifactVerificationToolNames,
  GROUP_ASSISTANT_AGENT_ID,
  knowledgeSearchToolNames,
  agentBuiltinToolNames, agentRecommendationToolNames, askUserToolNames, proposePlanToolNames, builtinTool, builtinToolsWithParameters, executionToolNames, invalidSkillToolReferences, isDshBuiltinTool,
  normalizeDisabledTools, skillCreationToolNames, skillToolName, unavailableSkillTools,
} from './builtin-tools.ts'

// 读取网页方案（精简版）：独立开关，与联网搜索互不影响；Skill 不能声明，allowed-tools 中的 WebFetch 保持忽略。
test('web_fetch assembles only when its own version switch is on and cannot be declared by Skills', () => {
  const tool = builtinTool('web_fetch')
  assert.deepEqual({ source: tool?.source, effect: tool?.effect, assembly: tool?.assembly }, { source: 'dsh', effect: 'read', assembly: 'agent-opt-in' })
  assert.equal(isDshBuiltinTool('web_fetch'), true, 'Runtime 可紧急停用')
  assert.equal(agentBuiltinToolNames({ webSearchEnabled: false }).includes('web_fetch'), false)
  assert.equal(agentBuiltinToolNames({ webSearchEnabled: true }).includes('web_fetch'), false)
  const fetchOnly = agentBuiltinToolNames({ webSearchEnabled: false, webFetchEnabled: true })
  assert.equal(fetchOnly.includes('web_fetch'), true)
  assert.equal(fetchOnly.includes('web_search'), false)
  assert.equal(agentBuiltinToolNames({ webSearchEnabled: false, webFetchEnabled: true, disabledTools: ['web_fetch'] }).includes('web_fetch'), false)
  assert.equal(skillToolName('WebFetch'), undefined)
  assert.equal(skillToolName('web_fetch'), undefined)
  assert.deepEqual(invalidSkillToolReferences(['web_fetch@1.0.0']), ['web_fetch@1.0.0'])
  assert.deepEqual(unavailableSkillTools(['web_fetch@1.0.0'], { webSearchEnabled: true }), ['web_fetch@1.0.0（平台不提供该工具）'])
})

// 执行隔离阶段 2：bash 由平台在执行容器可用时装配，不进入 Agent 快照，也不能由 Skill 声明。
test('bash is a DSH tool assembled only when the execution container is available', () => {
  const bash = builtinTool('bash')
  assert.equal(bash?.source, 'dsh')
  assert.equal(bash?.risk, 'medium')
  assert.equal(bash?.assembly, 'execution-container')
  assert.equal(isDshBuiltinTool('bash'), true, 'Runtime emergency disable applies to bash')
  assert.deepEqual(normalizeDisabledTools(['bash']), ['bash'])
  assert.deepEqual(executionToolNames(), ['bash'])
  for (const webSearchEnabled of [false, true]) {
    assert.equal(agentBuiltinToolNames({ webSearchEnabled }).includes('bash'), false)
  }
})

test('Skills cannot declare bash: allowed-tools Bash stays an unsupported requirement', () => {
  assert.equal(skillToolName('Bash'), undefined)
  assert.equal(skillToolName('Read'), 'read')
  assert.deepEqual(invalidSkillToolReferences(['bash@1.0.0', 'read@1.0.0']), ['bash@1.0.0'])
  assert.deepEqual(unavailableSkillTools(['bash@1.0.0'], { webSearchEnabled: true }), ['bash@1.0.0（平台不提供该工具）'])
})

// 功能规则 2.4：推荐工具只在开启开关的个人对话中装配，Skill 不能声明。
test('agent recommendation tools assemble only for enabled personal conversations', () => {
  const names = ['list_colleague_agents', 'recommend_agents']
  assert.deepEqual(agentRecommendationToolNames({ enabled: true, personalConversation: true, groupDiscussion: false }), names)
  assert.deepEqual(agentRecommendationToolNames({ enabled: true, personalConversation: false, groupDiscussion: false, agentId: GROUP_ASSISTANT_AGENT_ID }), [])
  assert.deepEqual(agentRecommendationToolNames({ enabled: false, personalConversation: true, groupDiscussion: false }), [])
  // GC-S4：群聊中只有群助手能推荐。
  assert.deepEqual(agentRecommendationToolNames({ enabled: true, personalConversation: false, groupDiscussion: true, agentId: GROUP_ASSISTANT_AGENT_ID }), names)
  assert.deepEqual(agentRecommendationToolNames({ enabled: true, personalConversation: false, groupDiscussion: true, agentId: 'agent-other' }), [])
  assert.deepEqual(agentRecommendationToolNames({ enabled: false, personalConversation: false, groupDiscussion: true, agentId: GROUP_ASSISTANT_AGENT_ID }), [])
  for (const name of ['list_colleague_agents', 'recommend_agents']) {
    assert.equal(builtinTool(name)?.assembly, 'personal-conversation')
    assert.equal(isDshBuiltinTool(name), false, 'platform tools are not emergency-disabled as DSH tools')
    assert.deepEqual(invalidSkillToolReferences([`${name}@1.0.0`]), [`${name}@1.0.0`])
  }
  assert.equal(agentBuiltinToolNames({ webSearchEnabled: true }).includes('list_colleague_agents'), false)
})

// 功能规则 5.6：开启开关的个人对话装配；草稿只能经 bash 写出，bash 被停用时不装配保存工具。
test('Skill creation tools assemble only for enabled personal conversations, saving only with bash', () => {
  assert.deepEqual(skillCreationToolNames({ enabled: true, personalConversation: true, bashAvailable: true }), ['list_available_skills', 'skill_draft_save'])
  assert.deepEqual(skillCreationToolNames({ enabled: true, personalConversation: true, bashAvailable: false }), ['list_available_skills'])
  assert.deepEqual(skillCreationToolNames({ enabled: true, personalConversation: false, bashAvailable: true }), [])
  assert.deepEqual(skillCreationToolNames({ enabled: false, personalConversation: true, bashAvailable: true }), [])
  for (const name of ['list_available_skills', 'skill_draft_save']) {
    assert.equal(builtinTool(name)?.assembly, 'personal-conversation')
    assert.equal(builtinTool(name)?.source, 'platform')
    assert.deepEqual(invalidSkillToolReferences([`${name}@1.0.0`]), [`${name}@1.0.0`], 'Skills cannot declare it')
  }
})

// 功能规则第 11 节（KO9）：个人对话且执行前检索为 ok 时装配，不需要 Agent 开关。
test('knowledge search tool assembles only for personal conversations whose pre-retrieval succeeded', () => {
  assert.deepEqual(knowledgeSearchToolNames({ personalConversation: true, groupDiscussion: false, knowledgeStatus: 'ok' }), ['knowledge_search'])
  for (const status of ['not_selected', 'skipped', 'unavailable', 'not_applicable', undefined]) {
    assert.deepEqual(knowledgeSearchToolNames({ personalConversation: true, groupDiscussion: false, knowledgeStatus: status }), [], String(status))
  }
  assert.deepEqual(knowledgeSearchToolNames({ personalConversation: false, groupDiscussion: false, knowledgeStatus: 'ok' }), [])
  assert.deepEqual(knowledgeSearchToolNames({ personalConversation: false, groupDiscussion: true, knowledgeStatus: 'ok' }), ['knowledge_search'])
  assert.equal(builtinTool('knowledge_search')?.assembly, 'personal-conversation')
  assert.equal(builtinTool('knowledge_search')?.effect, 'read')
  assert.ok(builtinTool('knowledge_search')?.constraints.includes('每次回答最多 6 次，只读'))
  assert.deepEqual(invalidSkillToolReferences(['knowledge_search@1.0.0']), ['knowledge_search@1.0.0'], 'Skills cannot declare it')
  // 读工具：平台工具桥只为写工具登记 task_operations，检索词与结果不会写入（KS6）。
  assert.equal(platformToolContracts.knowledge_search.effect, 'read')
})

test('verify_artifact assembles when any artifact writing tool is present and cannot be declared by Skills', () => {
  assert.deepEqual(artifactVerificationToolNames(['read', 'glob']), [])
  assert.deepEqual(artifactVerificationToolNames(['read', 'write']), ['verify_artifact'])
  assert.deepEqual(artifactVerificationToolNames(['bash']), ['verify_artifact'])
  assert.deepEqual(artifactVerificationToolNames(['python_execute']), ['verify_artifact'])
  assert.equal(builtinTool('verify_artifact')?.source, 'platform')
  assert.equal(builtinTool('verify_artifact')?.effect, 'read')
  assert.equal(builtinTool('verify_artifact')?.assembly, 'runtime')
  assert.deepEqual(invalidSkillToolReferences(['verify_artifact@1.0.0']), ['verify_artifact@1.0.0'])
})

// 运行参数 RP-S1（方案 4.6）：内置工具目录的读取网页约束按当前上限填写，其他工具不变。
test('the builtin tool catalog states the current web_fetch limit', () => {
  const tools = builtinToolsWithParameters(3)
  assert.ok(tools.find(tool => tool.name === 'web_fetch')!.constraints.includes('每次运行最多 3 次'))
  assert.ok(builtinTool('web_fetch')!.constraints.includes('每次运行最多 10 次'))
  assert.deepEqual(tools.find(tool => tool.name === 'bash'), builtinTool('bash'))
})

// 功能规则 2.5：提问工具只在 Agent 版本开启且是个人对话或群聊时装配，是平台工具，Runtime 不能当作 DSH 工具停用。
test('ask_user assembles only in personal conversations and group chats of agents that enable it', () => {
  const tool = builtinTool('ask_user')
  assert.deepEqual({ source: tool?.source, assembly: tool?.assembly }, { source: 'platform', assembly: 'employee-conversation' })
  assert.ok(platformToolContracts.ask_user)
  assert.deepEqual(askUserToolNames({ enabled: true, personalConversation: true, groupDiscussion: false }), ['ask_user'])
  assert.deepEqual(askUserToolNames({ enabled: true, personalConversation: false, groupDiscussion: true }), ['ask_user'])
  assert.deepEqual(askUserToolNames({ enabled: true, personalConversation: false, groupDiscussion: false }), [], '任务对话、定时执行等不装配')
  assert.deepEqual(askUserToolNames({ enabled: false, personalConversation: true, groupDiscussion: false }), [])
  assert.deepEqual(askUserToolNames({ enabled: false, personalConversation: false, groupDiscussion: true }), [])
  assert.equal(agentBuiltinToolNames({ askUserEnabled: true }).includes('ask_user'), false, '不进入 Agent 快照的默认工具')
})

// 功能规则 2.6：计划工具只在 Agent 版本开启且是员工个人对话时装配。
test('propose_plan assembles only in personal conversations of agents that enable it', () => {
  const tool = builtinTool('propose_plan')
  assert.deepEqual({ source: tool?.source, assembly: tool?.assembly }, { source: 'platform', assembly: 'personal-conversation' })
  assert.ok(platformToolContracts.propose_plan)
  assert.deepEqual(proposePlanToolNames({ enabled: true, personalConversation: true }), ['propose_plan'])
  assert.deepEqual(proposePlanToolNames({ enabled: true, personalConversation: false }), [])
  assert.deepEqual(proposePlanToolNames({ enabled: false, personalConversation: true }), [])
})

// 功能规则 2.7：委派子任务由 Agent 版本开关装配到该 Agent 的全部员工侧运行，DSH 侧由 dsh-work 工具策略注册。
test('delegate_task is a DSH tool assembled by the subagents switch and cannot be declared by a Skill', () => {
  const tool = builtinTool('delegate_task')
  assert.deepEqual({ source: tool?.source, assembly: tool?.assembly }, { source: 'dsh', assembly: 'agent-opt-in' })
  assert.equal(platformToolContracts['delegate_task' as keyof typeof platformToolContracts], undefined, '不经平台工具桥')
  assert.equal(agentBuiltinToolNames({ subagentsEnabled: true }).includes('delegate_task'), true)
  assert.equal(agentBuiltinToolNames({ subagentsEnabled: false }).includes('delegate_task'), false)
  assert.equal(agentBuiltinToolNames({ subagentsEnabled: true, disabledTools: ['delegate_task'] }).includes('delegate_task'), false, 'Runtime 可紧急停用')
  assert.equal(skillToolName('DelegateTask'), undefined)
  assert.deepEqual(invalidSkillToolReferences(['delegate_task@1.0.0']), ['delegate_task@1.0.0'])
})

// 功能规则 5.7：个人应用目录工具仅预置应用开发专家在个人对话中装配，无管理端开关，Skill 不能声明。
test('app shortcut tools assemble only for agent-app-developer in personal conversations', () => {
  assert.deepEqual(appShortcutToolNames({ agentId: APP_DEVELOPER_AGENT_ID, personalConversation: true }), ['app_shortcut_save', 'app_shortcut_remove'])
  assert.deepEqual(appShortcutToolNames({ agentId: APP_DEVELOPER_AGENT_ID, personalConversation: false }), [])
  assert.deepEqual(appShortcutToolNames({ agentId: 'agent-other', personalConversation: true }), [])
  assert.deepEqual(appShortcutToolNames({ agentId: undefined, personalConversation: true }), [])

  for (const name of ['app_shortcut_save', 'app_shortcut_remove'] as const) {
    const tool = builtinTool(name)
    assert.deepEqual(
      { source: tool?.source, effect: tool?.effect, risk: tool?.risk, assembly: tool?.assembly },
      { source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation' },
    )
    assert.ok(tool?.constraints.some(item => item.includes('仅应用开发专家，仅本人可见')), `${name} 约束需说明仅应用开发专家且仅本人可见`)
    assert.equal(isDshBuiltinTool(name), false)
    assert.deepEqual(invalidSkillToolReferences([`${name}@1.0.0`]), [`${name}@1.0.0`])
    assert.equal(agentBuiltinToolNames({ webSearchEnabled: true, skillCreationEnabled: true }).includes(name), false)
    assert.equal(platformToolContracts[name].effect, 'write')
    assert.equal(platformToolContracts[name].retryPolicy, 'never')
    for (const purpose of ['automation', 'agent-routine', 'agent-release-trial', 'admin-assistant'] as const) {
      assert.throws(() => assertPlatformToolPurpose({ purpose, tools: [{ id: name, version: '1.0.0' }] }), /不允许用于当前运行用途/)
    }
    assert.doesNotThrow(() => assertPlatformToolPurpose({ purpose: undefined, tools: [{ id: name, version: '1.0.0' }] }))
  }
})
