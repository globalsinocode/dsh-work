import type { IncomingMessage, ServerResponse } from 'node:http'

import { personalContentPolicy } from '../../modules/workbench/application/content-lifecycle-policy.ts'
import type { WorkbenchQueryService } from './workbench-query-service.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, type RouteContext, type Router } from '../../http/router.ts'
import { SKILL_CATEGORIES } from '../../modules/skill/skill-categories.ts'
import { notFound } from '../../domain/request-errors.ts'
import { writeDownload } from '../../http/workbench/content-routes.ts'

const basePath = '/api/workbench/v1'

export function registerWorkbenchRoutes(router: Router, service: WorkbenchQueryService) {
  const p0Enhancements = new Map<string, { id: string; status: string; enhancedText: string | null }>()
  router.get(`${basePath}/content-policy`, () => envelope('workbench', personalContentPolicy))
  router.get(`${basePath}/session`, async (_request, context) => envelope(
    'workbench',
    context.identity
      ? {
          user: context.identity.profile,
          identityProvider: context.identity.identityProvider,
          apiAudience: 'workbench' as const,
        }
      : await service.getSession(),
  ))
  router.get(`${basePath}/tasks`, async () => envelope('workbench', await service.getTasks()))
  router.get(`${basePath}/workspaces`, async () => envelope('workbench', await service.getWorkspaces()))
  router.get(`${basePath}/artifacts`, async () => envelope('workbench', await service.getArtifacts()))
  router.get(`${basePath}/agents`, async () => envelope('workbench', await service.getAgents()))
  router.get(`${basePath}/skills`, async () => envelope('workbench', await service.getSkills()))
  router.get(`${basePath}/skill-categories`, () => envelope('workbench', { categories: SKILL_CATEGORIES }))
  router.get(`${basePath}/speech-transcription/status`, () => envelope('workbench', {
    enabled: true, maxSeconds: 60, maxBytes: 10 * 1024 * 1024, supportedFormats: ['audio/webm;codecs=opus'],
  }))
  router.post(`${basePath}/speech-transcriptions`, () => envelope('workbench', { text: '你好，这是语音转写' }))
  router.post(`${basePath}/prompt-enhancements`, async (request) => {
    const body = await readJsonBody<{ draft?: unknown }>(request)
    const draft = typeof body.draft === 'string' ? body.draft.trim() : ''
    const id = `p0-enhancement-${p0Enhancements.size + 1}`
    const record = {
      id,
      status: 'succeeded',
      enhancedText: draft ? `${draft}。请补充目标、约束和期望的交付格式。` : null,
    }
    p0Enhancements.set(id, record)
    return httpResult(202, envelope('workbench', record))
  })
  router.get(`${basePath}/prompt-enhancements/:id`, (_request, context) => {
    const record = p0Enhancements.get(context.params['id'] ?? '')
    if (!record) throw notFound('提示词增强不存在')
    return envelope('workbench', record)
  })
  router.post(`${basePath}/prompt-enhancements/:id/cancel`, (_request, context) => {
    const record = p0Enhancements.get(context.params['id'] ?? '')
    if (!record) throw notFound('提示词增强不存在')
    const cancelled = { ...record, status: 'cancelled', enhancedText: null }
    p0Enhancements.set(cancelled.id, cancelled)
    return envelope('workbench', cancelled)
  })
}

/**
 * 仅在 Prototype 模式（无 PostgreSQL）注册：为 `mockArtifactFiles` 登记过的种子
 * 成果提供确定性字节，供下载与 HTML 预览；Postgres 模式下成果下载由
 * `registerContentRoutes` 经鉴权与读门禁处理，本函数不注册。
 *
 * P0 边界（刻意收窄，勿照搬到 Postgres）：Prototype 只有一个受控单用户身份，
 * 这里只校验 workbench 身份，不复核 workspace 成员关系；`:versionId` 仅为与
 * Postgres 路由形状对齐而接受，种子字节按 artifactId 索引、忽略版本参数。
 */
export function registerPrototypeArtifactFileRoutes(router: Router, service: WorkbenchQueryService) {
  const download = async (_request: IncomingMessage, context: RouteContext, response: ServerResponse) => {
    requireRequestIdentity(context, 'workbench')
    const file = await service.getArtifactFile(context.params['artifactId'] ?? '')
    writeDownload(response, file.name, file.mimeType, file.bytes)
  }
  router.get(`${basePath}/artifacts/:artifactId/download`, download)
  router.get(`${basePath}/artifacts/:artifactId/versions/:versionId/download`, download)
}
