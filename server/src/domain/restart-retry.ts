/**
 * 无人值守重试（失败分层，2026-12-04）：定时任务、Agent 主动任务与项目任务定时执行
 * 因服务重启中断（异常退出为 `SERVICE_RESTARTED`，正常停机如发版为 `SERVICE_SHUTDOWN`），或受理后还没开始就
 * 中断时，重启后自动重试一次。
 *
 * - 重试是一次新的触发：新执行记录、新 Run 与新的不可变 Attempt，从头执行，不在原 Attempt 上续跑；
 * - 只重试无人在场的定时与事件触发；员工对话、“立即运行”和重试本身不自动重试；
 * - 员工停止过的不重试；定时执行之后已成功执行过的也不重试（由各查询自行判断）；
 * - 原运行登记过任何外部操作（平台写操作或 MCP 调用），或不能确定没有时不重试，避免重复写入；
 * - 只重试最近 2 小时内受理的运行：长时间停机后不补跑旧执行（与“错过不补跑”一致）。
 */
export const RESTART_RETRY_WINDOW_MS = 2 * 60 * 60_000

/**
 * SQL 片段：能确定别名为 `alias` 的 Run 没有外部操作。调用方用 `unsafe` 拼入，别名必须是常量。以下情况不能确定：
 * - 带 MCP 的 Attempt 已开始、调用审计却没有写完整（进程中断或会话日志不可读）；
 * - 执行过能访问外部系统的命令（出站会话在第一条命令之前登记；命令的写入平台无从得知，例如 curl 上传）。
 *   容器里的文件搜索也会登记会话，因此只用过搜索的同样不重试：偏严，但不会重复写入。
 */
export function noRecordedExternalEffectsSql(alias: string): string {
  return `not exists (select 1 from task_operations o where o.tenant_id = ${alias}.tenant_id and o.run_id = ${alias}.id)
    and not exists (select 1 from mcp_invocation_audits m where m.tenant_id = ${alias}.tenant_id and m.run_id = ${alias}.id)
    and not exists (select 1 from attempt_egress_sessions s where s.tenant_id = ${alias}.tenant_id and s.run_id = ${alias}.id)
    and not exists (select 1 from run_attempts ma where ma.tenant_id = ${alias}.tenant_id and ma.run_id = ${alias}.id
      and ma.started_at is not null and ma.mcp_audit_finalized_at is null
      and coalesce(ma.manifest->'mcp_connections', '[]'::jsonb) not in ('[]'::jsonb, 'null'::jsonb))`
}

/** SQL 片段：别名为 `run` 的 Run 是被重启中断（当前 Attempt `SERVICE_RESTARTED` 或 `SERVICE_SHUTDOWN`）或没来得及创建 Attempt，且员工没有停止过它。 */
export function interruptedByRestartSql(run: string): string {
  return `${run}.status = 'failed'
    and ${run}.cancel_requested_by is null
    and (${run}.current_attempt_id is null or exists (
      select 1 from run_attempts ra where ra.tenant_id = ${run}.tenant_id and ra.id = ${run}.current_attempt_id
         and ra.error_code in ('SERVICE_RESTARTED', 'SERVICE_SHUTDOWN')))`
}

/** 被服务停止或重启打断：不是任务自身的失败。 */
export function isServiceInterruption(errorCode: string | undefined): boolean {
  return errorCode === 'SERVICE_RESTARTED' || errorCode === 'SERVICE_SHUTDOWN'
}
