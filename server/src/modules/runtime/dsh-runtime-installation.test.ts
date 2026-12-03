import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveDshPreflightTimeoutMs } from './dsh-runtime-installation.ts'

test('DSH 启动预检预算默认 30 秒', () => {
  assert.equal(resolveDshPreflightTimeoutMs(undefined), 30_000)
  assert.equal(resolveDshPreflightTimeoutMs(''), 30_000)
})

test('DSH 启动预检预算只接受 10000–120000 的原始整数毫秒', () => {
  assert.equal(resolveDshPreflightTimeoutMs('10000'), 10_000)
  assert.equal(resolveDshPreflightTimeoutMs('60000'), 60_000)
  assert.equal(resolveDshPreflightTimeoutMs('120000'), 120_000)
  for (const value of [' ', '9999', '120001', '0', '-1', 'abc', '1.5', ' 30000 ']) {
    assert.throws(() => resolveDshPreflightTimeoutMs(value), /DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS/)
  }
})
