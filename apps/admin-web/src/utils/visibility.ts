import type { ResourceVisibility, VisibilityInput, VisibilityOptions } from '@/types/domain'

/** 可见范围（RO-S2）的前端工具：Agent、Skill、知识库共用。 */
export function emptyVisibilityInput(): VisibilityInput {
  return { all: false, departments: [], userIds: [] }
}

export function toVisibilityInput(value: ResourceVisibility | undefined | null): VisibilityInput {
  if (!value) return emptyVisibilityInput()
  return {
    all: value.all,
    departments: value.departments.map(item => ({ id: item.id, includeDescendants: item.includeDescendants })),
    userIds: value.users.map(item => item.id),
  }
}

/** 已保存的可见范围里至少有一类对象。 */
export function hasVisibility(value: ResourceVisibility | undefined | null) {
  return Boolean(value && (value.all || value.departments.length || value.users.length))
}

export function isEmptyVisibility(value: VisibilityInput) {
  return !value.all && !value.departments.length && !value.userIds.length
}

function key(value: VisibilityInput) {
  if (value.all) return 'all'
  const departments = value.departments.map(item => `${item.id}:${item.includeDescendants ? 1 : 0}`).sort()
  return JSON.stringify([departments, [...value.userIds].sort()])
}

export function sameVisibility(left: VisibilityInput, right: VisibilityInput) {
  return key(left) === key(right)
}

/** 收窄：before 中有人可能因此失去使用权（用于“立即生效”的确认文案）。 */
export function visibilityNarrowed(before: VisibilityInput, after: VisibilityInput) {
  if (before.all) return !after.all
  if (after.all) return false
  const kept = new Map(after.departments.map(item => [item.id, item.includeDescendants]))
  return before.departments.some(item => !kept.has(item.id) || (item.includeDescendants && !kept.get(item.id)))
    || before.userIds.some(id => !after.userIds.includes(id))
}

/** 一句话描述：全体员工 / 销售部（含下级）、林岚 / 无人。 */
export function describeVisibility(value: ResourceVisibility | undefined | null) {
  if (!value) return '无人'
  if (value.all) return '全体员工'
  const parts = [
    ...value.departments.map(item => `${item.name}${item.includeDescendants ? '（含下级）' : ''}${item.active ? '' : '（已删除）'}`),
    ...value.users.map(item => `${item.name}${item.active ? '' : '（已停用）'}`),
  ]
  return parts.length ? parts.join('、') : '无人'
}

export interface DepartmentNode { value: string; label: string; children: DepartmentNode[] }

/** 候选部门拼成树（el-tree-select 数据）。 */
export function departmentTree(options: VisibilityOptions['departments']): DepartmentNode[] {
  const nodes = new Map(options.map(item => [item.id, { value: item.id, label: item.name, children: [] as DepartmentNode[] }]))
  const roots: DepartmentNode[] = []
  for (const item of options) {
    const node = nodes.get(item.id)!
    const parent = item.parentId ? nodes.get(item.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}
