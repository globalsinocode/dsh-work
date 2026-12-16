import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareAgentVersions, nextAgentVersion, parseAgentVersion } from './agent-version-number.ts'

test('版本号逐段按数值比较，不按字符串比较', () => {
  assert.ok(compareAgentVersions('0.10.0', '0.9.0') > 0)
  assert.ok(compareAgentVersions('1.0.0', '0.99.99') > 0)
  assert.ok(compareAgentVersions('0.2.1', '0.2.0') > 0)
  assert.equal(compareAgentVersions('0.3.0', '0.3.0'), 0)
  assert.deepEqual(['0.9.0', '0.10.0', '0.1.0'].sort((a, b) => compareAgentVersions(b, a)), ['0.10.0', '0.9.0', '0.1.0'])
})

test('新版本以现有最大版本为基准，只递增 minor、patch 归零', () => {
  assert.equal(nextAgentVersion(['0.1.0', '0.10.0', '0.9.0'], '0.1.0'), '0.11.0')
  assert.equal(nextAgentVersion(['1.2.3'], '0.1.0'), '1.3.0')
  // 回滚到旧版本后再编辑：基准仍是最大版本，不是来源版本。
  assert.equal(nextAgentVersion(['0.1.0', '0.2.0', '0.3.0'], '0.1.0'), '0.4.0')
  assert.equal(nextAgentVersion([], '0.1.0'), '0.2.0')
})

test('格式不是三段非负整数的版本号直接报错', () => {
  for (const invalid of ['1.0', '1.0.0.0', 'v1.0.0', '1.a.0', '']) {
    assert.throws(() => parseAgentVersion(invalid), /Agent 版本号格式无效/)
  }
})
