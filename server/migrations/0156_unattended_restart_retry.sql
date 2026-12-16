-- 失败分层与无人值守重试（2026-12-04）：服务重启中断、或受理后未开始就中断的定时执行，
-- 在重启后自动重试一次。重试是一次新的触发（新执行记录、新 Session/Run、新 Attempt），
-- 不在原 Run 上续跑；`retry_of_execution_id` 指向被重试的执行，唯一索引保证每次执行最多重试一次，
-- 重试本身（kind = 'retry'）不再被重试。

alter table automation_executions drop constraint automation_executions_kind_check;
alter table automation_executions add constraint automation_executions_kind_check
  check (kind in ('scheduled', 'manual', 'missed', 'retry'));
alter table automation_executions drop constraint automation_executions_check;
alter table automation_executions add constraint automation_executions_check check (
  (kind = 'missed' and missed_from_utc is not null and missed_to_utc is not null)
  or (kind in ('scheduled', 'manual', 'retry') and planned_slot_utc is not null)
);
alter table automation_executions add column retry_of_execution_id text;
alter table automation_executions add constraint automation_executions_retry_of_fk
  foreign key (tenant_id, retry_of_execution_id) references automation_executions(tenant_id, id);
alter table automation_executions add constraint automation_executions_retry_shape
  check ((kind = 'retry') = (retry_of_execution_id is not null));
create unique index automation_executions_retry_once
  on automation_executions (tenant_id, retry_of_execution_id) where retry_of_execution_id is not null;

alter table agent_routine_executions drop constraint agent_routine_executions_kind_check;
alter table agent_routine_executions add constraint agent_routine_executions_kind_check
  check (kind in ('scheduled', 'manual', 'event', 'missed', 'retry'));
alter table agent_routine_executions drop constraint agent_routine_executions_check1;
alter table agent_routine_executions add constraint agent_routine_executions_check1 check (
  (kind = 'missed' and missed_from_utc is not null and missed_to_utc is not null)
  or (kind in ('scheduled', 'manual', 'event', 'retry') and planned_slot_utc is not null)
);
alter table agent_routine_executions add column retry_of_execution_id text;
alter table agent_routine_executions add constraint agent_routine_executions_retry_of_fk
  foreign key (tenant_id, retry_of_execution_id) references agent_routine_executions(tenant_id, id);
alter table agent_routine_executions add constraint agent_routine_executions_retry_shape
  check ((kind = 'retry') = (retry_of_execution_id is not null));
create unique index agent_routine_executions_retry_once
  on agent_routine_executions (tenant_id, retry_of_execution_id) where retry_of_execution_id is not null;
