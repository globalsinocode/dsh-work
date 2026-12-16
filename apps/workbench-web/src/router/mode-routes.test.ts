import { describe, expect, it } from 'vitest'

import router from './index'
import { legacyToCollab } from './mode-routes'

/** 旧 A 地址经跳转后的完整地址。 */
function mapped(path: string) {
  return router.resolve(legacyToCollab(router.resolve(path))).fullPath
}

// A 已下线（2026-12 第 7 步）：旧地址只保留为跳转；浏览器中的跳转由 e2e/collab-mode.spec.ts 覆盖。
describe('legacy work-mode links map to collaboration pages', () => {
  it('maps every legacy address to its counterpart', () => {
    expect(mapped('/workbench')).toBe('/c/chats')
    expect(mapped('/workbench?new=123')).toBe('/c/chats')
    expect(mapped('/workbench?agent=agent-ops')).toBe('/c/chats/agent/agent-ops')
    expect(mapped('/workbench?skill=skill-a')).toBe('/c/chats?skill=skill-a')
    expect(mapped('/conversations/run-1')).toBe('/c/chats?conversation=run-1')
    expect(mapped('/workspaces')).toBe('/c/groups')
    expect(mapped('/agents')).toBe('/c/agents')
    expect(mapped('/workspaces/ws-supply')).toBe('/c/chats/group/ws-supply')
    expect(mapped('/workspaces/ws-supply?tab=files')).toBe('/c/chats/group/ws-supply?tab=files')
    expect(mapped('/workspaces/ws-supply?tab=conversation')).toBe('/c/chats/group/ws-supply?tab=chat')
    expect(mapped('/workspaces/ws-supply?tab=unknown')).toBe('/c/chats/group/ws-supply')
    expect(mapped('/workspaces/ws-supply/tasks/task-7')).toBe('/c/chats/group/ws-supply/tasks/task-7')
    expect(mapped('/workspaces/ws-supply/tasks/task-7/thread/run-9'))
      .toBe('/c/chats/group/ws-supply/tasks/task-7/thread/run-9')
    expect(mapped('/workspaces/ws-supply/conversations/run-3'))
      .toBe('/c/chats/group/ws-supply/conversations/run-3')
  })

  it('declares the legacy addresses as redirects so no work-mode page renders', () => {
    for (const path of ['/workbench', '/agents', '/conversations/run-1', '/workspaces', '/workspaces/ws-1', '/workspaces/ws-1/tasks/t-1']) {
      const record = router.resolve(path).matched.at(-1)
      expect(record?.redirect, path).toBeDefined()
      expect(record?.components?.default, path).toBeUndefined()
    }
  })

  it('keeps shared pages on their own address', () => {
    for (const path of ['/automations', '/settings', '/skills', '/files?source=material', '/history', '/sessions/s-1']) {
      expect(router.resolve(path).matched.at(-1)?.redirect, path).toBeUndefined()
    }
  })
})
