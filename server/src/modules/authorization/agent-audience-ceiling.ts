import { audienceRoleIds } from './resource-visibility.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'


export interface AudienceCeiling {
  /** The Agent's role grants that at least one employee who can see it holds. */
  roleIds: string[]
  /** Always empty: data scopes are switched off (RO-S1). */
  dataScopes: string[]
}

/**
 * Employee-side ceiling for release validation.
 *
 * An employee run is bounded twice: by the Agent's own grants and by the employee's roles.
 * A validation run has no real employee, so it is bounded by the most any employee who can
 * see the Agent could have: the Agent's roles held by an active employee inside its
 * visibility (RO-S2). Data scopes are switched off (RO-S1) and always come back empty.
 * Workspace grants are left out because validation runs have no workspace.
 *
 * This keeps validation from succeeding with access no employee would ever lend the Agent.
 */
export async function resolveAudienceCeiling(
  database: DatabaseClient | DatabaseTransaction,
  agentId: string,
  grants: { roleIds: string[]; dataScopes: string[] },
): Promise<AudienceCeiling> {
  const visible = await audienceRoleIds(database, 'agent', agentId)
  return {
    roleIds: grants.roleIds.filter(role => visible.includes(role)),
    dataScopes: [],
  }
}
