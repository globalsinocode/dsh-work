-- Agent 配置重构第 1 项（agent_spec 成为唯一来源）阶段一：回填 0046 之前创建、
-- agent_spec 仍为 null 的版本行，之后 agent_spec 必填。
-- 回填规则与 agent-spec.ts 的 agentSpecFromConfiguration(配置, 版本, existing = null) 一致：
--   - 指令正文取 system_prompt，没有 AGENTS.md（workProcedures = null）
--   - 推荐、可创建 Skill、读取网页三个开关只在开启时写入（与“只在开启时写入”的约定一致）
--   - input/output/context/evaluation/model 取平台默认值
-- 已有 agent_spec 的行不变。一致性由 agent-spec-backfill-upgrade.integration.test.ts 对照 TS 结果校验。
-- 已发布与冻结版本受 agent_versions_immutable 保护：回填只把同一份定义换一种存法、不改变内容，
-- 与 0097 相同，在本迁移内临时停用该触发器。

alter table agent_versions disable trigger agent_versions_immutable;

update agent_versions av
   set agent_spec = jsonb_build_object(
     'apiVersion', 'dsh-work.ai/v2',
     'metadata', jsonb_build_object(
       'id', av.agent_id, 'name', av.name, 'version', av.version, 'description', av.description),
     'instructions', jsonb_build_object('path', 'SOUL.md', 'body', av.system_prompt),
     'workProcedures', null,
     'capabilities', jsonb_build_object(
         'skills', av.skill_refs,
         'webSearch', av.web_search_enabled,
         'projectTasks', av.project_tasks_enabled)
       || case when av.agent_recommendation_enabled then '{"agentRecommendation": true}'::jsonb else '{}'::jsonb end
       || case when av.skill_creation_enabled then '{"skillCreation": true}'::jsonb else '{}'::jsonb end
       || case when av.web_fetch_enabled then '{"webFetch": true}'::jsonb else '{}'::jsonb end,
     'input', '{"type": "text"}'::jsonb,
     'output', '{"type": "text"}'::jsonb,
     'context', '{"conversationHistory": "recent"}'::jsonb,
     'catalog', jsonb_build_object('welcomeMessage', av.welcome_message, 'examplePrompts', av.example_prompts),
     'limits', jsonb_build_object(
       'timeoutSeconds', av.timeout_seconds, 'maxToolCalls', av.max_tool_calls, 'maxOutputBytes', av.max_output_bytes),
     'evaluation', '{"cases": null}'::jsonb,
     'model', '{"requirements": []}'::jsonb)
 where av.agent_spec is null;

alter table agent_versions enable trigger agent_versions_immutable;

alter table agent_versions alter column agent_spec set not null;

comment on column agent_versions.agent_spec is
  '规范化 AgentSpec（apiVersion/metadata/instructions/capabilities/limits 等），草稿写入时展开默认值并固定；0152 起必填，旧行按扁平列回填';
