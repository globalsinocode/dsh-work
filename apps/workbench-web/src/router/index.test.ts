import { afterEach, describe, expect, it, vi } from 'vitest'

import { pinia } from '@/stores'
import { useAuthStore } from '@/stores/auth'
import { navigateWithPrefill } from '@/utils/recommendation-prefill'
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
    const route = router.resolve('/c/agents')

    expect(route.name).toBe('collab-agents')
    expect(route.meta.title).toBe('AI 同事')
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

  it('带预填问题的单聊留在网页里，之后同一单聊内的跳转也不交给原生（GC-S4）', async () => {
    vi.stubGlobal('navigator', { userAgent: appAgent })
    vi.spyOn(useAuthStore(pinia), 'load').mockResolvedValue(undefined as never)
    const native = { onAuthExpired: vi.fn(), onPasswordChangeRequired: vi.fn(), saveFile: vi.fn(), openAgentChat: vi.fn(), openChatList: vi.fn() }
    window.dshAndroid = native

    await navigateWithPrefill('agent-hr', () => router.push({ name: 'collab-agent-chat', params: { agentId: 'agent-hr' }, state: { agentRecommendationPrefill: '还能休几天？' } }))
    expect(router.currentRoute.value.params['agentId']).toBe('agent-hr')
    expect((window.history.state as Record<string, unknown>)['agentRecommendationPrefill']).toBe('还能休几天？')
    await router.replace('/c/chats/agent/agent-hr?session=s-new')
    expect(router.currentRoute.value.query['session']).toBe('s-new')
    expect(native.openAgentChat).not.toHaveBeenCalled()

    // 其他单聊照常交给原生，网页停在原处。
    await router.push('/c/chats/agent/agent-2')
    expect(native.openAgentChat).toHaveBeenCalledExactlyOnceWith('agent-2', '')
    expect(router.currentRoute.value.params['agentId']).toBe('agent-hr')
  })

  it('serves the notifications page', () => {
    const route = router.resolve('/c/notifications')
    expect(route.name).toBe('collab-notifications')
  })
})
