import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildContextReceipt } from './context-receipt.ts'

const hex = (char: string) => char.repeat(64)

test('上下文回执：企业规则只给条数、字数与摘要，不含正文', () => {
  const receipt = buildContextReceipt({
    attemptId: 'attempt-1', manifestSha256: null, activatedSkills: new Set(),
    manifest: { platform_rules: { revision: 3, sha256: hex('a'), items: [{ id: 'r1', content: '规则甲' }, { id: 'r2', content: '规则乙丙' }] } },
  })
  assert.deepEqual(receipt.items, [{ kind: 'platform_rules', label: null, detail: '2 条', size: 7, hash: 'aaaaaaaaaaaa', delivery: 'prompt', loaded: null }])
})

test('上下文回执：按来源投影类型、大小、短摘要与投递方式，不含正文与私人名称', () => {
  const receipt = buildContextReceipt({
    attemptId: 'attempt-1',
    manifestSha256: hex('a'),
    activatedSkills: new Set(['skill-a@1.0.0']),
    manifest: {
      agent_configuration: {
        system_prompt: '系统提示词',
        skill_instructions: [
          { id: 'skill-a', name: '合同审阅', version: '1.0.0', instructions: '要点', instructions_sha256: hex('b'), files: [{}, {}] },
          { id: 'skill-b', version: '2.0.0' },
        ],
      },
      input: {
        message: '机密问题正文',
        quoted_message: { role: 'user', sender: '周启明', sent_at: '2026-12-26T06:05:00.000Z', content: '引用正文', truncated: true },
        conversation_history: [{ role: 'user', content: '一二三' }, { role: 'assistant', content: '四五' }],
        conversation_summary: { content: '摘要', covered_message_count: 8, sha256: hex('c') },
        file_mounts: [{ source_name: '员工私人文件.pdf', media_type: 'application/pdf', content: 'abcd', content_sha256: `sha256:${hex('d')}` }],
      },
      knowledge_context: [{ title: '采购制度', version: 'v3', excerpt: '片段', contentChecksum: hex('e') }],
      memory_context: [
        { title: '我的偏好', kind: 'preference', visibility: 'private', version: 2, excerpt: 'x', contentDigest: hex('f') },
        { title: '组织经验', kind: 'experience', visibility: 'organization', version: 1, excerpt: 'yy', contentDigest: hex('1') },
      ],
      project_context: {
        brief: { version_no: 4, content: '简报', content_sha256: hex('2') },
        archive: { version_no: 2, items: ['甲', '乙乙'], items_sha256: hex('3') },
      },
      mcp_connections: [{ connector_id: 'c1', server_name: 'ERP', endpoint: 'https://internal.example', capability_digest: hex('4') }],
    },
  })
  assert.equal(receipt.manifestHash, 'aaaaaaaaaaaa')
  const byKind = (kind: string) => receipt.items.filter(item => item.kind === kind)
  assert.deepEqual(byKind('message')[0], { kind: 'message', label: null, detail: null, size: 6, hash: null, delivery: 'prompt', loaded: null })
  assert.deepEqual(byKind('quote')[0], { kind: 'quote', label: null, detail: '只含开头部分', size: 4, hash: null, delivery: 'prompt', loaded: null })
  assert.deepEqual(byKind('history')[0]?.detail, '2 条')
  assert.equal(byKind('history')[0]?.size, 5)
  assert.equal(byKind('summary')[0]?.detail, '覆盖 8 条消息')
  const file = byKind('file')[0]!
  assert.equal(file.label, null, '附件不显示文件名')
  assert.equal(file.hash, 'dddddddddddd')
  assert.equal(file.delivery, 'file')
  assert.equal(byKind('knowledge')[0]?.label, '采购制度')
  const [privateMemory, orgMemory] = byKind('memory')
  assert.equal(privateMemory?.label, null, '私人记忆不显示标题')
  assert.equal(privateMemory?.detail, '私人偏好 · v2')
  assert.equal(orgMemory?.label, '组织经验')
  assert.equal(byKind('project_archive')[0]?.detail, 'v2 · 2 条')
  assert.equal(byKind('project_archive')[0]?.size, 3)
  const [skillA, skillB] = byKind('skill')
  assert.equal(skillA?.loaded, true)
  assert.equal(skillA?.detail, 'v1.0.0 · 2 个文件')
  assert.equal(skillB?.loaded, false)
  assert.equal(skillB?.label, 'skill-b')
  assert.equal(byKind('mcp')[0]?.label, 'ERP')
  assert.equal(byKind('mcp')[0]?.loaded, null)
  // 回执中没有任何正文、文件名或连接地址。
  const serialized = JSON.stringify(receipt)
  for (const secret of ['机密问题正文', '员工私人文件', '我的偏好', 'internal.example', '一二三', '简报']) {
    assert.ok(!serialized.includes(secret), secret)
  }
})

test('上下文回执：历史或损坏的 Manifest 不抛错，读不出的项跳过', () => {
  assert.deepEqual(buildContextReceipt({ attemptId: 'a', manifest: {}, manifestSha256: null, activatedSkills: new Set() }),
    { attemptId: 'a', manifestHash: null, items: [] })
  const receipt = buildContextReceipt({
    attemptId: 'a', manifestSha256: 'not-a-hash', activatedSkills: new Set(),
    manifest: { input: { file_mounts: 'oops', conversation_history: [null, 1] }, knowledge_context: [null], agent_configuration: { skill_instructions: [{}] } },
  })
  assert.deepEqual(receipt.items, [])
  assert.equal(receipt.manifestHash, null)
})

test('上下文回执：有出站网络的 Attempt 列出启动时的出站白名单', () => {
  const base = { attemptId: 'attempt-1', manifest: {}, manifestSha256: null, activatedSkills: new Set<string>() }
  assert.equal(buildContextReceipt(base).items.some(item => item.kind === 'egress'), false)
  const receipt = buildContextReceipt({ ...base, egressAllowlist: [{ host: 'ferry.corp.example', ports: [443, 8443] }, { host: 'git.corp.example', ports: [443] }] })
  assert.deepEqual(receipt.items.find(item => item.kind === 'egress'), {
    kind: 'egress', delivery: 'tool', label: '出站白名单', detail: 'ferry.corp.example:443/8443、git.corp.example:443',
    size: null, hash: null, loaded: null,
  })
})

test('上下文回执：启动时跳过的个人授权 MCP 标为未加载并写明原因（UA-S1 5.4）', () => {
  const hex = (char: string) => char.repeat(64)
  const receipt = buildContextReceipt({
    attemptId: 'attempt-ua', manifestSha256: null, activatedSkills: new Set(),
    skippedMcpConnectors: new Map([['c-github', 'needs_reauth'], ['c-jira', 'not_authorized']]),
    manifest: {
      mcp_connections: [
        { connector_id: 'c-crm', server_name: 'crm', capability_digest: hex('4') },
        { connector_id: 'c-github', server_name: 'github', capability_digest: hex('0') },
        { connector_id: 'c-jira', server_name: 'jira', capability_digest: hex('0') },
      ],
    },
  })
  assert.deepEqual(receipt.items.map(item => [item.label, item.detail, item.loaded]), [
    ['crm', null, null], ['github', '需要重新授权', false], ['jira', '未授权', false],
  ])
})
