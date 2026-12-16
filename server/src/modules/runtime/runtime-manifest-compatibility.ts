import type { RuntimeManifest } from './runtime-types.ts'

type PersistedRuntimeManifest = Omit<RuntimeManifest, 'budget'> & {
  budget?: RuntimeManifest['budget']
}

/**
 * 项目档案已删除（设计方案 14.5、14.8）：下线前固定的 Agent 任务 Manifest 可能仍带
 * `project_context.archive`。恢复执行时去掉这一项（只剩档案时整项去掉），按现行契约编译。
 */
function withoutRetiredProjectArchive<T extends PersistedRuntimeManifest>(manifest: T): T {
  const context = manifest.project_context as (RuntimeManifest['project_context'] & { archive?: unknown }) | undefined
  if (!context || !('archive' in context)) return manifest
  const { archive: _retired, ...rest } = context
  const next = { ...manifest }
  if (rest.brief) next.project_context = rest
  else delete next.project_context
  return next
}

/**
 * PF-02 upgrade bridge for immutable manifests persisted before cumulative
 * budgets existed. New producers and compileRuntimeManifest remain strict;
 * only trusted persisted records may enter through this normalizer.
 */
export function normalizePersistedRuntimeManifest(persisted: PersistedRuntimeManifest): RuntimeManifest {
  const input = withoutRetiredProjectArchive(persisted)
  if (input.budget) return input as RuntimeManifest
  return {
    ...input,
    budget: {
      scope_task_id: input.task_id,
      cumulative_limits: {
        max_duration_ms: null,
        max_tool_calls: null,
        max_output_bytes: null,
      },
      reservation: {
        duration_ms: input.limits.timeout_seconds * 1_000,
        tool_calls: input.limits.max_tool_calls,
        output_bytes: input.limits.max_output_bytes,
      },
      enforcement: {
        duration: 'hard',
        tool_calls: 'hard',
        output_bytes: 'hard',
        tokens: 'unsupported',
        cost: 'unsupported',
      },
    },
  }
}
