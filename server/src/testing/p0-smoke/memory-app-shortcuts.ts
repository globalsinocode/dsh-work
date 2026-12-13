import type { AppShortcutItem } from '../../domain/app-shortcut.ts'
import { notFound } from '../../domain/request-errors.ts'

const DEFAULT_SMOKE_EMPLOYEE_ID = 'U00001'

/**
 * P0 冒烟用的个人应用目录（功能规则 5.7）：为默认冒烟员工账号（U00001）预置 2 条示例应用入口，
 * 其他冒烟账号默认空列表；支持内存 `GET` 与 `DELETE`，随 `/api/testing/p0/reset` 重建。
 *
 * 注意：`U00001` 预置 2 条入口与 `e2e/collab-mode.spec.ts` 中宽屏主导航按钮数（6 项含“应用”）及
 * 窄屏“我的”页入口列表断言存在耦合；调整或清空预置数据时需同步更新对应 E2E 断言。
 */
export class MemoryAppShortcutStore {
  private readonly itemsByOwner = new Map<string, AppShortcutItem[]>()

  constructor(now: Date = new Date()) {
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString()
    this.itemsByOwner.set(DEFAULT_SMOKE_EMPLOYEE_ID, [
      {
        id: 'app-shortcut-smoke-team-signup',
        appKey: 'team-signup',
        name: '部门团建报名表',
        url: 'https://team-signup.ferry.example.com/',
        description: '收集部门成员团建报名、忌口与同行需求',
        sourceSessionId: null,
        sourceRunId: null,
        createdAt: hoursAgo(24),
        updatedAt: hoursAgo(2),
      },
      {
        id: 'app-shortcut-smoke-device-ledger',
        appKey: 'device-ledger',
        name: '测试机借还台账',
        url: 'https://device-ledger.ferry.example.com/',
        description: '登记团队测试机借出、归还与当前保管人',
        sourceSessionId: null,
        sourceRunId: null,
        createdAt: hoursAgo(72),
        updatedAt: hoursAgo(18),
      },
    ])
  }

  async listByOwner(userId: string): Promise<{ items: AppShortcutItem[] }> {
    const items = [...(this.itemsByOwner.get(userId) ?? [])]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))
    return { items: items.map(item => ({ ...item })) }
  }

  async deleteById(userId: string, shortcutId: string): Promise<{ removed: true; id: string }> {
    const list = this.itemsByOwner.get(userId)
    if (!list) throw notFound('应用入口不存在')
    const index = list.findIndex(item => item.id === shortcutId)
    if (index < 0) throw notFound('应用入口不存在')
    list.splice(index, 1)
    return { removed: true, id: shortcutId }
  }
}
