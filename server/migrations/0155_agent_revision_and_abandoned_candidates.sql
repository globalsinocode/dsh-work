-- Agent 管理去冗余（重构后续）：
-- 1. agents.revision：Agent 修改的乐观并发修订号。取代按整行内容（含负责人姓名、部门）计算的 sha256 指纹，
--    负责人改名或换部门不再让正在编辑的管理员遇到冲突；改动 Agent 定义、生命周期或加入开关的操作都把它加一（岗位权限有自己的修订号，不计入）。
-- 2. agents 上的名称、说明、欢迎语只是当前版本的展示副本：以前保存草稿会把草稿内容写进来，
--    在发布前就出现在员工端。改为只在发布、回滚时更新，这里按当前版本重新同步一次历史数据。
-- 3. 废弃的候选版本可以停用：候选版本内容仍不可变，但允许状态从 candidate 转为 disabled
--    （放弃草稿、开始验证或发布另一个版本时，被丢下的候选版本不再永远停在“候选”）。
--    停用的版本（被丢下的候选版本、被引用而不能删除的放弃草稿）同样不可再修改。

alter table agents add column revision integer not null default 1;

create or replace function prevent_frozen_agent_version_update() returns trigger language plpgsql as $$
begin
  if old.status = 'published' then
    raise exception 'published versions are immutable';
  end if;
  if old.status = 'disabled' then
    raise exception 'disabled versions are immutable';
  end if;
  if old.status = 'candidate' then
    if tg_op = 'DELETE' then
      raise exception 'candidate versions are immutable';
    end if;
    if new.status not in ('candidate', 'published', 'disabled')
       or (to_jsonb(new) - array['status', 'published_at', 'published_by'])
          is distinct from (to_jsonb(old) - array['status', 'published_at', 'published_by']) then
      raise exception 'candidate versions are immutable';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

-- 历史上已被更新草稿取代、不再是任何 Agent 工作版本的候选版本，一并停用。
update agent_versions av
   set status = 'disabled'
 where av.status = 'candidate'
   and not exists (
     select 1 from agents a
      where a.tenant_id = av.tenant_id and a.id = av.agent_id and a.draft_version_id = av.id
   )
   and not exists (
     select 1 from agent_validations v
      where v.tenant_id = av.tenant_id and v.agent_version_id = av.id and v.status in ('running', 'completed')
   );

-- 已发布 Agent 的展示副本按当前版本重新同步（修正历史上保存草稿时提前写入的草稿名称与说明）。
update agents a
   set name = av.agent_spec #>> '{metadata,name}',
       description = av.agent_spec #>> '{metadata,description}',
       welcome_message = coalesce(av.agent_spec #>> '{catalog,welcomeMessage}', '')
  from agent_versions av
 where av.tenant_id = a.tenant_id and av.id = a.active_version_id
   and (a.name is distinct from av.agent_spec #>> '{metadata,name}'
     or a.description is distinct from av.agent_spec #>> '{metadata,description}'
     or a.welcome_message is distinct from coalesce(av.agent_spec #>> '{catalog,welcomeMessage}', ''));
