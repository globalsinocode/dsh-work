-- 功能规则第 2.5 节：平台托管语音转写配置（OpenAI 兼容 ASR）。
--
-- 每租户至多一条；API Key 只存 credential_refs 引用与末四位提示，明文只经凭据主密钥加密保存。
-- 音频、转写正文、文件名不进入本表；上游留存策略只记录管理员确认的披露，不代表平台零留存。
-- 上传尝试/分钟账本与活动槽的事实表在接入限流时按同一编号追加。

create table if not exists speech_transcription_settings (
  tenant_id text primary key references tenants(id),
  display_name text not null default '',
  base_url text not null,
  model text not null,
  credential_ref_id text,
  credential_hint text,
  status text not null default 'disabled' check (status in ('enabled', 'disabled')),
  approved_host text,
  data_region text,
  retention_policy text,
  training_use text,
  approval_ref text,
  last_check_at timestamptz,
  last_check_ok boolean,
  last_check_reason text,
  updated_by text,
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, credential_ref_id) references credential_refs(tenant_id, id),
  foreign key (tenant_id, updated_by) references users(tenant_id, id)
);
