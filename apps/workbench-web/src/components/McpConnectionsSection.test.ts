import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkbenchApiError, workbenchApi } from '@/api/client'
import type { McpUserConnection } from '@/types/domain'
import McpConnectionsSection from './McpConnectionsSection.vue'

function connection(overrides: Partial<McpUserConnection> = {}): McpUserConnection {
  return {
    connectorId: 'jira', name: 'Jira', authType: 'user_token', agents: ['代码助手', '项目助手'], status: 'not_authorized', enabled: true,
    authorizedAt: null, lastUsedAt: null, tokenInstructions: '在 Jira 个人设置中创建', revocable: false, ...overrides,
  }
}

async function mountSection(connections: McpUserConnection[]) {
  vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue(connections)
  const wrapper = mount(McpConnectionsSection, { global: { plugins: [ElementPlus], stubs: { teleport: true } } })
  await flushPromises()
  return wrapper
}

type Wrapper = Awaited<ReturnType<typeof mountSection>>
const button = (wrapper: Wrapper, text: string) => wrapper.findAll('button').find(item => item.text() === text)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('用户中心 › 已连接的应用 (UA-S1c)', () => {
  it('shows each status with its actions', async () => {
    const wrapper = await mountSection([
      connection(),
      connection({ connectorId: 'github', name: 'GitHub', status: 'active', authorizedAt: '2026-12-10T02:00:00.000Z', lastUsedAt: '2026-12-11T02:00:00.000Z' }),
      connection({ connectorId: 'wiki', name: 'Wiki', status: 'needs_reauth' }),
      connection({ connectorId: 'off', name: '停用的', status: 'active', enabled: false }),
      connection({ connectorId: 'orphan', name: '没人用的', status: 'active', agents: [] }),
    ])
    const rows = wrapper.findAll('li')
    expect(rows.map(row => row.findAll('button').map(item => item.text()))).toEqual([
      ['授权'], ['更换 Token', '断开'], ['重新授权', '断开'], ['断开'], ['断开'],
    ])
    expect(rows[0]!.text()).toContain('代码助手、项目助手 使用')
    expect(rows[1]!.text()).toMatch(/授权 · 最近使用/)
    expect(rows[2]!.text()).toContain('Token 已失效')
    expect(rows[3]!.text()).toContain('管理员已停用')
    expect(rows[4]!.text()).toContain('没有你能用的 AI 同事在使用')
  })

  it('stays hidden without personal apps, and offers a retry when loading fails', async () => {
    expect((await mountSection([])).find('section').exists()).toBe(false)
    vi.spyOn(workbenchApi, 'listMcpConnections').mockRejectedValueOnce(new Error('网络异常')).mockResolvedValueOnce([connection()])
    const wrapper = mount(McpConnectionsSection, { global: { plugins: [ElementPlus], stubs: { teleport: true } } })
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('网络异常')
    await button(wrapper, '重试')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Jira')
  })

  it('authorizes in a dialog; a rejected Token keeps the dialog open with the reason', async () => {
    const wrapper = await mountSection([connection()])
    const save = vi.spyOn(workbenchApi, 'saveMcpConnection')
      .mockRejectedValueOnce(new Error('Jira 拒绝了这个 Token，请确认后重新粘贴。'))
      .mockResolvedValueOnce([connection({ status: 'active', authorizedAt: '2026-12-12T02:00:00.000Z' })])
    await button(wrapper, '授权')!.trigger('click')
    await flushPromises()
    const form = () => wrapper.get('form.mcp-authorize')
    expect(form().text()).toContain('在 Jira 个人设置中创建')
    expect(form().text()).toContain('代码助手、项目助手 能以你的身份做你在 Jira 中能做的事')
    const input = () => form().get('input')
    expect(input().attributes('type')).toBe('password')
    await form().trigger('submit')
    expect(save).not.toHaveBeenCalled()
    await input().setValue('bad')
    await form().trigger('submit')
    await flushPromises()
    expect(form().get('[role="alert"]').text()).toContain('拒绝了这个 Token')
    await input().setValue('good')
    expect(form().find('[role="alert"]').exists()).toBe(false)
    await form().trigger('submit')
    await flushPromises()
    expect(save).toHaveBeenLastCalledWith('jira', 'good')
    expect(wrapper.get('li').text()).toContain('已授权')
  })

  it('disconnects after confirmation', async () => {
    const wrapper = await mountSection([connection({ status: 'active' })])
    const disconnect = vi.spyOn(workbenchApi, 'disconnectMcpConnection').mockResolvedValue([connection()])
    await button(wrapper, '断开')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('平台删除你保存的 Token，之后的对话不再使用 Jira。')
    expect(disconnect).not.toHaveBeenCalled()
    await wrapper.findAll('button').filter(item => item.text() === '断开').at(-1)!.trigger('click')
    await flushPromises()
    expect(disconnect).toHaveBeenCalledWith('jira')
    expect(wrapper.get('li').text()).toContain('未授权')
  })
})

describe('用户中心 › 员工 OAuth (UA-S2b)', () => {
  const github = (overrides: Partial<McpUserConnection> = {}) => connection({ connectorId: 'github', name: 'GitHub', authType: 'user_oauth', tokenInstructions: '', ...overrides })
  const alert = (wrapper: Wrapper) => wrapper.get('.mcp-oauth [role="alert"]').text()

  function fakeTab() {
    return { opener: window, close: vi.fn(), location: { replace: vi.fn() } }
  }

  async function openDialog() {
    vi.useFakeTimers()
    const wrapper = await mountSection([github()])
    await button(wrapper, '授权')!.trigger('click')
    await flushPromises()
    const tabs: ReturnType<typeof fakeTab>[] = []
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      tabs.push(fakeTab())
      return tabs.at(-1) as unknown as Window
    })
    const create = vi.spyOn(workbenchApi, 'createMcpAuthorization')
      .mockImplementation(async () => ({ id: `request-${create.mock.calls.length}`, startUrl: `https://work.example/oauth/mcp/start?request=request-${create.mock.calls.length}` }))
    const status = vi.spyOn(workbenchApi, 'getMcpAuthorization').mockResolvedValue({ status: 'pending' })
    return { wrapper, tabs, open, create, status }
  }

  it('shows only 断开 once authorized, and says who revokes it', async () => {
    const wrapper = await mountSection([github(), github({ status: 'active' }), github({ status: 'needs_reauth', name: 'Linear', revocable: true })])
    const rows = wrapper.findAll('li')
    expect(rows.map(row => row.findAll('button').map(item => item.text()))).toEqual([['授权'], ['断开'], ['重新授权', '断开']])
    expect(rows[2]!.text()).toContain('授权已失效')
    await rows[1]!.get('button').trigger('click')
    await flushPromises()
    const confirmation = () => wrapper.get('.mcp-connections__confirm').text()
    // GitHub 没有撤销端点：不能说已经通知对方。
    expect(confirmation()).toBe('平台删除你的授权，之后的对话不再使用 GitHub。如需彻底撤销，请到 GitHub 的设置中操作。')
    await rows[2]!.findAll('button')[1]!.trigger('click')
    await flushPromises()
    expect(confirmation()).toBe('平台删除你的授权并通知 Linear 撤销，之后的对话不再使用 Linear。')
  })

  it('opens the new tab within the click, then updates this page by itself', async () => {
    const { wrapper, tabs, open, create, status } = await openDialog()
    expect(wrapper.get('.mcp-oauth').text()).toContain('能以你的身份做你在 GitHub 中能做的事')
    let resolveCreate: (value: { id: string; startUrl: string }) => void = () => {}
    create.mockReturnValueOnce(new Promise(resolve => { resolveCreate = resolve }))
    void button(wrapper, '前往 GitHub 授权')!.trigger('click')
    // 接口还没返回时就已打开：晚了会被浏览器拦截。
    expect(open).toHaveBeenCalledWith('', '_blank')
    expect(tabs[0]!.opener).toBeNull()
    expect(tabs[0]!.location.replace).not.toHaveBeenCalled()
    resolveCreate({ id: 'request-1', startUrl: 'https://work.example/oauth/mcp/start?request=request-1' })
    await flushPromises()
    expect(tabs[0]!.location.replace).toHaveBeenCalledWith('https://work.example/oauth/mcp/start?request=request-1')
    expect(wrapper.get('.mcp-oauth [role="status"]').text()).toBe('请在新标签页中完成授权。')

    await vi.advanceTimersByTimeAsync(2_000)
    expect(status).toHaveBeenCalledTimes(1)
    vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue([github({ status: 'active' })])
    status.mockResolvedValue({ status: 'authorized' })
    // 切回本页时立即查，不等下一次轮询。
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.get('li').text()).toContain('已授权')
    // el-dialog 在退场动画结束后再发一次关闭，结果页仍要留着。
    wrapper.getComponent({ name: 'ElDialog' }).vm.$emit('update:modelValue', false)
    expect(tabs[0]!.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(status).toHaveBeenCalledTimes(2)
  })

  it('explains a failure and allows a retry; cancelling stops polling and closes the tab', async () => {
    const { wrapper, tabs, status } = await openDialog()
    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await flushPromises()
    for (const [result, text] of [['denied', '你在 GitHub 拒绝了授权。'], ['expired', '授权已超时'], ['wrong_account', '另一个账号'], ['insufficient_scope', '联系管理员'], ['unreachable', '暂时连不上']] as const) {
      status.mockResolvedValueOnce({ status: result })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(alert(wrapper)).toContain(text)
      await button(wrapper, '前往 GitHub 授权')!.trigger('click')
      await flushPromises()
      expect(wrapper.find('.mcp-oauth [role="alert"]').exists()).toBe(false)
    }
    // 一时查不到时继续等；Connector 已删除时说明。
    status.mockRejectedValueOnce(new Error('网络异常'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(button(wrapper, '重新打开授权页')).toBeTruthy()
    status.mockRejectedValueOnce(new WorkbenchApiError({}, 404, '授权请求不存在'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(alert(wrapper)).toContain('被管理员修改')

    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await flushPromises()
    const calls = status.mock.calls.length
    await button(wrapper, '取消')!.trigger('click')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(status).toHaveBeenCalledTimes(calls)
    expect(tabs.at(-1)!.close).toHaveBeenCalled()
  })

  it('accepts an authorization finished in the earlier tab after reopening', async () => {
    const { wrapper, tabs, status } = await openDialog()
    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await flushPromises()
    await button(wrapper, '重新打开授权页')!.trigger('click')
    await flushPromises()
    expect(tabs[0]!.close).toHaveBeenCalled()
    status.mockImplementation(async id => ({ status: id === 'request-1' ? 'authorized' : 'pending' }))
    vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue([github({ status: 'active' })])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(wrapper.get('li').text()).toContain('已授权')
  })

  it('ignores results that belong to an earlier attempt', async () => {
    const { wrapper, tabs, create, status } = await openDialog()
    const deferred = <T>() => {
      let settle: { resolve: (value: T) => void; reject: (cause: Error) => void } | undefined
      const promise = new Promise<T>((resolve, reject) => { settle = { resolve, reject } })
      return { promise, ...settle! }
    }
    const reopen = async () => {
      await button(wrapper, '取消')!.trigger('click')
      await flushPromises()
      await button(wrapper, '授权')!.trigger('click')
      await flushPromises()
      await button(wrapper, '前往 GitHub 授权')!.trigger('click')
      await flushPromises()
    }
    // 取消后，前一次创建才失败：不显示旧错误，新的一次照常查询。
    const slowCreate = deferred<{ id: string; startUrl: string }>()
    create.mockReturnValueOnce(slowCreate.promise)
    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await reopen()
    slowCreate.reject(new Error('旧的创建失败'))
    await flushPromises()
    expect(wrapper.find('.mcp-oauth [role="alert"]').exists()).toBe(false)
    expect(tabs[1]!.close).not.toHaveBeenCalled()

    // 取消后，前一次查询才返回已授权：不关闭新的窗口。
    const slowStatus = deferred<{ status: 'authorized' }>()
    status.mockReturnValueOnce(slowStatus.promise)
    vi.spyOn(workbenchApi, 'listMcpConnections').mockResolvedValue([github({ status: 'active' })])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(status).toHaveBeenCalledTimes(1)
    await reopen()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(status).toHaveBeenCalledTimes(2)
    slowStatus.resolve({ status: 'authorized' })
    await flushPromises()
    expect(wrapper.get('li').text()).toContain('未授权')
    expect(button(wrapper, '重新打开授权页')).toBeTruthy()

    // 正在重新打开时，前一次返回拒绝：不显示。
    const denied = deferred<{ status: 'denied' }>()
    status.mockReturnValueOnce(denied.promise)
    await vi.advanceTimersByTimeAsync(2_000)
    const pendingCreate = deferred<{ id: string; startUrl: string }>()
    create.mockReturnValueOnce(pendingCreate.promise)
    await button(wrapper, '重新打开授权页')!.trigger('click')
    denied.resolve({ status: 'denied' })
    await flushPromises()
    pendingCreate.resolve({ id: 'request-9', startUrl: 'https://work.example/oauth/mcp/start?request=request-9' })
    await flushPromises()
    expect(wrapper.find('.mcp-oauth [role="alert"]').exists()).toBe(false)
    expect(wrapper.get('.mcp-oauth [role="status"]').text()).toBe('请在新标签页中完成授权。')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(status).toHaveBeenLastCalledWith('request-9')
  })

  it('says so when the browser blocks the tab or the request cannot be created', async () => {
    const { wrapper, tabs, open, create } = await openDialog()
    open.mockReturnValueOnce(null)
    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await flushPromises()
    expect(alert(wrapper)).toContain('拦截了新标签页')
    expect(create).not.toHaveBeenCalled()
    create.mockRejectedValueOnce(new Error('平台地址已改变，请联系管理员'))
    await button(wrapper, '前往 GitHub 授权')!.trigger('click')
    await flushPromises()
    expect(alert(wrapper)).toContain('请联系管理员')
    expect(tabs[0]!.close).toHaveBeenCalled()
  })

  it('in DingTalk only shows the status and 请在电脑上授权; disconnecting still works', async () => {
    vi.stubGlobal('navigator', { userAgent: 'AliApp(DingTalk/7.6.0)' })
    const wrapper = await mountSection([connection(), github(), github({ status: 'active' }), github({ status: 'needs_reauth' })])
    const rows = wrapper.findAll('li')
    expect(rows.map(row => row.findAll('button').map(item => item.text()))).toEqual([['授权'], [], ['断开'], ['断开']])
    expect(rows.map(row => row.text().includes('请在电脑上授权'))).toEqual([false, true, false, true])
  })
})
