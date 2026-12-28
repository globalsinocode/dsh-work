import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

/**
 * SQL 条件：`column` 指向的执行算已受理。群里的回答（GC-S3）与“交给它”（GC-S4）都只受理一次；执行没有 Attempt 就已
 * 失败或取消时（派发失败、受理后服务重启）按未受理处理，按钮恢复。
 */
export function runAcceptedSql(sql: DatabaseClient | DatabaseTransaction, alias: string, column: string) {
  const reference = sql(`${alias}.${column}`)
  return sql`(${reference} is not null and not exists (
    select 1 from runs accepted
     where accepted.tenant_id = ${sql(`${alias}.tenant_id`)} and accepted.id = ${reference}
       and accepted.current_attempt_id is null and accepted.status in ('failed', 'cancelled')
  ))`
}
