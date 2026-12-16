import ElementPlus from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import EgressAllowlistView from './EgressAllowlistView.vue'
import EgressConnectionsPanel from '../components/EgressConnectionsPanel.vue'
import { adminApi } from '../api/client'
import type { EgressAllowlistPage, RunEgressAttempt } from '../types/domain'

const wrappers: VueWrapper[] = []

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function page(overrides: Partial<EgressAllowlistPage> = {}): EgressAllowlistPage {
  return {
    entries: [{
      id: 'egress-1', host: 'ferry.corp.example', ports: [443, 8443], note: 'Ferry 应用发布',
      updatedBy: 'U00008', updatedByName: '王敏', updatedAt: '2026-12-10T01:12:00Z',
    }],
    canEdit: true,
    availability: { available: true, reason: null },
    ...overrides,
  }
}

async function mountView() {
  const wrapper = mount(EgressAllowlistView, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { teleport: true } } })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('出站白名单页', () => {
  it('平台管理员看到条目与端口，可以添加、编辑主机的端口', async () => {
    vi.spyOn(adminApi, 'getEgressAllowlist').mockResolvedValue(page())
    const update = vi.spyOn(adminApi, 'updateEgressEntry').mockResolvedValue({ ...page().entries[0]!, ports: [443] })
    const wrapper = await mountView()
    expect(wrapper.text()).toContain('ferry.corp.example')
    expect(wrapper.text()).toContain('8443')
    expect(wrapper.text()).toContain('王敏')
    expect(wrapper.find('button.el-button--primary').text()).toContain('添加')

    const edit = wrapper.findAll('button').find(button => button.text() === '编辑')!
    await edit.trigger('click')
    await flushPromises()
    const inputs = document.querySelectorAll<HTMLInputElement>('.egress-form input')
    expect(inputs[0]!.disabled).toBe(true)
    expect(inputs[1]!.value).toBe('443, 8443')
    inputs[1]!.value = '443'
    inputs[1]!.dispatchEvent(new Event('input'))
    const save = [...document.querySelectorAll<HTMLButtonElement>('.el-dialog__footer button')].find(button => button.textContent?.includes('保存'))!
    save.click()
    await flushPromises()
    expect(update).toHaveBeenCalledWith('egress-1', { ports: '443', note: 'Ferry 应用发布' })
    expect(document.body.textContent).toContain('端口 8443 立即停用，相关连接已断开')
  })

  it('只有查看权限时没有修改按钮；空清单与出站不可用有提示', async () => {
    vi.spyOn(adminApi, 'getEgressAllowlist').mockResolvedValue(page({
      entries: [], canEdit: false, availability: { available: false, reason: '内部网络未隔离（1.1.1.1:443），不启用出站' },
    }))
    const wrapper = await mountView()
    expect(wrapper.text()).toContain('执行容器不能访问任何主机')
    expect(wrapper.text()).toContain('内部网络未隔离')
    expect(wrapper.findAll('button').some(button => ['添加', '编辑', '删除'].includes(button.text()))).toBe(false)
  })

  it('添加失败时在弹窗内显示服务端原因', async () => {
    vi.spyOn(adminApi, 'getEgressAllowlist').mockResolvedValue(page())
    vi.spyOn(adminApi, 'createEgressEntry').mockRejectedValue(new Error('该主机已在出站白名单中，请编辑原条目的端口'))
    const wrapper = await mountView()
    await wrapper.find('button.el-button--primary').trigger('click')
    await flushPromises()
    const host = document.querySelector<HTMLInputElement>('.egress-form input')!
    host.value = 'ferry.corp.example'
    host.dispatchEvent(new Event('input'))
    const add = [...document.querySelectorAll<HTMLButtonElement>('.el-dialog__footer button')].find(button => button.textContent?.includes('添加'))!
    add.click()
    await flushPromises()
    expect(document.body.textContent).toContain('该主机已在出站白名单中')
  })
})

describe('运行详情的出站连接', () => {
  const connection = (overrides: Partial<NonNullable<RunEgressAttempt['egress']>['connections'][number]>) => ({
    host: 'ferry.corp.example', port: 443, ip: '10.0.0.8', bytesUp: 1024, bytesDown: 2048,
    result: 'allowed' as const, reason: null, startedAt: '2026-12-10T02:21:04Z', endedAt: '2026-12-10T02:21:05Z', ...overrides,
  })

  it('默认显示最后一个有出站网络的 Attempt，可只看未放行', async () => {
    vi.spyOn(adminApi, 'getRunEgress').mockResolvedValue({ attempts: [
      { attemptId: 'a1', attemptNo: 1, egress: { allowlist: [], uploadLimitBytes: 100 * 1024 ** 2, uploadedBytes: 0, connections: [connection({})] } },
      { attemptId: 'a2', attemptNo: 2, egress: { allowlist: [], uploadLimitBytes: 100 * 1024 ** 2, uploadedBytes: 1024, connections: [
        connection({}), connection({ host: 'registry.npmjs.org', result: 'denied', reason: 'not_in_allowlist', bytesUp: 0, bytesDown: 0 }),
      ] } },
    ] })
    const wrapper = mount(EgressConnectionsPanel, { props: { runId: 'run-1' }, global: { plugins: [ElementPlus] } })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain('全部 2')
    expect(wrapper.text()).toContain('未放行 1')
    expect(wrapper.text()).toContain('不在出站白名单中')
    expect(wrapper.text()).toContain('上行 1 KB / 100.0 MB')
    await wrapper.findAll('.el-radio-button')[1]!.find('input').setValue(true)
    expect(wrapper.findAll('li')).toHaveLength(1)
  })

  it('最后一个 Attempt 没有出站网络时不显示区块（与上下文回执一致）', async () => {
    vi.spyOn(adminApi, 'getRunEgress').mockResolvedValue({ attempts: [
      { attemptId: 'a1', attemptNo: 1, egress: { allowlist: [], uploadLimitBytes: 1024, uploadedBytes: 0, connections: [connection({})] } },
      { attemptId: 'a2', attemptNo: 2, egress: null },
    ] })
    const wrapper = mount(EgressConnectionsPanel, { props: { runId: 'run-3' }, global: { plugins: [ElementPlus] } })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.find('section').exists()).toBe(false)
  })

  it('没有出站网络的运行不显示区块', async () => {
    vi.spyOn(adminApi, 'getRunEgress').mockResolvedValue({ attempts: [{ attemptId: 'a1', attemptNo: 1, egress: null }] })
    const wrapper = mount(EgressConnectionsPanel, { props: { runId: 'run-2' }, global: { plugins: [ElementPlus] } })
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.find('section').exists()).toBe(false)
  })
})
