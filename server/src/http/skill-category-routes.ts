import { envelope, requireRequestIdentity, type Router } from './router.ts'
import { SKILL_CATEGORIES } from '../modules/skill/skill-categories.ts'

/** Skill 分类清单只读接口（功能规则第 5 节）：员工端与管理端共用服务端唯一真源。 */
export function registerSkillCategoryRoutes(router: Router) {
  router.get('/api/workbench/v1/skill-categories', (_request, context) => {
    requireRequestIdentity(context, 'workbench')
    return envelope('workbench', { categories: SKILL_CATEGORIES })
  })
  router.get('/api/admin/v1/skill-categories', (_request, context) => {
    requireRequestIdentity(context, 'admin')
    return envelope('admin', { categories: SKILL_CATEGORIES })
  })
}
