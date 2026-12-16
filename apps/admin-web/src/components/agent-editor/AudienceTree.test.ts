import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { adminApi } from '@/api/client'
import type { VisibilityInput } from '@/types/domain'
import AudienceTree from './AudienceTree.vue'

afterEach(() => vi.restoreAllMocks())

const options = {
  departments: [
    { id: 'root', parentId: null, name: '全公司' },
    { id: 'quality', parentId: 'root', name: '质量部' },
    { id: 'iqc', parentId: 'quality', name: '来料检验' },
    { id: 'sales', parentId: 'root', name: '销售部' },
  ],
  employees: [
    { id: 'u-lin', name: '林岚', departmentId: 'quality', departmentName: '质量部' },
    { id: 'u-he', name: '何川', departmentId: 'iqc', departmentName: '来料检验' },
    { id: 'u-zhou', name: '周舟', departmentId: 'sales', departmentName: '销售部' },
  ],
}

async function mountTree(modelValue: VisibilityInput) {
  vi.spyOn(adminApi, 'getVisibilityOptions').mockResolvedValue(options)
  vi.spyOn(adminApi, 'previewVisibilityAudience').mockResolvedValue({ userCount: 3, includesActor: true })
  const wrapper = mount(AudienceTree, {
    props: { modelValue, 'onUpdate:modelValue': (value: VisibilityInput) => wrapper.setProps({ modelValue: value }) },
    global: { plugins: [ElementPlus] },
  })
  await flushPromises()
  return wrapper
}

const box = (wrapper: Awaited<ReturnType<typeof mountTree>>, name: string) =>
  wrapper.findAll('.audience__row .el-checkbox').find(item => item.text() === name)!.get('input')

const rowNames = (wrapper: Awaited<ReturnType<typeof mountTree>>) =>
  wrapper.findAll('.audience__row .audience__name').map(item => item.text())

it('“全部员工”是第一行；部门在全公司之下展开，可以只勾个别人员', async () => {
  const wrapper = await mountTree({ all: false, departments: [], userIds: [] })
  expect(rowNames(wrapper)).toEqual(['全部员工', '质量部', '销售部'])
  await wrapper.get('button[aria-label="展开质量部"]').trigger('click')
  expect(rowNames(wrapper)).toEqual(['全部员工', '质量部', '来料检验', '林岚', '销售部'])
  await box(wrapper, '林岚').setValue(true)
  expect(wrapper.props('modelValue')).toEqual({ all: false, departments: [], userIds: ['u-lin'] })
  expect(wrapper.get('[aria-label="已选"]').text()).toContain('林岚')
})

it('勾选部门即含下级与成员，并替代其中单独勾选的人员；勾“全部员工”后其余都显示为已包含', async () => {
  const wrapper = await mountTree({ all: false, departments: [], userIds: ['u-he', 'u-zhou'] })
  await box(wrapper, '质量部').setValue(true)
  expect(wrapper.props('modelValue')).toEqual({ all: false, departments: [{ id: 'quality', includeDescendants: true }], userIds: ['u-zhou'] })
  await wrapper.get('button[aria-label="展开质量部"]').trigger('click')
  expect(box(wrapper, '来料检验').attributes('disabled')).toBeDefined()

  await box(wrapper, '全部员工').setValue(true)
  expect(wrapper.props('modelValue').all).toBe(true)
  expect(box(wrapper, '销售部').attributes('disabled')).toBeDefined()
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 300))
  await flushPromises()
  expect(wrapper.get('[data-testid="visibility-audience"]').text()).toContain('3 人可以使用')
})
