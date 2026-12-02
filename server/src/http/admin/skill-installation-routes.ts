import { requestInvalid } from '../../domain/authorization-errors.ts'
import type { IncomingMessage } from 'node:http'

import type { AdminSkillInstallationService } from '../../modules/skill/admin-skill-installation-service.ts'
import { isSkillCategory } from '../../modules/skill/skill-categories.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, type Router } from '../router.ts'
import { RequestError, invalidRequest } from '../../domain/request-errors.ts'
import { MAX_SKILL_UPLOAD_BYTES } from '../../domain/skill-package-limits.ts'

export function registerSkillInstallationRoutes(router: Router, service?: AdminSkillInstallationService) {
  const base = '/api/admin/v1/skill-installations'
  const available = () => {
    if (!service) throw new RequestError(503, 'skill_installation_unavailable', 'Skill 安装服务不可用：请配置 PostgreSQL')
    return service
  }

  router.post(base, async (request, context) => {
    const fileName = decodeHeader(request, 'x-file-name')
    const bytes = await readBinaryBody(request, MAX_SKILL_UPLOAD_BYTES)
    const category = requireCategory(context.url.searchParams.get('category'))
    const result = await available().prepareZip(requireRequestIdentity(context, 'admin').userId, { fileName, bytes, category })
    return httpResult(201, envelope('admin', result, 'postgres'))
  })

  router.post(`${base}/link`, async (request, context, response) => {
    const input = await readJsonBody<{ url: string; selected?: string; category?: unknown }>(request)
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['url', 'selected', 'category'].includes(key))) throw requestInvalid('链接安装字段无效')
    const category = requireCategory(input.category)
    const controller = new AbortController()
    const disconnect = () => { if (!response.writableEnded) controller.abort(new Error('安装请求已断开')) }
    request.once('aborted', disconnect)
    response.once('close', disconnect)
    try {
      const result = await available().prepareLink(requireRequestIdentity(context, 'admin').userId, {
        url: input.url,
        ...(input.selected ? { selected: input.selected } : {}),
        category,
      }, controller.signal)
      return httpResult(201, envelope('admin', result, 'postgres'))
    } finally { request.off('aborted', disconnect); response.off('close', disconnect) }
  })

  router.get(`${base}/:id`, async (_request, context) => envelope('admin',
    await available().getDirectInstallation(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))

  router.delete(`${base}/:id`, async (_request, context) => envelope('admin',
    await available().cancelDirect(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))

  router.post(`${base}/:id/confirm`, async (request, context) => {
    const input = await readJsonBody<{ planSha256: string }>(request)
    if (!input || Object.keys(input).some(key => key !== 'planSha256')) throw requestInvalid('安装确认字段无效')
    const result = await available().confirmDirect(requireRequestIdentity(context, 'admin').userId, context.params['id']!, input?.planSha256)
    return envelope('admin', result, 'postgres')
  })
}

function requireCategory(value: unknown) {
  if (typeof value !== 'string' || !isSkillCategory(value.trim())) throw requestInvalid('必须从 Skill 分类清单中选择根包分类')
  return value.trim()
}

function decodeHeader(request: IncomingMessage, name: string) {
  const raw = request.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) throw invalidRequest('缺少 Skill 包文件名')
  try {
    return decodeURIComponent(value)
  } catch {
    throw invalidRequest('Skill 包文件名编码无效')
  }
}

async function readBinaryBody(request: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > maxBytes) throw invalidRequest('Skill 包超过 20 MB 限制')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
