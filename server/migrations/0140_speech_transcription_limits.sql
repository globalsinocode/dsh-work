-- 功能规则第 2.5 节：语音转写上传尝试、分钟账本与活动槽。
--
-- 只记录次数、字节数、音频秒数、状态与稳定错误码；不保存音频、转写正文、文件名或上游正文。
-- ip_key 是客户端地址的不可逆摘要，不保存原始 IP。

create table if not exists speech_transcription_attempts (
  id text primary key,
  tenant_id text not null references tenants(id),
  user_id text not null,
  ip_key text not null,
  bytes integer not null check (bytes >= 0),
  seconds integer check (seconds is null or seconds between 0 and 60),
  status text not null check (status in ('pending', 'succeeded', 'failed')),
  error_code text,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

create index if not exists speech_transcription_attempts_user_idx
  on speech_transcription_attempts (tenant_id, user_id, created_at desc);
create index if not exists speech_transcription_attempts_ip_idx
  on speech_transcription_attempts (tenant_id, ip_key, created_at desc);

create table if not exists speech_transcription_slots (
  tenant_id text not null references tenants(id),
  user_id text not null,
  attempt_id text,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id),
  foreign key (tenant_id, user_id) references users(tenant_id, id),
  foreign key (tenant_id, attempt_id) references speech_transcription_attempts(tenant_id, id)
);

comment on table speech_transcription_attempts is
  'Speech upload attempts. Audio and transcript text are never stored in this table.';
