/**
 * 项目空间的空间身份（2026-12 起只分成员与 Agent，设计方案 14.6）：员工成员只有创建人（`owner`）
 * 与成员（`member`）两种记录值，权限相同；归档、恢复空间与转交创建人仅限创建人。
 * 路由与工作台服务共用，避免多处各写一份后漂移。具体规则见 docs/development/feature-rules.md 第 3 节。
 */
export type ProjectTeamRole = 'owner' | 'member'

/** 全部现任员工成员：读、写与成员、Agent、简报管理都用这一组。 */
export const projectAllRoles: ProjectTeamRole[] = ['owner', 'member']

/** 仅创建人：归档、恢复空间与转交创建人。 */
export const projectOwnerRoles: ProjectTeamRole[] = ['owner']
