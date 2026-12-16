-- 机器检查全部通过的验证案例自动判为通过（判定人为空，表示系统判定）。
-- 本迁移补判上线前已运行结束、仍在进行中的验证里尚未判定的此类案例，与新逻辑保持一致。
update agent_validation_cases c
   set verdict = 'passed', verdict_note = '机器检查全部通过，自动判定', verdict_by = null, verdict_at = now()
  from agent_validations v
 where v.tenant_id = c.tenant_id and v.id = c.validation_id
   and v.status in ('running', 'completed')
   and c.status = 'succeeded' and c.verdict is null
   and c.checks @> '{"runRecorded": true, "executionSucceeded": true, "outputNonEmpty": true}'::jsonb;
