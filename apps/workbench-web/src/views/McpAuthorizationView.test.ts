import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'

import { WorkbenchApiError, workbenchApi } from '@/api/client'
import type { McpAuthorizationOutcome } from '@/types/domain'
import McpAuthorizationView from './McpAuthorizationView.vue'

async function open(path: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/oauth/mcp/start', name: 'mcp-oauth-start', component: McpAuthorizationView },
    { path: '/oauth/mcp/callback', name: 'mcp-oauth-callback', component: McpAuthorizationView },
  ] })
  await router.push(path)
  const wrapper = mount(McpAuthorizationView, { global: { plugins: [ElementPlus, createPinia(), router] } })
  await flushPromises()
  return { wrapper, router }
}

afterEach(() => {
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe('员工 OAuth 的新标签页 (UA-S2b)', () => {
  it('drops the authorization code from the address before handing it to the server', async () => {
    let addressAtCall = ''
    const holder: { router?: Awaited<ReturnType<typeof open>>['router'] } = {}
    const complete = vi.spyOn(workbenchApi, 'completeMcpAuthorization').mockImplementation(async () => {
      addressAtCall = holder.router?.currentRoute.value.fullPath ?? ''
      return { status: 'authorized', name: 'GitHub' }
    })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/oauth/mcp/callback', name: 'mcp-oauth-callback', component: McpAuthorizationView }] })
    holder.router = router
    await router.push('/oauth/mcp/callback?state=s1&code=secret-code&iss=https%3A%2F%2Fissuer.example')
    const wrapper = mount(McpAuthorizationView, { global: { plugins: [ElementPlus, createPinia(), router] } })
    await flushPromises()
    expect(complete).toHaveBeenCalledWith({ state: 's1', code: 'secret-code', error: undefined, iss: 'https://issuer.example' })
    expect(addressAtCall).toBe('/oauth/mcp/callback')
    expect(wrapper.text()).toContain('已授权 GitHub')
    expect(wrapper.text()).toContain('回到原来的页面继续。')
    expect(wrapper.text()).not.toContain('secret-code')
  })

  it('keeps the code through an expired sign-in and submits it once after signing in', async () => {
    const complete = vi.spyOn(workbenchApi, 'completeMcpAuthorization')
      .mockRejectedValueOnce(new WorkbenchApiError({}, 401, '请先登录'))
      .mockResolvedValue({ status: 'authorized', name: 'GitHub' })
    const signedOut = await open('/oauth/mcp/callback?state=s1&code=c1')
    expect(signedOut.wrapper.text()).toBe('正在完成授权…')
    expect(signedOut.router.currentRoute.value.fullPath).toBe('/oauth/mcp/callback')
    // 登录后回到不带参数的回调页。
    const signedIn = await open('/oauth/mcp/callback')
    expect(complete).toHaveBeenLastCalledWith({ state: 's1', code: 'c1' })
    expect(signedIn.wrapper.text()).toContain('已授权 GitHub')
    expect(window.sessionStorage.length).toBe(0)
    await open('/oauth/mcp/callback')
    expect(complete).toHaveBeenLastCalledWith({})
  })

  it('shows each result with what to do next', async () => {
    const cases: Array<[McpAuthorizationOutcome, string, string]> = [
      [{ status: 'denied', name: 'GitHub' }, '没有授权 GitHub', '你拒绝了授权，没有保存任何内容。'],
      [{ status: 'expired', name: 'GitHub' }, '授权已超时', '重新授权'],
      [{ status: 'invalid', name: null }, '这个授权链接已失效', '回到原来的页面'],
      [{ status: 'insufficient_scope', name: 'GitHub' }, '没有授权 GitHub', '联系管理员'],
      [{ status: 'wrong_account', name: null }, '当前登录的是另一个账号', '切换到发起授权的账号'],
    ]
    for (const [outcome, title, text] of cases) {
      vi.spyOn(workbenchApi, 'completeMcpAuthorization').mockResolvedValue(outcome)
      const { wrapper } = await open('/oauth/mcp/callback?state=s1&error=access_denied')
      expect(wrapper.get('h1').text()).toBe(title)
      expect(wrapper.text()).toContain(text)
      expect(wrapper.get('button').text()).toBe(outcome.status === 'wrong_account' ? '切换账号' : '关闭此页')
    }
  })

  it('starts with the request id; signing in first keeps waiting, other errors are shown', async () => {
    const start = vi.spyOn(workbenchApi, 'startMcpAuthorization').mockRejectedValueOnce(new WorkbenchApiError({}, 401, '请先登录'))
    const signedOut = await open('/oauth/mcp/start?request=request-1')
    expect(start).toHaveBeenCalledWith('request-1')
    expect(signedOut.wrapper.text()).toBe('正在前往授权页…')
    start.mockRejectedValueOnce(new Error('服务暂时不可用'))
    expect((await open('/oauth/mcp/start?request=request-1')).wrapper.text()).toContain('服务暂时不可用')
  })
})
