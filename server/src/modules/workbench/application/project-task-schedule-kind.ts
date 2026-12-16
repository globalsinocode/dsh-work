/**
 * TK-S3：任务的执行规则是否为“手动”。没有存执行规则（schedule 为空）按手动处理，
 * 装配 project_task_mark_done、登记完成与执行收尾三处共用这一判断。
 * （project_tasks_schedule_shape 约束要求 Agent 任务必有执行规则，为空只可能出现在员工任务或约束之外的写入路径。）
 */
export function isManualSchedule(schedule: { kind?: unknown } | null | undefined): boolean {
  return (schedule?.kind ?? 'manual') === 'manual'
}
