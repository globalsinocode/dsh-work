import type { PendingQuery, Row } from 'postgres'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { RELEASE_TRIAL_PURPOSE } from '../../domain/model-usage.ts'

/**
 * “员工运行”的共用口径：运营概览（使用情况）与错误记录“运行问题”（错误记录定位优化 EL5）共用。
 * 员工运行 = 员工端会话中的运行，加上定时任务与主动任务；不含发布试运行与管理端助手。
 * 唯一差别：运营概览另只统计在职员工（按人统计），运行问题不限（停用员工的失败同样要能排查），两边总数可能不同。
 * 片段约定别名：`r` 为 runs；关联出 `t`（任务）、`ra`（当前 Attempt）、`s`（会话）、`w`（空间）、`av`/`ag`（AI 同事）。
 */

/** 员工运行需要的关联表（接在 `from runs r` 之后）。 */
export function employeeRunJoins(sql: DatabaseClient): PendingQuery<Row[]> {
  return sql`
    left join tasks t on t.tenant_id = r.tenant_id and t.id = r.task_id
    left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
    left join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
    left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
    left join agent_versions av on av.tenant_id = r.tenant_id
           and av.id = coalesce(ra.manifest_agent_version_id, s.agent_version_id)
    left join agents ag on ag.tenant_id = av.tenant_id and ag.id = av.agent_id`
}

/** 员工运行的筛选条件（接在 where 之后，以 `and` 开头）。 */
export function employeeRunCondition(sql: DatabaseClient): PendingQuery<Row[]> {
  return sql`
    and coalesce(ra.manifest_purpose, '') <> ${RELEASE_TRIAL_PURPOSE}
    and (s.audience = 'workbench' or t.source_type in ('automation', 'agent_routine'))`
}

/** 入口：个人对话、项目空间、定时任务、主动任务（UsageEntry）。 */
export function employeeRunEntry(sql: DatabaseClient): PendingQuery<Row[]> {
  return sql`
    case when t.source_type = 'automation' then 'automation'
         when t.source_type = 'agent_routine' then 'routine'
         when w.workspace_type = 'team' then 'project'
         else 'personal' end`
}
