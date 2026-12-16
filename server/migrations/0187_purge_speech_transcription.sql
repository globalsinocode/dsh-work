-- 下游：2026-12-16 同步上游后，原“语音转写”（OpenAI 兼容 ASR，迁移 0145/0147/0148）已由上游流式语音输入
-- （0182 speech_settings）取代，代码已删除。表保留作为已执行迁移的历史，这里清空数据：
-- 尝试记录与槽位含员工 id 与 IP 摘要，删除代码后不再有定时清理；旧 API Key 也没有页面可以移除。
delete from speech_transcription_slots;
delete from speech_transcription_attempts;

with removed as (
  delete from speech_transcription_settings
  returning tenant_id, credential_ref_id
)
-- credential_secrets 随 credential_refs 级联删除（0054 on delete cascade）。
delete from credential_refs r
 using removed
 where r.tenant_id = removed.tenant_id
   and r.id = removed.credential_ref_id;
