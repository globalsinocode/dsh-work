import ElementPlus from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import AgentRoutinePanel from './AgentRoutinePanel.vue'
import { adminApi } from '../api/client'
import type { AgentJoinedWorkspaceRecord, AgentRoutine } from '../types/domain'

const wrappers: VueWrapper[] = []

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  vi.restoreAllMocks()
})

function routine(overrides: Partial<AgentRoutine> = {}): AgentRoutine {
  return {
    id: 'routine-1', agentId: 'purchase-analyst', agentVersionId: 'ver-1',
    workspaceId: 'ws-purchase', recipientUserId: 'U00002', name: '每日巡检',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' }, scheduleRevision: 1,
    nextSlotUtc: null, inputTemplate: { prompt: '检查采购单', budget: {} },
    revision: 1, status: 'enabled',
    lastAdmissionStatus: null, lastReasonCode: null, createdBy: 'U00001',
    approvedBy: 'U00001', approvedAt: '2026-10-20T00:00:00.000Z',
    createdAt: '2026-10-20T00:00:00.000Z', updatedAt: '2026-10-20T00:00:00.000Z',
    ...overrides,
  }
}

function joined(overrides: Partial<AgentJoinedWorkspaceRecord>): AgentJoinedWorkspaceRecord {
  return {
    workspaceId: 'ws-purchase', workspaceName: '采购项目', workspaceType: 'team',
    workspaceStatus: 'active', memberStatus: 'available', version: '1',
    addedBy: 'U00001', createdAt: '2026-10-20T00:00:00.000Z', ...overrides,
  }
}

describe('AgentRoutinePanel', () => {
  it('offers only project spaces the Agent has joined and can still work in', async () => {
    vi.spyOn(adminApi, 'getAgentRoutines').mockResolvedValue([])
    vi.spyOn(adminApi, 'getAgentVersionHistory').mockResolvedValue({ items: [] })
    vi.spyOn(adminApi, 'getIdentityUsers').mockResolvedValue({ items: [] } as never)
    const allSpaces = vi.spyOn(adminApi, 'getWorkspaces')
    const joinedSpaces = vi.spyOn(adminApi, 'getAgentJoinedWorkspaces').mockResolvedValue({ items: [
      joined({}),
      joined({ workspaceId: 'ws-archived', workspaceName: '已归档项目', workspaceStatus: 'archived' }),
      joined({ workspaceId: 'ws-disabled', workspaceName: '已停用成员项目', memberStatus: 'disabled' }),
    ] })
    const wrapper = mount(AgentRoutinePanel, {
      props: { agentId: 'purchase-analyst', canManage: true },
      global: { plugins: [ElementPlus], stubs: { teleport: true } },
    })
    wrappers.push(wrapper)
    await flushPromises()

    expect(joinedSpaces).toHaveBeenCalledWith('purchase-analyst')
    expect(allSpaces).not.toHaveBeenCalled()
    const state = (wrapper.vm.$ as unknown as { setupState: { workspaces: AgentJoinedWorkspaceRecord[] } }).setupState
    expect(state.workspaces.map(space => space.workspaceId)).toEqual(['ws-purchase'])
  })

  it('classifies a detailed dispatch_interrupted reason by its primary code', async () => {
    vi.spyOn(adminApi, 'getAgentRoutines').mockResolvedValue([
      routine({ lastAdmissionStatus: 'interrupted', lastReasonCode: 'dispatch_interrupted:dependency_unavailable' }),
      routine({ id: 'routine-2', name: '不受控 detail', lastAdmissionStatus: 'interrupted', lastReasonCode: 'dispatch_interrupted:token=secret' }),
    ])
    vi.spyOn(adminApi, 'getAgentJoinedWorkspaces').mockResolvedValue({ items: [] } as never)
    vi.spyOn(adminApi, 'getAgentVersionHistory').mockResolvedValue({ items: [] })
    const wrapper = mount(AgentRoutinePanel, {
      props: { agentId: 'purchase-analyst', versions: [], canManage: false },
      global: { plugins: [ElementPlus], stubs: { teleport: true } },
    })
    wrappers.push(wrapper)
    await flushPromises()

    expect(wrapper.text()).toContain('派发中断')
    expect(wrapper.text()).toContain('诊断码：dependency_unavailable')
    // 主码可读，原始 reason_code 与不受控诊断文本不展示。
    expect(wrapper.text()).not.toContain('dispatch_interrupted')
    expect(wrapper.text()).not.toContain('token=secret')
  })
})
