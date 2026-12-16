import ElementPlus from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import SetupView from './SetupView.vue'

const wrappers: VueWrapper[] = []
const fetchMock = vi.fn()
const environment = {
  database: { status: 'available', version: '17.6' },
  dsh: { status: 'available', version: '0.1.2-rc.1', commit: '76fda729799fe9b3848dbe2c211d4b231032b81e' },
  executionContainer: { status: 'available' },
  disk: { status: 'available', freeBytes: 86.4 * 1024 ** 3 },
  credentialKey: { status: 'configured' },
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
async function render(hash = '#code=7KQ4-M2XP-9WZD') {
  window.history.replaceState({}, '', `/setup${hash}`)
  const wrapper = mount(SetupView, { global: { plugins: [ElementPlus] } })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}
function button(wrapper: VueWrapper, text: string) {
  return wrapper.findAll('button').find(item => item.text() === text)!
}
function sentBody(call: number) {
  return JSON.parse(fetchMock.mock.calls[call]![1].body as string)
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(window.location, 'assign').mockImplementation(() => {})
})
afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('setup wizard', () => {
  it('removes the code from the address bar and sends it only in the request body', async () => {
    fetchMock.mockResolvedValue(reply(200, environment))
    const wrapper = await render()
    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe('/setup')
    expect(fetchMock.mock.calls[0]![0]).toBe('/auth/setup/environment')
    expect(sentBody(0)).toEqual({ code: '7KQ4-M2XP-9WZD' })
    expect(wrapper.text()).toContain('0.1.2-rc.1 · 76fda72')
    expect(wrapper.text()).toContain('86.4 GiB 可用')
    expect(button(wrapper, '下一步').attributes('disabled')).toBeUndefined()
  })

  it('blocks the next step while DSH is unavailable and re-checks on request', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { ...environment, dsh: { status: 'unavailable' } }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('DSH 不可用')
    expect(button(wrapper, '下一步').attributes('disabled')).toBeDefined()
    fetchMock.mockResolvedValueOnce(reply(200, environment))
    await button(wrapper, '重新检测').trigger('click')
    await flushPromises()
    expect(button(wrapper, '下一步').attributes('disabled')).toBeUndefined()
  })

  it.each([
    ['', null, '初始化链接无效或已过期'],
    ['#code=AAAA-AAAA-AAAA', 401, '初始化链接无效或已过期'],
    ['#code=AAAA-AAAA-AAAA', 409, '平台已完成初始化'],
  ])('shows the gate state for hash %s and status %s', async (hash, status, text) => {
    if (status) fetchMock.mockResolvedValue(reply(status, { error: { code: 'x', message: 'x' } }))
    const wrapper = await render(hash)
    expect(wrapper.text()).toContain(text)
    expect(wrapper.text()).not.toContain('创建管理员')
    if (!status) expect(fetchMock).not.toHaveBeenCalled()
  })

  it('validates passwords locally, creates the admin and then opens model governance', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, environment))
    const wrapper = await render()
    await button(wrapper, '下一步').trigger('click')
    await wrapper.get('#setup-username').setValue('admin@example.com')
    await wrapper.get('#setup-name').setValue('管理员')
    await wrapper.get('#setup-password').setValue('short')
    await wrapper.get('#setup-confirmation').setValue('short')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toContain('8–64')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await wrapper.get('#setup-password').setValue('Private12345')
    await wrapper.get('#setup-confirmation').setValue('Private12345')
    fetchMock.mockResolvedValueOnce(reply(200, { location: `${window.location.origin}/model-governance` }))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(fetchMock.mock.calls[1]![0]).toBe('/auth/setup/admin')
    expect(sentBody(1)).toEqual({ code: '7KQ4-M2XP-9WZD', username: 'admin@example.com', name: '管理员', password: 'Private12345' })
    expect(wrapper.text()).toContain('管理员已创建')
    expect(wrapper.text()).toContain('.env')
    await button(wrapper, '前往模型治理').trigger('click')
    expect(window.location.assign).toHaveBeenCalledWith(`${window.location.origin}/model-governance`)
  })

  it('keeps the form and shows the server message when creation is refused', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, environment))
    const wrapper = await render()
    await button(wrapper, '下一步').trigger('click')
    await wrapper.get('#setup-username').setValue('bad')
    await wrapper.get('#setup-name').setValue('管理员')
    await wrapper.get('#setup-password').setValue('Private12345')
    await wrapper.get('#setup-confirmation').setValue('Private12345')
    fetchMock.mockResolvedValueOnce(reply(422, { error: { code: 'invalid_request', message: '登录账号必须是手机号或邮箱' } }))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('登录账号必须是手机号或邮箱')
    expect((wrapper.get('#setup-username').element as HTMLInputElement).value).toBe('bad')
  })
})
