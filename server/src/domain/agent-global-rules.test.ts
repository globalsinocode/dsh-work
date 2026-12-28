import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assertGlobalRuleLimits, carriesGlobalRules, normalizeRuleContent, normalizeRuleName, platformRulesSha256 } from './agent-global-rules.ts'

test('全局规则：名称与内容按码点计字数，拒绝空白与存不了的字符', () => {
  assert.equal(normalizeRuleName('  应用  统一发布 '), '应用 统一发布')
  assert.equal(normalizeRuleName('😀'.repeat(40)).length, 80)
  assert.throws(() => normalizeRuleName('字'.repeat(41)), /40 字/)
  assert.throws(() => normalizeRuleName(' '), /名称/)
  assert.throws(() => normalizeRuleName('a\0b'), /名称含有无法保存/)
  assert.throws(() => normalizeRuleName('a\ud83d'), /名称含有无法保存/)
  assert.equal(normalizeRuleContent(' 第一行\r\n第二行 '), '第一行\n第二行')
  assert.ok(normalizeRuleContent('😀'.repeat(2000)))
  assert.throws(() => normalizeRuleContent('字'.repeat(2001)), /2000 字/)
  assert.throws(() => normalizeRuleContent('a\0b'), /无法保存/)
  assert.throws(() => normalizeRuleContent('a\ud83d'), /无法保存/)
  assert.throws(() => normalizeRuleContent(undefined), /内容/)
})

test('全局规则：最多 20 条，已启用合计不超过 4000 字，停用的不计', () => {
  const rule = (length: number, enabled = true) => ({ content: '字'.repeat(length), enabled })
  assertGlobalRuleLimits([rule(2000), rule(2000), rule(2000, false)])
  assert.throws(() => assertGlobalRuleLimits([rule(2000), rule(2000), rule(1)]), /4001 字/)
  assertGlobalRuleLimits(Array.from({ length: 20 }, () => rule(1)))
  assert.throws(() => assertGlobalRuleLimits(Array.from({ length: 21 }, () => rule(1, false))), /最多 20 条/)
})

test('全局规则：只有员工对话、定时任务、主动任务与发布试运行携带', () => {
  for (const purpose of [undefined, 'automation', 'agent-routine', 'agent-release-trial']) assert.equal(carriesGlobalRules(purpose), true, String(purpose))
  for (const purpose of ['group-auto-reply', 'session-summary', 'admin-assistant', 'admin-skill-install', 'admin-skill-test', 'prompt-enhancement']) {
    assert.equal(carriesGlobalRules(purpose), false, purpose)
  }
})

test('全局规则：摘要区分顺序与分条方式', () => {
  const digest = (...items: string[][]) => platformRulesSha256(items.map(([id, content]) => ({ id: id!, content: content! })))
  assert.notEqual(digest(['a', '一'], ['b', '二']), digest(['b', '二'], ['a', '一']))
  assert.notEqual(digest(['a', '一\n二']), digest(['a', '一'], ['b', '二']))
})
