import { randomUUID } from 'node:crypto'
import { isAuthorizationDenial } from '../../../domain/authorization-errors.ts'
import { notFound } from '../../../domain/request-errors.ts'
import { parsePredictions, PROMPT_PREDICTION_SYSTEM_PROMPT } from '../../prompt-enhancement/prompt-prediction.ts'

import { sha256 } from '../../runtime/canonical-json.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import type { RunRecord } from '../run-types.ts'
import type { PromptEnhancementService } from '../../prompt-enhancement/postgres-prompt-enhancement-service.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import type { AttemptDispatcher } from './attempt-dispatcher.ts'
import { runtimeId, tenantId, type OrchestrationDependencies } from './orchestration-dependencies.ts'

const enhancementLimits = { timeout_seconds: 60, max_output_bytes: 131_072, max_tool_calls: 0 }
const predictionLimits = { timeout_seconds: 25, max_output_bytes: 8192, max_tool_calls: 0 }
type PredictionContext = (sourceRunId: string, userId: string) => Promise<string | null>

/**
 * 提示词增强系统运行（功能规则第 2.5 节）：无 Session、无工具、无技能，固定系统提示词；
 * 经既有 Run/Attempt → Runtime Adapter → DSH，不建立第二套模型循环。
 */
export const PROMPT_ENHANCEMENT_SYSTEM_PROMPT = [
  '你是企业工作台的提问改写助手，只输出改写后的提问，不回答提问本身。',
  '保持原语言与原意图，不编造原文没有的事实、数字、人名或承诺。',
  '补足目标、背景、约束和期望的交付格式；原文已经清晰时只做最小改动。',
  '不要添加 Markdown 代码围栏、解释、前后缀或“以下是改写”等说明。',
].join('\n')

export class PromptEnhancementEntry {
  private readonly deps: OrchestrationDependencies
  private readonly dispatcher: AttemptDispatcher
  private readonly budget: AttemptBudget
  private readonly service: PromptEnhancementService
  private readonly loadContext?: PredictionContext

  constructor(deps: OrchestrationDependencies, dispatcher: AttemptDispatcher, budget: AttemptBudget, service: PromptEnhancementService, loadContext?: PredictionContext) {
    this.deps = deps
    this.dispatcher = dispatcher
    this.budget = budget
    this.service = service
    this.loadContext = loadContext
  }

  async predict(input: { userId: string; workspaceId: string; sourceRunId: string; create: boolean }) {
    const context = await this.loadContext?.(input.sourceRunId, input.userId)
    if (!context) throw notFound('没有可用于预测的当前回复')
    const { record, created } = await this.service.prediction({ ...input, context })
    if (created) {
      try {
        await this.start({ enhancementId: record.id, userId: input.userId, workspaceId: input.workspaceId, draft: context })
      } catch (error) {
        await this.service.fail({ id: record.id, code: 'PROMPT_PREDICTION_START_FAILED' })
        throw error
      }
    }
    return { status: record.status, suggestions: parsePredictions(record.enhancedText ?? '[]') }
  }

  async start(input: {
    enhancementId: string
    userId: string
    workspaceId: string
    draft: string
    agentVersionId?: string
    skillVersionId?: string
  }): Promise<RunRecord> {
    const run = await this.deps.runs.createRun({
      tenantId,
      sessionId: null,
      workspaceId: input.workspaceId,
      requestedBy: input.userId,
      idempotencyKey: `prompt-enhancement:${input.enhancementId}`,
      taskSourceType: 'system',
      taskSourceRef: `prompt-enhancement:${input.enhancementId}`,
      taskCorrelationKey: `prompt-enhancement:${input.enhancementId}`,
      taskRequestDigest: sha256(JSON.stringify(['prompt-enhancement/v1', input.enhancementId, input.draft.length])),
    })
    if (run.currentAttemptId || run.status !== 'queued') return run
    try {
      await this.dispatcher.failUndispatchedRun(run, async () => {
        await this.service.markRunning({ id: input.enhancementId, runId: run.id })
        await this.dispatch(run, input)
      })
    } catch (error) {
      await this.service.fail({ id: input.enhancementId, code: 'PROMPT_ENHANCEMENT_START_FAILED' }).catch(() => undefined)
      throw error
    }
    return run
  }

  async onRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string): Promise<boolean> {
    return this.service.onRunTerminal({ runId: run.id, status, output })
  }

  async assertCurrent(runId: string): Promise<boolean> {
    try {
      return await this.service.assertCurrent(runId, this.loadContext)
    } catch (error) {
      if (isAuthorizationDenial(error)) return false
      throw error
    }
  }

  private async dispatch(run: RunRecord, input: {
    enhancementId: string
    userId: string
    workspaceId: string
    draft: string
    agentVersionId?: string
    skillVersionId?: string
  }) {
    const route = await this.deps.models.resolveDefaultRoute()
    const runtimePolicy = await this.deps.operations?.getRuntimePolicy(runtimeId)
    const prediction = input.enhancementId.startsWith('prediction-')
    const defaults = prediction ? predictionLimits : enhancementLimits
    const limits = {
      ...defaults,
      timeout_seconds: Math.min(defaults.timeout_seconds, runtimePolicy?.timeoutSeconds ?? defaults.timeout_seconds),
    }
    const manifest: RuntimeManifest = {
      manifest_version: '1.0',
      purpose: 'prompt-enhancement',
      prompt_enhancement_target: {
        enhancement_id: input.enhancementId,
        reasoning_effort: prediction ? 'low' : 'medium',
        ...(input.agentVersionId ? { agent_version_id: input.agentVersionId } : {}),
        ...(input.skillVersionId ? { skill_version_id: input.skillVersionId } : {}),
      },
      run_id: run.id,
      attempt_id: `attempt-${randomUUID()}`,
      task_id: run.taskId,
      session_id: null,
      workspace_id: '',
      agent_version_id: null,
      timezone: this.deps.timezone,
      agent_configuration: { system_prompt: prediction ? PROMPT_PREDICTION_SYSTEM_PROMPT : PROMPT_ENHANCEMENT_SYSTEM_PROMPT, skill_instructions: [] },
      user_context: { user_id: input.userId, tenant_id: tenantId, role_ids: [] },
      principal_context: await this.dispatcher.principalContextForRun(run, `principal-system-${tenantId}`, 1),
      permission_policy: { approval_mode: 'never', network_policy: 'deny', write_policy: 'deny' },
      skills: [],
      tools: [],
      data_scopes: [],
      knowledge_context: [],
      input: { message: input.draft, file_mounts: [] },
      budget: await this.budget.manifest(run, limits),
      limits,
      created_at: new Date().toISOString(),
      trace_id: `trace-${run.id}-prompt-enhancement`,
    }
    await this.dispatcher.submit(run, manifest, route)
  }
}
