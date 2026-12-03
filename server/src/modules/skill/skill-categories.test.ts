import assert from 'node:assert/strict'
import test from 'node:test'

import { SKILL_CATEGORIES, isSkillCategory, normalizeSkillCategory } from './skill-categories.ts'
import { createSkillPackage, parseSkillPackage } from './skill-package.ts'

test('Skill 分类：清单内保留，缺省、空白和自由文本归默认分类', () => {
  for (const category of SKILL_CATEGORIES) {
    assert.equal(normalizeSkillCategory(category), category)
    assert.equal(isSkillCategory(category), true)
  }
  assert.equal(isSkillCategory('未登记分类'), false)
  assert.equal(normalizeSkillCategory('  文档办公  '), '文档办公')
  assert.equal(normalizeSkillCategory('已安装 Skill'), '通用协作')
  assert.equal(normalizeSkillCategory('员工创建 Skill'), '通用协作')
  assert.equal(normalizeSkillCategory(''), '通用协作')
  assert.equal(normalizeSkillCategory(undefined), '通用协作')
  assert.equal(normalizeSkillCategory(42), '通用协作')
})

test('Skill 包写入并解析规范分类，缺省时归默认分类', () => {
  const pkg = createSkillPackage({
    name: '周报整理',
    description: '把一周记录整理成周报。',
    instructions: '按团队模板整理本周工作，输出进展、风险与下周计划。',
    version: '0.1.0',
    toolIds: [],
    category: '文档办公',
  })
  assert.equal(pkg.category, '文档办公')
  assert.match(pkg.files[0]!.content, /category: "文档办公"/)

  const parsed = parseSkillPackage(new TextEncoder().encode(pkg.files[0]!.content))
  assert.equal(parsed.category, '文档办公')

  const noCategory = parseSkillPackage(new TextEncoder().encode([
    '---',
    'name: 旧包',
    'description: 没有分类的旧包。',
    '---',
    '按说明完成一件重复的小事，并输出结果。先检查输入，再按步骤处理，最后说明结果与需要人工确认的事项。',
  ].join('\n')))
  assert.equal(noCategory.category, '通用协作')
})
