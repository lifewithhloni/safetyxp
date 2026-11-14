-- Migration 033: Cost qualification for AI usage records (Phase 8, Stage 2D.2).
-- Migration 032 records how a cost was obtained (cost_basis). It cannot record why a row is unpriced,
-- or that a calculated cost is only an upper bound: an unpriced estimate, an unpriced partial report
-- and an unknown model all look alike, and a rate-card cost computed without cached-read counts
-- looks exact.
--
-- After this migration, cost_qualifier (text, nullable, no default) records that:
--   * legacy_flat_rate rows: NULL (nothing more is known about them);
--   * rate_card rows: 'exact' (every input priced at its own rate) or 'upper_bound' (cached reads
--     were not reported, so all input was priced at the higher uncached rate);
--   * unpriced rows: the reason, one of 'unknown_model', 'invalid_usage', 'invalid_rate',
--     'missing_cached_rate', 'estimated_tokens' (a heuristic token estimate), 'incomplete_usage'
--     (some requests returned no usage: a lower bound), 'unsupported_cache_writes' (cache writes,
--     whose billing is not modelled) or 'missing_cache_write_data' (cache writes not reported).
-- A check constraint ties the qualifier to cost_basis. migration 032's constraints are unchanged.
--
-- Deployment order: migration 032, then this migration, then the Stage 2D.2 application code
-- (which writes cost_qualifier). This migration refuses to run once any non-legacy row exists (that
-- is, after Stage 2D code has written usage), rather than guessing those rows' qualifier.
--
-- Existing rows: legacy rows keep every value and get cost_qualifier NULL. No row is re-priced.
-- Unchanged: the table's RLS, policies, grants, indexes and foreign keys, and every other table.
-- Rollback: supabase/rollbacks/033_ai_usage_cost_qualifier.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-032 state, with no rows that need a qualifier.

do $$
begin
  if to_regclass('public.ai_usage_records') is null then
    raise exception 'migration_033_refused: public.ai_usage_records is missing';
  end if;

  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'cost_qualifier') then
    raise exception 'migration_033_refused: ai_usage_records.cost_qualifier already exists';
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint
      where conrelid = 'public.ai_usage_records'::regclass and conname = 'ai_usage_records_cost_matches_basis_check') then
    raise exception 'migration_033_refused: migration 032 is not applied';
  end if;

  if exists (select 1 from public.ai_usage_records where cost_basis <> 'legacy_flat_rate') then
    raise exception 'migration_033_refused: rate_card or unpriced rows exist; their qualifier cannot be reconstructed';
  end if;
end $$;

-- 1. The column (no default: every rate-card and unpriced row must state its qualifier).

alter table public.ai_usage_records
  add column cost_qualifier text;

-- 2. The qualifier must match the cost basis. "is not null" is explicit: a CHECK passes when its
--    expression is NULL, and "NULL in (...)" is NULL, not false.

alter table public.ai_usage_records
  add constraint ai_usage_records_cost_qualifier_check
    check (
      (cost_basis = 'legacy_flat_rate' and cost_qualifier is null)
      or (cost_basis = 'rate_card' and cost_qualifier is not null and cost_qualifier in ('exact', 'upper_bound'))
      or (cost_basis = 'unpriced' and cost_qualifier is not null and cost_qualifier in (
        'unknown_model', 'invalid_usage', 'invalid_rate', 'missing_cached_rate',
        'estimated_tokens', 'incomplete_usage', 'unsupported_cache_writes', 'missing_cache_write_data'))
    );

-- 3. Confirm the result.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and a.attname = 'cost_qualifier'
        and not a.attisdropped and not a.attnotnull and not a.atthasdef
        and pg_catalog.format_type(a.atttypid, a.atttypmod) = 'text') then
    raise exception 'migration_033_failed: cost_qualifier is not a nullable text column without a default';
  end if;

  if exists (select 1 from public.ai_usage_records where cost_qualifier is not null) then
    raise exception 'migration_033_failed: an existing row was given a qualifier';
  end if;

  if not (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = 'public.ai_usage_records'::regclass) then
    raise exception 'migration_033_failed: row level security is not enabled on ai_usage_records';
  end if;
end $$;
