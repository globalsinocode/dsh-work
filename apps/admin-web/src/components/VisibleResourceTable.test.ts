import ElementPlus from 'element-plus'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import VisibleResourceTable from './VisibleResourceTable.vue'
import type { VisibleResource } from '../types/domain'

const items: VisibleResource[] = [
  { type: 'agent', id: 'agent-scm', name: '供应链分析助手', reasons: [{ kind: 'department', departmentId: 'dept-scm', departmentName: '供应链中心', includeDescendants: true }] },
  { type: 'skill', id: 'skill-score', name: '供应商评分', reasons: [{ kind: 'user' }, { kind: 'all' }] },
  { type: 'knowledge_base', id: 'kb-buy', name: '采购制度库', reasons: [{ kind: 'department', departmentId: 'dept-buy', departmentName: '采购部', includeDescendants: false }] },
]

function mountTable(mode: 'department' | 'user') {
  return mount(VisibleResourceTable, {
    props: { items, mode, departmentId: 'dept-buy', emptyText: '暂无' },
    global: { plugins: [ElementPlus], stubs: { RouterLink: RouterLinkStub } },
  })
}

describe('VisibleResourceTable（RO-S4b）', () => {
  it('explains each resource from the department: own department, parent with sub-departments, everyone', async () => {
    const wrapper = mountTable('department')
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('为什么可见')
    expect(text).toContain('授予上级“供应链中心”（含下级）')
    expect(text).toContain('授予本部门')
    expect(text).toContain('授予本人；全体员工')
    const links = wrapper.findAllComponents(RouterLinkStub).map(link => link.props('to'))
    expect(links).toEqual(['/agents/agent-scm?section=access', '/skills', '/knowledge'])
  })

  it('explains each resource from the employee without edit links', async () => {
    const wrapper = mountTable('user')
    await flushPromises()
    const text = wrapper.text()
    expect(text).toContain('经“供应链中心”（含下级）')
    expect(text).toContain('经“采购部”')
    expect(text).not.toContain('修改可见范围')
  })
})
