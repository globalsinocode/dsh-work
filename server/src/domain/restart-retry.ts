/**
 * 无人值守重试（失败分层，2026-12-04）：定时任务、Agent 主动任务与项目任务定时执行
 * 因服务重启中断（`SERVICE_RESTARTED`），或受理后还没开始就中断时，重启后自动重试一次。
 *
 * - 重试是一次新的触发：新执行记录、新 Run 与新的不可变 Attempt，从头执行，不在原 Attempt 上续跑；
 * - 只重试无人在场的定时与事件触发；员工对话、“立即运行”和重试本身不自动重试；
 * - 原运行登记过任何外部操作（平台写操作或 MCP 调用）时不重试，避免重复写入；
 * - 只重试最近 2 小时内受理的运行：长时间停机后不补跑旧执行（与“错过不补跑”一致）。
 */
export const RESTART_RETRY_WINDOW_MS = 2 * 60 * 60_000

/** SQL 片段：别名为 `alias` 的 Run 没有登记任何外部操作。调用方用 `unsafe` 拼入，别名必须是常量。 */
export function noRecordedExternalEffectsSql(alias: string): string {
  return `not exists (select 1 from task_operations o where o.tenant_id = ${alias}.tenant_id and o.run_id = ${alias}.id)
    and not exists (select 1 from mcp_invocation_audits m where m.tenant_id = ${alias}.tenant_id and m.run_id = ${alias}.id)`
}

/** SQL 片段：别名为 `run` 的 Run 是被重启中断（当前 Attempt `SERVICE_RESTARTED`）或没来得及创建 Attempt。 */
export function interruptedByRestartSql(run: string): string {
  return `${run}.status = 'failed'
    and (${run}.current_attempt_id is null or exists (
      select 1 from run_attempts ra where ra.tenant_id = ${run}.tenant_id and ra.id = ${run}.current_attempt_id
         and ra.error_code = 'SERVICE_RESTARTED'))`
}
