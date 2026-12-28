import ElementPlus from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import AgentGlobalRulesView from './AgentGlobalRulesView.vue'
import { adminApi } from '../api/client'
import type { AgentGlobalRule, AgentGlobalRulesPage } from '../types/domain'

const wrappers: VueWrapper[] = []

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const rule = (id: string, overrides: Partial<AgentGlobalRule> = {}): AgentGlobalRule => ({
  id, name: `规则${id}`, content: `内容${id}`, enabled: true, updatedByName: '王敏', updatedAt: '2026-12-28T01:00:00Z', ...overrides,
})

function page(rules: AgentGlobalRule[], canEdit = true): AgentGlobalRulesPage {
  return { rules, canEdit, limits: { name: 40, content: 2000, enabledTotal: 4000, count: 20 } }
}

async function mountView(data: AgentGlobalRulesPage) {
  vi.spyOn(adminApi, 'getAgentGlobalRules').mockResolvedValue(data)
  const wrapper = mount(AgentGlobalRulesView, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { teleport: true } } })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

const button = (wrapper: VueWrapper, text: string) => wrapper.findAll('button').find(item => item.text() === text)

async function fill(wrapper: VueWrapper, name: string, content: string) {
  await wrapper.get('.rule-form input').setValue(name)
  await wrapper.get('.rule-form textarea').setValue(content)
}

describe('全局规则页', () => {
  it('新建规则；合计字数只算已启用的，表情按一个字算', async () => {
    const create = vi.spyOn(adminApi, 'createAgentGlobalRule').mockResolvedValue({ id: 'new', warnings: [] })
    const wrapper = await mountView(page([rule('1', { content: '😀😀' }), rule('2', { enabled: false, content: '停用的内容' })]))
    expect(wrapper.get('.rules-usage').text()).toBe('2 / 4000')
    await button(wrapper, '新建规则')!.trigger('click')
    await flushPromises()
    expect(button(wrapper, '保存')!.attributes('disabled')).toBeDefined()
    await fill(wrapper, '对外称呼', '用公司全称')
    await button(wrapper, '保存')!.trigger('click')
    await flushPromises()
    expect(create).toHaveBeenCalledWith({ name: '对外称呼', content: '用公司全称' })
  })

  it('超过单条或合计字数时说明原因并不能保存；停用的规则编辑时不计合计', async () => {
    const wrapper = await mountView(page([rule('1', { content: '字'.repeat(2000) }), rule('2', { content: '字'.repeat(1999) }), rule('3', { enabled: false })]))
    await button(wrapper, '新建规则')!.trigger('click')
    await flushPromises()
    await fill(wrapper, '名称', '两字')
    // Element Plus 的表单错误有短暂防抖。
    await vi.waitFor(() => expect(wrapper.text()).toContain('已启用规则合计将超过 4000 字'))
    expect(button(wrapper, '保存')!.attributes('disabled')).toBeDefined()
    await wrapper.findAll('.rule__body')[2]!.trigger('click')
    await fill(wrapper, '名称', '字'.repeat(2000))
    expect(button(wrapper, '保存')!.attributes('disabled')).toBeUndefined()
    await fill(wrapper, '名称', '字'.repeat(2001))
    await vi.waitFor(() => expect(wrapper.text()).toContain('超过 2000 字'))
  })

  it('保存被拒绝时抽屉保留内容并显示原因；含个人信息时保存后提示', async () => {
    const update = vi.spyOn(adminApi, 'updateAgentGlobalRule').mockRejectedValueOnce(new Error('规则含有密钥，不能保存')).mockResolvedValue({ id: '1', warnings: ['personal'] })
    const wrapper = await mountView(page([rule('1')]))
    await wrapper.get('.rule__body').trigger('click')
    await flushPromises()
    await fill(wrapper, '联系人', '找负责人')
    await button(wrapper, '保存')!.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"].rule-form__error').text()).toBe('规则含有密钥，不能保存')
    expect((wrapper.get('.rule-form textarea').element as HTMLTextAreaElement).value).toBe('找负责人')
    await button(wrapper, '保存')!.trigger('click')
    await flushPromises()
    expect(update).toHaveBeenLastCalledWith('1', { name: '联系人', content: '找负责人' })
    expect(document.body.textContent).toContain('内容含个人信息，发给外部模型时会被遮盖')
  })

  it('只提交改过的字段；保存返回前不能关闭或删除；停用的规则不说生效', async () => {
    let finish!: (value: { id: string; warnings: [] }) => void
    const update = vi.spyOn(adminApi, 'updateAgentGlobalRule').mockReturnValue(new Promise(resolve => { finish = resolve }))
    const wrapper = await mountView(page([rule('1', { enabled: false })]))
    await wrapper.get('.rule__body').trigger('click')
    await flushPromises()
    await wrapper.get('.rule-form input').setValue('新名称')
    await button(wrapper, '保存')!.trigger('click')
    expect(update).toHaveBeenCalledWith('1', { name: '新名称' })
    expect(button(wrapper, '取消')!.attributes('disabled')).toBeDefined()
    expect(button(wrapper, '删除')!.attributes('disabled')).toBeDefined()
    await wrapper.get('.el-drawer__close-btn').trigger('click')
    expect(wrapper.get('.el-drawer').isVisible()).toBe(true)
    finish({ id: '1', warnings: [] })
    await flushPromises()
    const notices = [...document.querySelectorAll('.el-message')].map(item => item.textContent)
    expect(notices.at(-1)).toBe('已保存')
  })

  it('保存失败后按服务端状态刷新列表；名称的连续空白算一个字', async () => {
    vi.spyOn(adminApi, 'updateAgentGlobalRule').mockRejectedValue(new Error('规则不存在或已被删除'))
    const wrapper = await mountView(page([rule('1'), rule('2')]))
    await wrapper.get('.rule__body').trigger('click')
    await flushPromises()
    await wrapper.get('.rule-form input').setValue(`${'字'.repeat(20)}   ${'字'.repeat(19)}`)
    expect(button(wrapper, '保存')!.attributes('disabled')).toBeUndefined()
    vi.mocked(adminApi.getAgentGlobalRules).mockResolvedValue(page([rule('2')]))
    await button(wrapper, '保存')!.trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.rule')).toHaveLength(1)
    expect(wrapper.get('.rule-form__error').text()).toBe('规则不存在或已被删除')
  })

  it('启停、拖动与方向键排序', async () => {
    const update = vi.spyOn(adminApi, 'updateAgentGlobalRule').mockResolvedValue({ id: '1', warnings: [] })
    const reorder = vi.spyOn(adminApi, 'reorderAgentGlobalRules').mockResolvedValue({ reordered: true })
    const wrapper = await mountView(page([rule('1'), rule('2'), rule('3')]))
    await wrapper.get('.el-switch').trigger('click')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('1', { enabled: false })
    await wrapper.findAll('.rule')[0]!.trigger('dragstart')
    await wrapper.findAll('.rule')[2]!.trigger('drop')
    await flushPromises()
    expect(reorder).toHaveBeenLastCalledWith(['2', '3', '1'])
    await wrapper.findAll('.rule__handle')[2]!.trigger('keydown', { key: 'ArrowUp' })
    await flushPromises()
    expect(reorder).toHaveBeenLastCalledWith(['1', '3', '2'])
    await wrapper.findAll('.rule__handle')[0]!.trigger('keydown', { key: 'ArrowUp' })
    expect(reorder).toHaveBeenCalledTimes(2)
  })

  it('只有查看权限时看得到全文，但不能新建、拖动、编辑或启停', async () => {
    const wrapper = await mountView(page([rule('1')], false))
    expect(wrapper.text()).toContain('内容1')
    expect(button(wrapper, '新建规则')).toBeUndefined()
    expect(wrapper.find('.rule__handle').exists()).toBe(false)
    expect(wrapper.get('.rule').attributes('draggable')).toBe('false')
    expect(wrapper.get('.el-switch').classes()).toContain('is-disabled')
    await wrapper.get('.rule__body').trigger('click')
    expect(wrapper.find('.rule-form').exists()).toBe(false)
  })
})
