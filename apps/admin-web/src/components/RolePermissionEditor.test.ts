import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'

import RolePermissionEditor from './RolePermissionEditor.vue'

function render(props: { modelValue: string[]; actorPermissions: string[]; locked?: boolean; platformRole?: boolean }) {
  return mount(RolePermissionEditor, {
    props: { locked: false, platformRole: false, ...props },
    global: { plugins: [ElementPlus] },
  })
}

describe('RolePermissionEditor', () => {
  it('groups permissions by module and converts legacy all-module codes when a module changes', async () => {
    const wrapper = render({ modelValue: ['admin:read', 'audit:read'], actorPermissions: ['admin:*'] })
    const sections = wrapper.findAll('section').map(section => section.attributes('aria-label'))
    expect(sections).toEqual(expect.arrayContaining(['企业知识库', '员工与权限', '钉钉集成', '审计']))
    // 员工端准入由内置“员工”提供（RO-S4），编辑器中没有员工工作台。
    expect(sections).not.toContain('员工工作台')
    const knowledge = wrapper.find('section[aria-label="企业知识库"]')
    await knowledge.findAll('input[type="checkbox"]')[1]!.setValue(true)
    const emitted = wrapper.emitted('update:modelValue')!.at(-1)![0] as string[]
    expect(emitted).toContain('admin:knowledge:write')
    expect(emitted).toContain('admin:agent:read')
    expect(emitted).not.toContain('admin:read')
    expect(emitted).toContain('audit:read')
  })

  it('disables options beyond the actor and hides templates it cannot grant', () => {
    const wrapper = render({ modelValue: [], actorPermissions: ['admin:identity:write', 'workbench:use'] })
    const agent = wrapper.find('section[aria-label="Agent"]')
    expect(agent.findAll('input[type="checkbox"]').every(input => (input.element as HTMLInputElement).disabled)).toBe(true)
    expect(agent.text()).toContain('超出你的权限')
    const identity = wrapper.find('section[aria-label="员工与权限"]')
    expect(identity.findAll('input[type="checkbox"]').some(input => !(input.element as HTMLInputElement).disabled)).toBe(true)
    expect(wrapper.text()).not.toContain('知识库管理员')
  })

  it('does not offer admin:* for new roles; a legacy role holding it can still drop it (RO-S4)', async () => {
    const fresh = render({ modelValue: [], actorPermissions: ['admin:*'] })
    expect(fresh.find('section[aria-label="平台管理员"]').exists()).toBe(false)
    const legacy = render({ modelValue: ['admin:*'], actorPermissions: ['admin:*'] })
    const section = legacy.find('section[aria-label="平台管理员"]')
    expect(section.exists()).toBe(true)
    await section.find('input[type="checkbox"]').setValue(false)
    expect(legacy.emitted('update:modelValue')!.at(-1)![0]).not.toContain('admin:*')
  })

  it('locks every option for the platform administrator role', () => {
    const wrapper = render({ modelValue: ['admin:*'], actorPermissions: ['admin:*'], platformRole: true })
    expect(wrapper.text()).toContain('只能修改名称')
    expect(wrapper.findAll('input').every(input => (input.element as HTMLInputElement).disabled)).toBe(true)
  })
})
