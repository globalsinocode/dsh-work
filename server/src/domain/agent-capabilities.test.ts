import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  AGENT_CAPABILITIES, capabilityFlagsFromSpec, capabilityForBuiltinTool,
  enabledCapabilityTools, mergeCapabilityFlags, normalizeCapabilityFlags, specCapabilitySwitches, type AgentCapabilityDefinition,
} from './agent-capabilities.ts'
import { agentSpecFromConfiguration } from '../modules/agent/agent-spec.ts'
import { agentBuiltinToolNames, builtinTools, unavailableSkillTools } from '../modules/runtime/builtin-tools.ts'

// 新增开关只在注册表加一行：这里用一个假开关证明读写与工具装配都按表遍历，无需改其他代码。
const fakeRegistry: readonly AgentCapabilityDefinition[] = [
  ...AGENT_CAPABILITIES,
  { key: 'fakeTool', apiField: 'fakeToolEnabled', label: '假工具', switchLabel: '允许假工具', description: '测试用',
    introducedAfterEvidence: true, builtinTools: ['fake_tool'] },
]

test('假开关：规范化、编辑合并、spec 读写与工具装配都按注册表遍历', () => {
  const off = normalizeCapabilityFlags({}, fakeRegistry) as Record<string, boolean>
  assert.equal(off.fakeToolEnabled, false)
  const on = normalizeCapabilityFlags({ fakeToolEnabled: true, webSearchEnabled: 'yes' }, fakeRegistry) as Record<string, boolean>
  assert.equal(on.fakeToolEnabled, true)
  assert.equal(on.webSearchEnabled, false, '只有 true 算开启')

  // 编辑时省略的开关保留当前值。
  const merged = mergeCapabilityFlags({ webSearchEnabled: true }, { fakeToolEnabled: true }, fakeRegistry) as Record<string, boolean>
  assert.equal(merged.fakeToolEnabled, true)
  assert.equal(merged.webSearchEnabled, true)

  // 晚加入的开关关闭时不写入 spec；开启时写入。
  assert.equal('fakeTool' in specCapabilitySwitches(off, fakeRegistry), false)
  assert.equal((specCapabilitySwitches(on, fakeRegistry) as Record<string, unknown>).fakeTool, true)
  const roundTrip = capabilityFlagsFromSpec(specCapabilitySwitches(on, fakeRegistry), fakeRegistry) as Record<string, boolean>
  assert.deepEqual(roundTrip, on)

  assert.equal(capabilityForBuiltinTool('fake_tool', fakeRegistry)?.apiField, 'fakeToolEnabled')
  assert.deepEqual(enabledCapabilityTools(on, fakeRegistry), ['fake_tool'])
})

test('现有开关：spec 形状保持原样（早期开关始终写入，晚加入的只在开启时写入）', () => {
  const base = {
    id: 'agent-capability-registry', name: '注册表', description: '注册表测试', systemPrompt: '你是注册表测试助手，只回答授权问题。',
    welcomeMessage: '', examplePrompts: ['示例'], skills: [], timeoutSeconds: 300, maxToolCalls: 20, maxOutputBytes: 65536,
  }
  assert.deepEqual(agentSpecFromConfiguration(base, '0.1.0').capabilities, { skills: [], webSearch: false, projectTasks: false })
  assert.deepEqual(agentSpecFromConfiguration({ ...base, webFetchEnabled: true, skillCreationEnabled: true }, '0.1.0').capabilities,
    { skills: [], webSearch: false, projectTasks: false, skillCreation: true, webFetch: true })
})

test('每个由 Agent 开关装配的内置工具都在注册表中有对应开关', () => {
  for (const tool of builtinTools.filter(item => item.assembly === 'agent-opt-in')) {
    assert.ok(capabilityForBuiltinTool(tool.name), `${tool.name} 缺少能力开关`)
  }
  assert.deepEqual(agentBuiltinToolNames({ webFetchEnabled: true }).filter(name => name.startsWith('web_')), ['web_fetch'])
  assert.deepEqual(agentBuiltinToolNames({ webSearchEnabled: true }).filter(name => name.startsWith('web_')), ['web_search'])
})

test('Skill 所需工具按注册表判断对应开关', () => {
  assert.deepEqual(unavailableSkillTools(['web_search@1.0.0'], { webSearchEnabled: true }), [])
  assert.deepEqual(unavailableSkillTools(['web_search@1.0.0'], {}), ['web_search@1.0.0（Agent 未开启联网搜索）'])
  // Skill 不能声明读取网页，开启开关也一样。
  assert.deepEqual(unavailableSkillTools(['web_fetch@1.0.0'], { webFetchEnabled: true }), ['web_fetch@1.0.0（平台不提供该工具）'])
})
