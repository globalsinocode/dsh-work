-- ASR 策略门禁：记录供应商子处理方披露与可验证 zero-retention 证据。
alter table speech_transcription_settings
  add column if not exists subprocessors text,
  add column if not exists zero_retention_verified boolean not null default false;
