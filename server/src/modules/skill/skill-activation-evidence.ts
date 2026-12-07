import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

export interface SkillActivationEvidenceRow {
  attemptId: string
  skillId: string
  skillVersion: string
  source: 'platform_preactivation' | 'model_activation'
  createdAt: Date
}

/**
 * New Attempts use source events. An upgraded Attempt written entirely by an old binary has no
 * event rows, so its legacy projection is interpreted as model activation. Never mix the two:
 * platform preactivation dual-writes the legacy projection and an unconditional union would turn
 * it into false model evidence.
 */
export async function readSkillActivationEvidence(
  sql: DatabaseClient | DatabaseTransaction,
  input: { tenantId: string; runId: string; attemptId: string },
): Promise<SkillActivationEvidenceRow[]> {
  return sql<SkillActivationEvidenceRow[]>`
    with event_rows as (
      select attempt_id, skill_id, skill_version, source, created_at
        from skill_runtime_activation_events
       where tenant_id = ${input.tenantId} and run_id = ${input.runId} and attempt_id = ${input.attemptId}
    )
    select attempt_id as "attemptId", skill_id as "skillId", skill_version as "skillVersion", source, created_at as "createdAt"
      from event_rows
    union all
    select attempt_id, skill_id, skill_version, 'model_activation'::text as source, created_at
      from skill_runtime_activations
     where tenant_id = ${input.tenantId} and run_id = ${input.runId} and attempt_id = ${input.attemptId}
       and not exists (select 1 from event_rows)
     order by "createdAt"
  `
}
