-- Additive R06 storage. An observation is one completed pre-run retrieval, including its fallback.
-- Platform knowledge base IDs are kept without foreign keys so deleting a base does not erase history.
create table knowledge_retrieval_observations (
  tenant_id text not null references tenants(id),
  attempt_id text not null,
  sequence_no bigint generated always as identity,
  observed_at timestamptz not null default clock_timestamp(),
  elapsed_ms integer not null check (elapsed_ms >= 0),
  outcome text not null check (outcome in ('ok', 'unavailable')),
  reason text,
  raw_hits integer check (raw_hits >= 0),
  top_score numeric,
  injected_documents integer not null check (injected_documents between 0 and 3),
  searched_base_ids text[] not null check (cardinality(searched_base_ids) between 1 and 20),
  matched_base_ids text[] not null check (matched_base_ids <@ searched_base_ids),
  injected_base_ids text[] not null check (injected_base_ids <@ searched_base_ids),
  unknown_base_attribution boolean not null,
  primary key (tenant_id, attempt_id),
  check ((outcome = 'ok') = (raw_hits is not null))
);
create index knowledge_retrieval_observations_recent
  on knowledge_retrieval_observations (tenant_id, sequence_no desc);
create index knowledge_retrieval_observations_by_time
  on knowledge_retrieval_observations (tenant_id, observed_at);

create table knowledge_retrieval_collection (
  tenant_id text primary key references tenants(id),
  started_at timestamptz not null default clock_timestamp(),
  last_processed_day date
);

create table knowledge_retrieval_daily (
  tenant_id text not null references tenants(id),
  report_day date not null,
  timezone text not null,
  complete boolean not null,
  attempts integer not null,
  unavailable integer not null,
  zero_hits integer not null,
  zero_injection integer not null,
  mean_top_score numeric,
  p95_ms integer,
  reasons jsonb not null,
  by_base jsonb not null,
  primary key (tenant_id, report_day)
);

create table knowledge_retrieval_alerts (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null references tenants(id),
  rule text not null check (rule in ('consecutive_unavailable', 'daily_zero_hits', 'base_no_hits')),
  base_id text not null default '',
  opened_at timestamptz not null default clock_timestamp(),
  opened_day date,
  resolved_at timestamptz,
  resolved_day date,
  check ((rule = 'base_no_hits') = (base_id <> ''))
);
create unique index knowledge_retrieval_alerts_active
  on knowledge_retrieval_alerts (tenant_id, rule, base_id) where resolved_at is null;
