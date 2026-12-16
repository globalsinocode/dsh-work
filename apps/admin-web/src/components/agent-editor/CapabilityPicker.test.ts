import ElementPlus from 'element-plus'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'

import CapabilityPicker from './CapabilityPicker.vue'

const items = [
  { value: 'spc@1', label: 'SPC 统计过程控制', category: '质量' },
  { value: '8d@1', label: '8D 报告撰写', category: '质量' },
  { value: 'table@1', label: '表格分析', category: '数据' },
  { value: 'erp', label: 'ERP', category: '经营', disabled: true, tag: '离线' },
]

function mountPicker(modelValue: string[] = [], recommended: string[] = []) {
  return mount(CapabilityPicker, {
    props: { items, modelValue, recommended, name: 'Skill', 'onUpdate:modelValue': () => undefined },
    global: { plugins: [ElementPlus] },
  })
}

it('推荐置顶，其余按分类分组；搜索与分类筛选同时生效', async () => {
  const wrapper = mountPicker([], ['table@1'])
  const heads = wrapper.findAll('.picker__group-head').map(head => head.text())
  expect(heads).toEqual(['推荐 1', '质量 2', '数据 1', '经营 1'])
  await wrapper.get('input[aria-label="搜索"]').setValue('8d')
  expect(wrapper.findAll('.picker__label').map(label => label.text())).toEqual(['8D 报告撰写'])
  await wrapper.get('input[aria-label="搜索"]').setValue('')
  await wrapper.findAll('.picker__chip').find(chip => chip.text().startsWith('数据'))!.trigger('click')
  expect(wrapper.findAll('.picker__label').map(label => label.text())).toEqual(['表格分析', '表格分析'])
})

it('勾选加入已选清单，已选清单可逐项移除或清空；不可用的不能勾选', async () => {
  const wrapper = mountPicker(['spc@1', 'gone@1'])
  expect(wrapper.findAll('[data-testid="picker-chosen-Skill"]').map(item => item.text())).toEqual([
    expect.stringContaining('SPC 统计过程控制'), expect.stringContaining('gone@1'),
  ])
  await wrapper.findAll('.picker__row').find(row => row.text().includes('表格分析'))!.get('input').setValue(true)
  expect(wrapper.emitted('update:modelValue')!.at(-1)).toEqual([['spc@1', 'gone@1', 'table@1']])
  await wrapper.get('button[aria-label="移除SPC 统计过程控制"]').trigger('click')
  expect(wrapper.emitted('update:modelValue')!.at(-1)).toEqual([['gone@1']])
  const erp = wrapper.findAll('.picker__row').find(row => row.text().includes('ERP'))!
  expect(erp.get('input').attributes('disabled')).toBeDefined()
  expect(erp.text()).toContain('离线')
})
