-- Additive activation evidence separates deterministic platform preactivation from model tool calls.
-- The legacy skill_runtime_activations table remains untouched for old binaries and historical readers.
create table skill_runtime_activation_events (
  id text primary key,
  tenant_id text not null,
  run_id text not null,
  attempt_id text not null,
  skill_id text not null,
  skill_version text not null,
  source text not null check (source in ('platform_preactivation', 'model_activation')),
  content_sha256 text not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, run_id) references runs (tenant_id, id),
  foreign key (tenant_id, attempt_id) references run_attempts (tenant_id, id)
);

-- A selected root is preactivated exactly once per Attempt; model calls remain append-only events.
create unique index skill_runtime_activation_events_platform_once
  on skill_runtime_activation_events (tenant_id, attempt_id, skill_id, skill_version, source)
  where source = 'platform_preactivation';
create index skill_runtime_activation_events_by_run
  on skill_runtime_activation_events (tenant_id, run_id, created_at);
