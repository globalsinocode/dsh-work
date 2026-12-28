-- Agent 指定模型（docs/development/feature-rules.md 第 1 节）。
-- agents.provider_model_id：该 Agent 的员工侧运行使用的模型；空表示跟随平台默认路由，存量 Agent 均为空。
-- 属于 Agent 而非版本：修改后对新运行立即生效。外键保证被 Agent 使用的模型不能删除。
-- 只加可空列与索引，可与上一版本同时运行；回退到旧版本后该列不被读取，所有 Agent 按默认路由运行。
alter table agents
  add column provider_model_id text,
  add constraint agents_provider_model_fk
    foreign key (tenant_id, provider_model_id) references provider_models (tenant_id, id);

create index agents_provider_model on agents (tenant_id, provider_model_id) where provider_model_id is not null;
