-- Manual read-only 24-hour report. Run against the intended database with psql -X -f.
-- Legacy attempts without diagnostic fields remain unknown, never counted as zero hits.
begin read only;
with samples as (
  select manifest->>'knowledge_status' as state,
         manifest->>'knowledge_degraded_reason' as reason,
         (manifest->>'knowledge_hits')::bigint as raw_hits,
         (manifest->>'knowledge_top_score')::double precision as top_score,
         jsonb_array_length(coalesce(manifest->'knowledge_context', '[]'::jsonb)) as injected
    from run_attempts
   where tenant_id = 'tenant-dsh-work' and created_at >= now() - interval '24 hours'
     and manifest->>'knowledge_status' in ('ok', 'unavailable')
)
select count(*) as selected_attempts,
       count(*) filter (where state='unavailable') as unavailable_attempts,
       count(*) filter (where state='ok' and raw_hits is null) as legacy_unknown_attempts,
       count(*) filter (where raw_hits is not null) as observed_searches,
       count(*) filter (where raw_hits=0) as zero_hit_searches,
       count(*) filter (where raw_hits is not null and injected=0) as zero_injection_searches,
       round(count(*) filter (where raw_hits=0)::numeric / nullif(count(*) filter (where raw_hits is not null),0),4) as zero_hit_rate,
       round(count(*) filter (where state='unavailable')::numeric / nullif(count(*),0),4) as unavailable_rate,
       avg(top_score) as mean_top_score,
       count(*) filter (where reason='below_threshold') as below_threshold_searches
  from samples;
commit;
