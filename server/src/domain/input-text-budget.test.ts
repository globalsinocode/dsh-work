import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InputTextBudget } from './input-text-budget.ts'

test('XLSX can use the expanded budget without relaxing other limits or charging skipped files', () => {
  const budget = new InputTextBudget()
  const mb = 1024 * 1024
  assert.equal(budget.admit('a.XLSX', 15 * mb), null)
  assert.equal(budget.admit('b.csv', mb), null)
  assert.match(budget.admit('c.xlsx.txt', 1)!, /1 MB/)
  assert.match(budget.admit('d.xlsx', 4 * mb + 1)!, /20 MB/)
  assert.equal(budget.admit('e.xlsx', 4 * mb), null)
})
