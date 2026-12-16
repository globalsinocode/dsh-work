-- Agent 配置重构第 1 项阶段二（PR6）：服务端改为只从 agent_spec 读取版本定义。
-- 切换前，运行时的能力开关、限额与目录信息读取的是扁平列，指令正文读取的是 agent_spec。
-- 为保证切换后行为不变，这里把 agent_spec 中除指令正文以外的字段按扁平列对齐：
--   metadata.name / description、catalog、capabilities（skills、webSearch、projectTasks，
--   以及只在开启时写入的 agentRecommendation / skillCreation / webFetch）、limits。
-- 指令正文（instructions / workProcedures）保持 agent_spec 原值，因为运行时一直读取的就是它；
-- 反过来把 system_prompt 列改为 instructions.body，使扁平列全部与定义一致（之后扁平列只由定义派生）。
-- 正常写入路径下两者本应一致，这里只修正不一致的行；与 0097、0152 相同，临时停用已发布版本保护触发器。

alter table agent_versions disable trigger agent_versions_immutable;

with aligned as (
  select av.id,
         av.agent_spec
           || jsonb_build_object(
                'metadata', (av.agent_spec -> 'metadata')
                  || jsonb_build_object('name', av.name, 'description', av.description),
                'catalog', jsonb_build_object('welcomeMessage', av.welcome_message, 'examplePrompts', av.example_prompts),
                'capabilities', ((av.agent_spec -> 'capabilities') - 'agentRecommendation' - 'skillCreation' - 'webFetch')
                  || jsonb_build_object(
                       'skills', av.skill_refs,
                       'webSearch', av.web_search_enabled,
                       'projectTasks', av.project_tasks_enabled)
                  || case when av.agent_recommendation_enabled then '{"agentRecommendation": true}'::jsonb else '{}'::jsonb end
                  || case when av.skill_creation_enabled then '{"skillCreation": true}'::jsonb else '{}'::jsonb end
                  || case when av.web_fetch_enabled then '{"webFetch": true}'::jsonb else '{}'::jsonb end,
                'limits', jsonb_build_object(
                  'timeoutSeconds', av.timeout_seconds, 'maxToolCalls', av.max_tool_calls,
                  'maxOutputBytes', av.max_output_bytes)) as spec
    from agent_versions av
)
update agent_versions av
   set agent_spec = aligned.spec,
       system_prompt = aligned.spec #>> '{instructions,body}'
  from aligned
 where av.id = aligned.id
   and (av.agent_spec is distinct from aligned.spec
        or av.system_prompt is distinct from aligned.spec #>> '{instructions,body}');

alter table agent_versions enable trigger agent_versions_immutable;
