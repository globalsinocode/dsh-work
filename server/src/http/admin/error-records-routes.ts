import type { RuntimeHealthSummary } from '../../domain/error-explanations.ts'
import {
  parseErrorOccurrenceFilter,
  parseErrorRange,
  parseRunProblemFilter,
  type ErrorRecordsQueryPort,
} from '../../domain/error-records.ts'
import { notFound } from '../../domain/request-errors.ts'
import { envelope, type Router } from '../router.ts'

const basePath = '/api/admin/v1/error-records'

export interface ErrorRecordsRouteOptions {
  adapter?: 'postgres' | 'prototype-memory'
  /** 当前系统健康摘要；执行与运行时类错误的详情中附上（EL7，“当前状态，不代表发生时”）。 */
  health?: () => Promise<RuntimeHealthSummary>
}

/** 管理端“错误记录”页（安全与运维，模块 `ops` 只读；错误记录方案 6.5，逐条展示见错误记录定位优化方案 6.4）。 */
export function registerErrorRecordsRoutes(router: Router, records: ErrorRecordsQueryPort, options: ErrorRecordsRouteOptions = {}) {
  const adapter = options.adapter ?? 'postgres'
  // 健康检查失败不影响详情：不附摘要即可。
  const withHealth = async <T extends { explanation: { health: boolean } | null }>(detail: T): Promise<T> => {
    if (!detail.explanation?.health || !options.health) return detail
    const health = await options.health().catch(() => undefined)
    return health ? { ...detail, health } : detail
  }
  router.get(`${basePath}/occurrences`, async (_request, context) =>
    envelope('admin', await records.listOccurrences(parseErrorOccurrenceFilter(context.url.searchParams)), adapter))
  router.get(`${basePath}/occurrences/:occurrenceId`, async (_request, context) => {
    const detail = await records.getOccurrence(context.params.occurrenceId!, parseErrorRange(context.url.searchParams.get('range')))
    if (!detail) throw notFound('没有找到该记录')
    return envelope('admin', await withHealth(detail), adapter)
  })
  router.get(`${basePath}/run-problems`, async (_request, context) =>
    envelope('admin', await records.listRunProblems(parseRunProblemFilter(context.url.searchParams)), adapter))
  router.get(`${basePath}/run-problems/:runId`, async (_request, context) => {
    const detail = await records.getRunProblem(context.params.runId!, parseErrorRange(context.url.searchParams.get('range')))
    if (!detail) throw notFound('没有找到该运行问题')
    return envelope('admin', await withHealth(detail), adapter)
  })
  router.get(`${basePath}/lookup`, async (_request, context) =>
    envelope('admin', await records.lookup(context.url.searchParams.get('q') ?? ''), adapter))
}
