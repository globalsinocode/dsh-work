import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizePlan } from './agent-plan-service.ts'

test('normalizePlan trims text and drops empty details', () => {
  assert.deepEqual(normalizePlan({ summary: ' 汇总本月销售 ', steps: [{ title: ' 读取明细 ', detail: ' ' }, { title: '生成报表', detail: ' 按区域 ' }] }), {
    summary: '汇总本月销售',
    steps: [{ title: '读取明细' }, { title: '生成报表', detail: '按区域' }],
  })
})

test('normalizePlan rejects the whole plan when any part is invalid', () => {
  const steps = [{ title: '一' }, { title: '二' }]
  assert.throws(() => normalizePlan({ summary: ' ', steps }), /计划概述/)
  assert.throws(() => normalizePlan({ summary: '概述', steps: [{ title: '只有一步' }] }), /2～10 步/)
  assert.throws(() => normalizePlan({ summary: '概述', steps: Array.from({ length: 11 }, (_, i) => ({ title: `第${i}步` })) }), /2～10 步/)
  assert.throws(() => normalizePlan({ summary: '概述', steps: [{ title: '一' }, { title: '' }] }), /第 2 步的标题/)
  assert.throws(() => normalizePlan({ summary: '概述', steps: [{ title: '一' }, { title: '二', detail: '长'.repeat(201) }] }), /第 2 步的说明/)
})
