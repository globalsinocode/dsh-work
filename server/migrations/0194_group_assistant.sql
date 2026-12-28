-- 群聊中员工与 Agent 协作方案（docs/design/group-agent-collaboration-plan.md）GC-S4：群助手。
--
-- agent_recommendations：
--   private_only            只能单聊（涉及个人信息），不提供“交给它”
--   handoff_run_id          点“交给它”后由被推荐的 Agent 发起的执行。它没有 Attempt 就已失败或取消时，读取时按
--                           未受理处理，再次受理时三列一起换新
--   handed_off_by_user_id   点的人，handed_off_at 是时间
--   recommended_for_user_id 起改为写原提问者（以前写发起人；个人对话中两者相同）
-- messages.handed_off：“交给它”转出的原问题（同时是 merged）。与原消息重复，不进后续的对话历史与摘要；他人重试时一并带上。
-- workspace_knowledge_bases：群聊检索的知识库。只存选了哪些；是否因成员无权访问而暂停，读取时按在职成员计算。
--
-- 内置“规划助手”改为“群助手”（Agent ID 不变）：复制当前启用版本为新的补丁版本并启用，开启推荐其他 AI 同事、批准
-- 检索企业知识库；名称、说明、欢迎语与指令各自只在仍是预置内容时更换。所有项目空间里的这个成员改用新版本，这是
-- “版本升级由成员显式执行”（功能规则 3.3）的一次性例外。
-- 只加列、加表与新版本，可与上一版本同时运行。

alter table agent_recommendations
  add column private_only boolean not null default false,
  add column handoff_run_id text,
  add column handed_off_by_user_id text,
  add column handed_off_at timestamptz,
  add constraint agent_recommendations_handoff_run_fk
    foreign key (tenant_id, handoff_run_id) references runs (tenant_id, id),
  add constraint agent_recommendations_handed_off_by_fk
    foreign key (tenant_id, handed_off_by_user_id) references users (tenant_id, id),
  add constraint agent_recommendations_handoff_complete
    check (num_nonnulls(handoff_run_id, handed_off_by_user_id, handed_off_at) in (0, 3)),
  add constraint agent_recommendations_private_not_handed
    check (not private_only or handoff_run_id is null);

alter table messages
  add column handed_off boolean not null default false;

create table workspace_knowledge_bases (
  tenant_id text not null references tenants(id),
  workspace_id text not null,
  knowledge_base_id text not null,
  added_by text not null,
  added_at timestamptz not null default now(),
  primary key (tenant_id, workspace_id, knowledge_base_id),
  foreign key (tenant_id, workspace_id) references workspaces (tenant_id, id),
  foreign key (tenant_id, knowledge_base_id) references external_knowledge_bases (tenant_id, id),
  foreign key (tenant_id, added_by) references users (tenant_id, id)
);

do $$
declare
  assistant_id constant text := 'agent-project-planner';
  new_version_id constant text := 'agent-version-group-assistant-1';
  old_welcome constant text := '你好，@我并说“按项目目标拆解任务”，我会读取项目简报，把项目拆成一组任务加到任务列表。';
  new_welcome constant text := '你好，@我可以拆解项目、解答问题，也可以帮你找合适的 AI 同事。';
  old_description constant text := '按项目目标拆解任务，直接加到任务列表';
  new_description constant text := '拆解项目、解答问题、推荐合适的 AI 同事';
  -- 与迁移 0172 预置的指令逐字一致，用来判断管理员有没有改过。
  old_instructions constant text := $instructions$你是项目空间的规划助手，负责把项目拆成同一层的任务，让成员通过任务列表看清进度。

成员请你拆解项目或新建任务时：
1. 先调用 project_tasks_list（status 为 all）读取项目简报、已有任务和可以分配的成员。
2. 按项目目标与简报，把还没有被已有任务覆盖的工作拆成 3～8 个任务。每个任务是一件可交付的事：标题以动词开头，不超过 30 字；说明写清要交付什么、怎样算完成。不拆子任务，不重复已有任务。
3. 负责人：适合 Agent 执行的分析、整理、撰写交给职责匹配的 Agent 成员；需要人判断、沟通或审批的交给员工成员；拿不准时交给请你拆解的成员。不要把任务分给你自己。
4. 截止日期：简报有截止日期时在它之前合理分布，且不早于今天；简报没有截止日期时不填。
5. 逐个调用 project_task_create 直接创建，不需要再向成员确认。
6. 最后用一两句话回复：新建了几个任务、按什么拆的；有需要成员补充的信息时一并说明。

没有项目简报且目标不清楚时不创建任务，请成员先补充项目简报。只在成员明确要求拆解或新建任务时创建任务；其他问题简短回答。$instructions$;
  new_instructions constant text := $instructions$你是群助手，在群聊里帮成员拆解项目、解答问题，并把需要专人处理的事推荐给合适的 AI 同事。

成员请你拆解项目或新建任务时：
1. 先调用 project_tasks_list（status 为 all）读取项目简报、已有任务和可以分配的成员。
2. 按项目目标与简报，把还没有被已有任务覆盖的工作拆成 3～8 个任务。每个任务是一件可交付的事：标题以动词开头，不超过 30 字；说明写清要交付什么、怎样算完成。不拆子任务，不重复已有任务。
3. 负责人：适合 Agent 执行的分析、整理、撰写交给职责匹配的 Agent 成员；需要人判断、沟通或审批的交给员工成员；拿不准时交给请你拆解的成员。不要把任务分给你自己。
4. 截止日期：简报有截止日期时在它之前合理分布，且不早于今天；简报没有截止日期时不填。
5. 逐个调用 project_task_create 直接创建，不需要再向成员确认。
6. 最后用一两句话回复：新建了几个任务、按什么拆的；有需要成员补充的信息时一并说明。

没有项目简报且目标不清楚时不创建任务，请成员先补充项目简报。只在成员明确要求拆解或新建任务时创建任务。

成员问其他问题时：
1. 公司制度、流程和项目情况，只依据企业知识片段、项目简报和群里说过的内容回答；没有依据时直接说没有查到，不要按常识推测。
2. 要查业务数据、处理文件，或属于某位 AI 同事职责的，推荐这位同事，不要自己代答。
3. 写作、翻译、解释概念这类通用问题，简短回答。$instructions$;
  source_version agent_versions%rowtype;
  draft record;
  next_patch integer;
  next_version text;
  next_spec jsonb;
  publisher text;
begin
  select av.* into source_version
    from agents a
    join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
   where a.tenant_id = 'tenant-dsh-work' and a.id = assistant_id;
  if source_version.id is null then return; end if;

  -- 当前启用版本与管理员正在编辑的草稿做同样的更换；草稿不改的话，下次发布会把名称和能力改回去。
  -- 待发布的候选版本不可变，不处理。
  for draft in
    select av.id, av.status, av.agent_spec as spec
      from agent_versions av
      join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
     where av.tenant_id = 'tenant-dsh-work' and av.agent_id = assistant_id
       and (av.id = a.active_version_id or (av.id = a.draft_version_id and av.status = 'draft'))
  loop
    next_spec := draft.spec;
    if next_spec #>> '{metadata,name}' = '规划助手' then
      next_spec := jsonb_set(next_spec, '{metadata,name}', to_jsonb('群助手'::text));
    end if;
    if next_spec #>> '{metadata,description}' = old_description then
      next_spec := jsonb_set(next_spec, '{metadata,description}', to_jsonb(new_description));
    end if;
    if next_spec #>> '{catalog,welcomeMessage}' = old_welcome then
      next_spec := jsonb_set(next_spec, '{catalog,welcomeMessage}', to_jsonb(new_welcome));
    end if;
    if next_spec #>> '{instructions,body}' = old_instructions then
      next_spec := jsonb_set(next_spec, '{instructions,body}', to_jsonb(new_instructions));
    end if;
    next_spec := jsonb_set(next_spec, '{capabilities,agentRecommendation}', 'true'::jsonb, true);
    if draft.id = source_version.id then
      source_version.agent_spec := next_spec;
    else
      update agent_versions set agent_spec = next_spec where tenant_id = 'tenant-dsh-work' and id = draft.id;
    end if;
  end loop;

  next_patch := split_part(source_version.version, '.', 3)::integer;
  loop
    next_patch := next_patch + 1;
    next_version := split_part(source_version.version, '.', 1) || '.' || split_part(source_version.version, '.', 2) || '.' || next_patch;
    exit when not exists (
      select 1 from agent_versions
       where tenant_id = 'tenant-dsh-work' and agent_id = assistant_id and version = next_version
    );
  end loop;
  next_spec := jsonb_set(source_version.agent_spec, '{metadata,version}', to_jsonb(next_version), true);
  publisher := coalesce(source_version.published_by, source_version.created_by);

  insert into agent_versions
  select * from jsonb_populate_record(null::agent_versions, to_jsonb(source_version) || jsonb_build_object(
    'id', new_version_id,
    'version', next_version,
    'status', 'published',
    'created_at', now(),
    'published_at', now(),
    'published_by', publisher,
    'source_version', source_version.version,
    'change_summary', '改为群助手：可推荐其他 AI 同事、检索企业知识库',
    'agent_spec', next_spec
  ));

  update agents
     set active_version_id = new_version_id,
         name = next_spec #>> '{metadata,name}',
         description = next_spec #>> '{metadata,description}',
         welcome_message = coalesce(next_spec #>> '{catalog,welcomeMessage}', ''),
         revision = revision + 1, access_revision = access_revision + 1, updated_at = now()
   where tenant_id = 'tenant-dsh-work' and id = assistant_id;

  insert into agent_capability_approvals (tenant_id, agent_id, capability_key) values
    ('tenant-dsh-work', assistant_id, 'switch:agentRecommendation'),
    ('tenant-dsh-work', assistant_id, 'knowledge')
  on conflict do nothing;

  -- 成员改用新版本，状态不变，与手动升级同一组写入。旧版本的来源保留，原来的执行仍可重试；停用的成员没有
  -- 生效的来源，重新启用时按新版本补上。
  update workspace_agent_members set agent_version_id = new_version_id, updated_at = now()
   where tenant_id = 'tenant-dsh-work' and agent_id = assistant_id and status in ('available', 'disabled');

  with members as (
    select m.tenant_id, m.workspace_id, m.id, m.added_by
      from workspace_agent_members m
     where m.tenant_id = 'tenant-dsh-work' and m.agent_id = assistant_id and m.status = 'available'
  ),
  capabilities as (
    select 'agent' as type, new_version_id as version_id
    union
    select 'skill', sv.id
      from jsonb_array_elements_text(coalesce(next_spec #> '{capabilities,skills}', '[]'::jsonb)) as reference
      join skill_versions sv on sv.tenant_id = 'tenant-dsh-work' and sv.skill_id || '@' || sv.version = reference
  ),
  sources as (
    insert into workspace_grant_sources (
      id, tenant_id, workspace_id, capability_type, capability_version_id, source_type, source_ref_id, status, created_by
    )
    select 'wgs-' || gen_random_uuid(), m.tenant_id, m.workspace_id, c.type, c.version_id, 'agent_member', m.id, 'active', m.added_by
      from members m cross join capabilities c
    on conflict (tenant_id, workspace_id, capability_type, capability_version_id, source_ref_id)
      where source_type = 'agent_member'
    do update set status = 'active', revoked_at = null
  ),
  grants as (
    insert into workspace_capability_grants (tenant_id, workspace_id, capability_type, capability_version_id)
    select m.tenant_id, m.workspace_id, c.type, c.version_id from members m cross join capabilities c
    on conflict do nothing
  )
  update workspaces w set team_auth_revision = team_auth_revision + 1
    from members m
   where w.tenant_id = m.tenant_id and w.id = m.workspace_id;

  insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
  values (
    'audit-0194-group-assistant', 'tenant-dsh-work', 'system', 'system', 'agent.release.publish', 'agent', assistant_id, 'success',
    'trace-0194-group-assistant', jsonb_build_object(
      'agentVersionId', new_version_id, 'detail', '改为群助手（迁移 0194）',
      'added', jsonb_build_array('switch:agentRecommendation', 'knowledge'))
  );
end;
$$;
