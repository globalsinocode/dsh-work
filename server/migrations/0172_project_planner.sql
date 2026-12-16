-- 项目空间改进第 4 步（2026-12，方案第 14.4 节）：内置“规划助手”。
-- 拆解项目固定由它执行：成员在群聊 @规划助手，它读取项目简报与已有任务，经项目任务工具直接创建一组任务。
-- 1. 预置已发布的规划助手（与 0003 预置 dsh-work 助手同一做法）：开启项目任务管理，全体员工可见；
--    不进入员工的 AI 同事目录（代码按 ID 排除），只作为项目空间的 Agent 成员。
-- 2. 现有未归档的项目空间补加规划助手成员（新空间由创建流程自动加入）；不写“添加了 Agent”动态。
-- 只在预置租户与 dsh-work 助手都存在时执行，规划助手已存在则跳过。

do $$
declare
  owner_id text;
  planner_version_id constant text := 'agent-version-project-planner-1';
  instructions constant text := $instructions$你是项目空间的规划助手，负责把项目拆成同一层的任务，让成员通过任务列表看清进度。

成员请你拆解项目或新建任务时：
1. 先调用 project_tasks_list（status 为 all）读取项目简报、已有任务和可以分配的成员。
2. 按项目目标与简报，把还没有被已有任务覆盖的工作拆成 3～8 个任务。每个任务是一件可交付的事：标题以动词开头，不超过 30 字；说明写清要交付什么、怎样算完成。不拆子任务，不重复已有任务。
3. 负责人：适合 Agent 执行的分析、整理、撰写交给职责匹配的 Agent 成员；需要人判断、沟通或审批的交给员工成员；拿不准时交给请你拆解的成员。不要把任务分给你自己。
4. 截止日期：简报有截止日期时在它之前合理分布，且不早于今天；简报没有截止日期时不填。
5. 逐个调用 project_task_create 直接创建，不需要再向成员确认。
6. 最后用一两句话回复：新建了几个任务、按什么拆的；有需要成员补充的信息时一并说明。

没有项目简报且目标不清楚时不创建任务，请成员先补充项目简报。只在成员明确要求拆解或新建任务时创建任务；其他问题简短回答。$instructions$;
begin
  select a.owner_user_id into owner_id
    from agents a
   where a.tenant_id = 'tenant-dsh-work' and a.id = 'agent-dsh-work-assistant';
  if owner_id is null then return; end if;
  if exists (select 1 from agents where tenant_id = 'tenant-dsh-work' and id = 'agent-project-planner') then return; end if;

  insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
  values (
    'agent-project-planner', 'tenant-dsh-work', '规划助手',
    '按项目目标拆解任务，直接加到任务列表',
    '你好，@我并说“按项目目标拆解任务”，我会读取项目简报，把项目拆成一组任务加到任务列表。',
    owner_id, owner_id, 'published'
  );

  insert into agent_versions (
    id, tenant_id, agent_id, version, status, published_at, created_by, published_by,
    change_summary, agent_spec, mcp_scope
  ) values (
    planner_version_id, 'tenant-dsh-work', 'agent-project-planner', '1.0.0', 'published', now(), owner_id, owner_id,
    '平台内置的规划助手',
    jsonb_build_object(
      'apiVersion', 'dsh-work.ai/v2',
      'metadata', jsonb_build_object(
        'id', 'agent-project-planner', 'name', '规划助手', 'version', '1.0.0',
        'description', '按项目目标拆解任务，直接加到任务列表'),
      'instructions', jsonb_build_object('path', 'SOUL.md', 'body', instructions),
      'catalog', jsonb_build_object(
        'welcomeMessage', '你好，@我并说“按项目目标拆解任务”，我会读取项目简报，把项目拆成一组任务加到任务列表。',
        'examplePrompts', jsonb_build_array('按项目目标拆解任务，直接加到任务列表')),
      'capabilities', jsonb_build_object(
        'skills', '[]'::jsonb, 'webSearch', false, 'projectTasks', true, 'agentRecommendation', false),
      'context', jsonb_build_object('conversationHistory', 'recent'),
      'input', jsonb_build_object('type', 'text'),
      'output', jsonb_build_object('type', 'text'),
      'model', jsonb_build_object('requirements', '[]'::jsonb),
      'limits', jsonb_build_object('maxToolCalls', 30, 'maxOutputBytes', 65536, 'timeoutSeconds', 300),
      'evaluation', jsonb_build_object('cases', null),
      'workProcedures', null
    ),
    '{"mode": "none", "connectorIds": []}'::jsonb
  );

  update agents set active_version_id = planner_version_id
   where tenant_id = 'tenant-dsh-work' and id = 'agent-project-planner';

  insert into execution_principals (id, tenant_id, kind, agent_id)
  values ('principal-agent-agent-project-planner', 'tenant-dsh-work', 'agent', 'agent-project-planner')
  on conflict do nothing;

  insert into agent_capability_approvals (tenant_id, agent_id, capability_key)
  values ('tenant-dsh-work', 'agent-project-planner', 'switch:projectTasks')
  on conflict do nothing;

  insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id, include_descendants)
  values ('visibility-agent-project-planner-all', 'tenant-dsh-work', 'agent', 'agent-project-planner', 'all', null, true);

  -- 现有未归档项目空间补加规划助手（成员行、授权来源与能力授权，与加入 Agent 成员同一组写入）。
  insert into workspace_agent_members (id, tenant_id, workspace_id, agent_id, agent_version_id, status, added_by)
  select 'wam-planner-' || w.id, w.tenant_id, w.id, 'agent-project-planner', planner_version_id, 'available', w.created_by
    from workspaces w
   where w.tenant_id = 'tenant-dsh-work' and w.workspace_type = 'team' and w.status = 'active';

  insert into workspace_grant_sources (
    id, tenant_id, workspace_id, capability_type, capability_version_id, source_type, source_ref_id, status, created_by
  )
  select 'wgs-planner-' || m.workspace_id, m.tenant_id, m.workspace_id, 'agent', planner_version_id,
         'agent_member', m.id, 'active', m.added_by
    from workspace_agent_members m
   where m.tenant_id = 'tenant-dsh-work' and m.agent_id = 'agent-project-planner';

  insert into workspace_capability_grants (tenant_id, workspace_id, capability_type, capability_version_id)
  select m.tenant_id, m.workspace_id, 'agent', planner_version_id
    from workspace_agent_members m
   where m.tenant_id = 'tenant-dsh-work' and m.agent_id = 'agent-project-planner'
  on conflict do nothing;

  update workspaces w set team_auth_revision = team_auth_revision + 1
    from workspace_agent_members m
   where m.tenant_id = w.tenant_id and m.workspace_id = w.id and m.agent_id = 'agent-project-planner';
end;
$$;
