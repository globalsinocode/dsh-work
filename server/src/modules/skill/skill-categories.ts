/**
 * Skill 业务分类的唯一真源（功能规则第 5 节）：清单、默认值与归一化只在这里维护。
 * 前端经只读接口读取；数据库不设置 CHECK，清单演进不需要每次迁移。
 */
export const SKILL_CATEGORIES = [
  'MES 生产',
  'PLM 研发',
  '品质管理',
  '文档办公',
  'AI 方法',
  '研发技术',
  '通用协作',
] as const

export type SkillCategory = typeof SKILL_CATEGORIES[number]

export const DEFAULT_SKILL_CATEGORY: SkillCategory = '通用协作'

/** 任意输入（SKILL.md、历史自由文本、空值）归一化为清单内的分类；非法值归默认分类。 */
export function normalizeSkillCategory(value: unknown): SkillCategory {
  if (typeof value !== 'string') return DEFAULT_SKILL_CATEGORY
  const trimmed = value.trim()
  return isSkillCategory(trimmed) ? trimmed : DEFAULT_SKILL_CATEGORY
}

export function isSkillCategory(value: unknown): value is SkillCategory {
  return typeof value === 'string' && (SKILL_CATEGORIES as readonly string[]).includes(value)
}
