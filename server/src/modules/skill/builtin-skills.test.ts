import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  BUILTIN_SKILL_SCENARIOS, isBuiltinSkillReference, isReservedBuiltinSkillName, loadBuiltinSkillCatalog,
  normalizeBuiltinSkillScenarios,
} from './builtin-skills.ts'
import { toRuntimeManifestSkill } from '../run/orchestration/manifest-helpers.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../config/builtin-skills')

test('the shipped built-in Skills load, cover each scenario once and only declare read tools', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  assert.deepEqual(catalog.skills.map(skill => skill.scenario).sort(), [...BUILTIN_SKILL_SCENARIOS].sort())
  for (const skill of catalog.skills) {
    assert.equal(isBuiltinSkillReference(`${skill.id}@${skill.version}`), true)
    assert.equal(isReservedBuiltinSkillName(skill.name), true)
    assert.match(skill.version, /^\d+\.\d+\.\d+$/)
    assert.ok(skill.tools.every(tool => ['read@1.0.0', 'glob@1.0.0', 'grep@1.0.0'].includes(tool)), skill.id)
    assert.ok(skill.instructions.length > 200, skill.id)
  }
})

test('resolve returns inline Skills and records disabled and covered ones', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  const all = catalog.resolve({ disabled: [], covering: [] })
  assert.equal(all.skills.length, 3)
  assert.deepEqual(all.exclusions, [])
  const manifestSkill = toRuntimeManifestSkill(all.skills[0]!)
  assert.equal(typeof manifestSkill.instructions, 'string', 'built-in Skills are inline in the Manifest')
  assert.equal(manifestSkill.artifact_ref, undefined)

  const html = catalog.skills.find(skill => skill.scenario === 'html-page')!
  const analysis = catalog.skills.find(skill => skill.scenario === 'file-analysis')!
  const result = catalog.resolve({
    disabled: [analysis.id],
    covering: [{ reference: 'skill-report@1.0.0', name: '报告', scenarios: ['html-page'], modelInvocable: true }],
  })
  assert.deepEqual(result.skills.map(skill => skill.id), [catalog.skills.find(skill => skill.scenario === 'office-document')!.id])
  assert.deepEqual(result.exclusions, [
    { skill: `${analysis.id}@${analysis.version}`, reason: 'disabled' },
    { skill: `${html.id}@${html.version}`, reason: 'covered', coveredBy: 'skill-report@1.0.0' },
  ])
})

test('a Skill only users may invoke does not cover, while a same-name installed Skill does', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  const html = catalog.skills.find(skill => skill.scenario === 'html-page')!
  const manual = catalog.resolve({ disabled: [], covering: [{ reference: 'skill-a@1.0.0', name: 'A', scenarios: ['html-page'], modelInvocable: false }] })
  assert.equal(manual.skills.length, 3)
  const sameName = catalog.resolve({ disabled: [], covering: [{ reference: 'skill-b@1.0.0', name: html.name, scenarios: [], modelInvocable: false }] })
  assert.deepEqual(sameName.exclusions, [{ skill: `${html.id}@${html.version}`, reason: 'covered', coveredBy: 'skill-b@1.0.0' }])
})

test('changing a built-in Skill without bumping its version fails to load', () => {
  const copy = mkdtempSync(join(tmpdir(), 'builtin-skills-'))
  try {
    cpSync(root, copy, { recursive: true })
    const path = join(copy, 'dsh-work-html-page', 'SKILL.md')
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n补充一行。\n`)
    assert.throws(() => loadBuiltinSkillCatalog(copy), /内容与 versions\.lock\.json 不一致/)
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^version: \d+\.\d+\.\d+$/m, 'version: 9.9.9'))
    assert.throws(() => loadBuiltinSkillCatalog(copy), /缺少 9\.9\.9 的摘要/)
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
})

test('emergency disable and covered scenarios accept only registered values', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  assert.deepEqual(catalog.normalizeDisabled([' dsh-work-html-page', 'dsh-work-html-page']), ['dsh-work-html-page'])
  assert.throws(() => catalog.normalizeDisabled(['skill-report']), /只能停用平台内置 Skill/)
  assert.deepEqual(normalizeBuiltinSkillScenarios(['html-page', 'file-analysis', 'html-page']), ['file-analysis', 'html-page'])
  assert.throws(() => normalizeBuiltinSkillScenarios(['chart']), /未知的内置场景/)
  assert.equal(isReservedBuiltinSkillName('HTML 页面（平台内置）'), true)
  assert.equal(isReservedBuiltinSkillName('HTML 页面'), false)
})

test('isKnown accepts registry Skills at locked versions only', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  const [first] = catalog.skills
  assert.equal(catalog.isKnown(first!.id, first!.version), true)
  assert.equal(catalog.isKnown(first!.id, '9.9.9'), false)
  assert.equal(catalog.isKnown('dsh-work-forged', first!.version), false)
})

test('a dependency Skill with a built-in name covers it by name but never by scenario', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  const html = catalog.skills.find(skill => skill.scenario === 'html-page')!
  const result = catalog.resolve({ disabled: [], covering: [
    { reference: 'skill-dep@1.0.0', name: html.name, scenarios: [], modelInvocable: true },
  ] })
  assert.equal(result.skills.some(skill => skill.name === html.name), false)
  assert.deepEqual(result.exclusions, [{ skill: `${html.id}@${html.version}`, reason: 'covered', coveredBy: 'skill-dep@1.0.0' }])
})

test('a Skill dedicated to one Agent is assembled only for that Agent', () => {
  const catalog = loadBuiltinSkillCatalog(root)
  const dedicated = catalog.skills.filter(skill => skill.agentId)
  assert.deepEqual(dedicated.map(skill => [skill.id, skill.agentId]), [['dsh-work-ferry-app', 'agent-app-developer']])
  const resolved = (agentId: string) => catalog.resolve({ agentId, disabled: ['dsh-work-ferry-app'], covering: [] })
  assert.equal(catalog.resolve({ agentId: 'agent-app-developer', disabled: [], covering: [] }).skills.length, catalog.skills.length)
  assert.equal(resolved('agent-app-developer').exclusions.length, 1)
  assert.deepEqual(resolved('agent-other').exclusions, [], '其他 Agent 不记录与自己无关的停用')
  const status = catalog.status([])
  assert.deepEqual(status.skills.filter(skill => skill.agentId).map(skill => [skill.id, skill.agentId]),
    [['dsh-work-ferry-app', 'agent-app-developer']], '管理端状态带上专用 Agent，Agent 编辑页据此显示')
  assert.equal(status.skills.filter(skill => !skill.agentId).every(skill => !('agentId' in skill)), true)
})
