import { afterEach, describe, expect, it, vi } from 'vitest'

import router from './index'

describe('workbench authentication routes', () => {
  it('serves login errors outside the backend auth proxy', () => {
    const route = router.resolve('/login-error')

    expect(route.name).toBe('auth-error')
    expect(route.meta.public).toBe(true)
  })

  it('routes employees to the Skill plaza without a duplicate page title', () => {
    const route = router.resolve('/skills')

    expect(route.name).toBe('skills')
    expect(route.meta.section).toBe('员工工作台')
  })

  it('routes employees to the AI colleague catalog', () => {
    const route = router.resolve('/agents')

    expect(route.name).toBe('agents')
    expect(route.meta.title).toBe('AI 同事')
    expect(route.meta.section).toBe('员工工作台')
  })
})

describe('Android App native pages', () => {
  const appAgent = 'Mozilla/5.0 (Linux; Android 14; wv) Chrome/130 Mobile DshWorkAndroid/0.1.0'

  afterEach(() => {
    vi.unstubAllGlobals()
    delete window.dshAndroid
  })

  it('hands agent chats and the plain chat list to the App and stays on the current page', async () => {
    vi.stubGlobal('navigator', { userAgent: appAgent })
    const native = { onAuthExpired: vi.fn(), onPasswordChangeRequired: vi.fn(), saveFile: vi.fn(), openAgentChat: vi.fn(), openChatList: vi.fn() }
    window.dshAndroid = native

    const chat = await router.push('/c/chats/agent/agent-1?session=s-2')
    expect(chat).toBeDefined()
    expect(native.openAgentChat).toHaveBeenCalledWith('agent-1', 's-2')

    await router.push('/c/chats')
    expect(native.openChatList).toHaveBeenCalledOnce()
  })

  it('serves the notifications page', () => {
    const route = router.resolve('/c/notifications')
    expect(route.name).toBe('collab-notifications')
    expect(route.meta.mode).toBe('collab')
  })
})
