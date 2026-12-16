-- 员工端流式语音输入（docs/design/voice-input-plan.md）PR 1：语音识别连接设置与用量记录。
--
-- speech_settings 每个租户一行：总开关、服务商、识别模型、上游地址与加密 API Key 的引用。
-- API Key 存在 credential_secrets（DSH_CREDENTIAL_MASTER_KEY 加密）；credential_ref_id 为空表示仍使用部署配置
-- （DSH_WORK_SPEECH_*）提供的初始 Key，此时地址跟随部署配置，部署配置的 Key 不入库。
-- 识别模型在应用层按固定列表校验，新增模型不需要迁移。
--
-- speech_sessions 每次语音会话一行，只记时长与结束原因，不存音频或识别文字；
-- 按平台配置 speech_sessions.retention_days 每天清理。只加表与索引，可与上一版本同时运行。

create table speech_settings (
  tenant_id text primary key references tenants(id),
  enabled boolean not null default true,
  provider text not null default 'dashscope' check (provider = 'dashscope'),
  model text not null default 'paraformer-realtime-v2' check (char_length(model) between 1 and 64),
  ws_url text not null check (char_length(ws_url) between 1 and 512),
  credential_ref_id text,
  credential_hint text,
  updated_by text not null,
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, credential_ref_id) references credential_refs(tenant_id, id)
);

create table speech_sessions (
  id text primary key,
  tenant_id text not null references tenants(id),
  user_id text not null,
  provider text not null,
  model text not null,
  audio_seconds numeric(7, 1) not null default 0 check (audio_seconds >= 0),
  outcome text not null check (outcome in ('completed', 'canceled', 'error')),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users(tenant_id, id) on delete cascade
);

create index speech_sessions_by_created on speech_sessions (tenant_id, created_at);
