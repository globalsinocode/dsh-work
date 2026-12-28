import { readFile, rename, rm, writeFile } from 'node:fs/promises'

import { createDatabase } from './database.ts'

/**
 * 发版前排空（scripts/deploy/release-drain.sh 调用）：停止领取新任务，等执行中的任务跑完再停服务。
 *
 *   begin MARKER   把正在接任务的 Runtime 改为 draining；管理员设的 draining / disabled 不动
 *   running        输出仍在执行的 Attempt 数，加上还在准备（如检索知识库）、重启后无法接着派发的员工消息
 *   resume MARKER  把 begin 改过、且仍是 draining 的改回 accepting，成功后删除标记；期间管理员改过调度状态的不动
 *
 * 标记先于数据库写入：中途被强制结束时，下一次发版或服务启动据此恢复。
 */
const [command, marker] = process.argv.slice(2)
const databaseUrl = process.env.DSH_WORK_DATABASE_URL
if (!databaseUrl) throw new Error('DSH_WORK_DATABASE_URL 未配置')

// 恢复途中不接受中断：连按 Ctrl-C 也要把调度交还。
if (command === 'resume') for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => undefined)

// 数据库不回应时不能拖住发版或服务启动。
setTimeout(() => {
  console.error('runtime drain: database did not respond in time')
  process.exit(1)
}, 15_000).unref()

const database = createDatabase({ url: databaseUrl, maxConnections: 1, statementTimeoutMs: 10_000, lockTimeoutMs: 5_000 })
try {
  if (command === 'begin' && marker) {
    const accepting = await database<{ id: string; since: string }[]>`
      select id, clock_timestamp()::text as since from runtimes where scheduling_status = 'accepting'
    `
    const ids = accepting.map(runtime => runtime.id)
    if (ids.length > 0) {
      await writeFile(`${marker}.new`, `${[accepting[0]!.since, ...ids].join('\n')}\n`, { mode: 0o600 })
      await rename(`${marker}.new`, marker)
      await database`update runtimes set scheduling_status = 'draining' where id = any(${ids}) and scheduling_status = 'accepting'`
    }
  } else if (command === 'running') {
    const [row] = await database<{ count: number }[]>`
      select (select count(*) from run_attempts where status in ('running', 'cancel_requested'))::integer
           + (select count(*) from runs r join tasks t on t.tenant_id = r.tenant_id and t.id = r.task_id
               where t.source_type = 'session' and r.session_id is not null and r.status = 'queued' and r.current_attempt_id is null
                 -- 群聊提问重启后接着派发，不用等。
                 and r.question_agent_member_id is null
                 and r.created_at > now() - interval '10 minutes')::integer as count
    `
    console.log(row?.count ?? 0)
  } else if (command === 'resume' && marker) {
    const [since = '', ...ids] = (await readFile(marker, 'utf8')).split('\n').filter(Boolean)
    // 审计说明以调度状态开头，表示管理员明确设过它（postgres-operations-service.ts）。
    await database`
      update runtimes r set scheduling_status = 'accepting'
       where r.id = any(${ids}) and r.scheduling_status = 'draining'
         and not exists (
           select 1 from audit_events e
            where e.tenant_id = r.tenant_id and e.action = 'runtime.configuration.update' and e.object_id = r.id
              and e.occurred_at > ${since}::text::timestamptz
              and split_part(e.safe_context->>'detail', ' ', 1) in ('accepting', 'draining', 'disabled'))
    `
    await rm(marker, { force: true })
  } else {
    throw new Error('Usage: runtime-drain.js begin MARKER | running | resume MARKER')
  }
} finally {
  await database.end({ timeout: 2 })
}
