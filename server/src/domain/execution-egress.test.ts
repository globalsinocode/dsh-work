import assert from 'node:assert/strict'
import test from 'node:test'

import {
  egressTargetAllowed,
  isEgressEligiblePurpose,
  normalizeEgressHost,
  normalizeEgressNote,
  parseEgressPorts,
} from './execution-egress.ts'

test('主机规范化：小写、去末尾点、Punycode、IPv6 压缩', () => {
  assert.equal(normalizeEgressHost(' Ferry.Corp.Example. '), 'ferry.corp.example')
  assert.equal(normalizeEgressHost('例子.测试'), 'xn--fsqu00a.xn--0zwm56d')
  assert.equal(normalizeEgressHost('10.0.0.8'), '10.0.0.8')
  assert.equal(normalizeEgressHost('2001:DB8:0:0::1'), '2001:db8::1')
  assert.equal(normalizeEgressHost('[2001:db8::1]'), '2001:db8::1')
})

test('主机拒绝通配符、协议、端口、路径与无效写法', () => {
  assert.throws(() => normalizeEgressHost('*.corp.example'), /通配符/)
  assert.throws(() => normalizeEgressHost('https://ferry.corp.example'), /不带协议/)
  assert.throws(() => normalizeEgressHost('ferry.corp.example:443'), /不带协议/)
  assert.throws(() => normalizeEgressHost('ferry.corp.example/x'), /不带协议/)
  assert.throws(() => normalizeEgressHost('a b'), /不带协议/)
  assert.throws(() => normalizeEgressHost('999.1.1.1'), /IP 地址无效/)
  assert.throws(() => normalizeEgressHost('-bad.example'), /主机名无效/)
  assert.throws(() => normalizeEgressHost(''), /填写主机/)
})

test('端口：文本或数组，去重升序，至少一个', () => {
  assert.deepEqual(parseEgressPorts('8443, 443，443'), [443, 8443])
  assert.deepEqual(parseEgressPorts([443]), [443])
  assert.throws(() => parseEgressPorts(''), /至少/)
  assert.throws(() => parseEgressPorts([]), /至少/)
  assert.throws(() => parseEgressPorts('0'), /1～65535/)
  assert.throws(() => parseEgressPorts('65536'), /1～65535/)
  assert.throws(() => parseEgressPorts('44a'), /1～65535/)
  assert.throws(() => parseEgressPorts([1.5]), /1～65535/)
})

test('备注去首尾空白并限制长度', () => {
  assert.equal(normalizeEgressNote(' Ferry '), 'Ferry')
  assert.equal(normalizeEgressNote(undefined), '')
  assert.throws(() => normalizeEgressNote('x'.repeat(201)), /200/)
})

test('EG3：只有员工交互、定时与主动任务可以出站', () => {
  assert.equal(isEgressEligiblePurpose(undefined), true)
  assert.equal(isEgressEligiblePurpose('automation'), true)
  assert.equal(isEgressEligiblePurpose('agent-routine'), true)
  for (const purpose of ['agent-release-trial', 'admin-assistant', 'admin-skill-test', 'session-summary', 'group-auto-reply', 'project-archive']) {
    assert.equal(isEgressEligiblePurpose(purpose), false, purpose)
  }
})

test('EG6：快照与当前白名单都包含才放行', () => {
  const snapshot = [{ host: 'ferry.corp.example', ports: [443, 8443] }]
  assert.equal(egressTargetAllowed(snapshot, snapshot, 'ferry.corp.example', 443), true)
  // 之后去掉的端口立即不放行
  assert.equal(egressTargetAllowed(snapshot, [{ host: 'ferry.corp.example', ports: [443] }], 'ferry.corp.example', 8443), false)
  // 之后新增的主机与端口不进入进行中的 Attempt
  const current = [{ host: 'ferry.corp.example', ports: [443, 8443, 9443] }, { host: 'git.corp.example', ports: [443] }]
  assert.equal(egressTargetAllowed(snapshot, current, 'ferry.corp.example', 9443), false)
  assert.equal(egressTargetAllowed(snapshot, current, 'git.corp.example', 443), false)
})
