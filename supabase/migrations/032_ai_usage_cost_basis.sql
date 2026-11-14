-- Migration 032: Model-aware AI usage cost accounting (Phase 8, Stage 2D).
-- Until now every ai_usage_records row stored a cost computed at one hard-coded flat rate for every
-- model (estimated_cost numeric NOT NULL DEFAULT 0), so a cost could not be told apart from a guess,
-- and a model with no known price could only be recorded as some number.
--
-- After this migration:
--   * cost_basis (text, NOT NULL, default 'legacy_flat_rate') says how estimated_cost was obtained:
--       legacy_flat_rate  the old flat rate (every existing row, and any writer that does not say);
--       rate_card         calculated from a verified, model-specific rate in the application's rate
--                         card; pricing_version names that card;
--       unpriced          no verified rate for the model: estimated_cost is NULL (never zero).
--   * pricing_version (text, nullable) names the rate card that was consulted.
--   * estimated_cost is nullable (only for unpriced rows); its default 0 is kept for legacy writers.
-- Check constraints tie the three together (see step 2). Token counts, operation (whose suffix says
-- whether the tokens were provider-reported, partially reported or estimated) and model are unchanged.
--
-- Existing rows: kept exactly as they are (every column and value). They get cost_basis =
-- 'legacy_flat_rate' and pricing_version NULL; no row is re-priced or given a pricing version.
--
-- Unchanged: the table's RLS, policies ("Admins can read ai usage", "Active users only") and grants
-- (no client role may write; service_role is unchanged), its indexes and foreign keys, and every
-- other table. The new columns are covered by the existing table-level grants.
-- Rollback: supabase/rollbacks/032_ai_usage_cost_basis.rollback.sql.

-- 0. Refuse unless the schema is in the expected post-031 state. Nothing is repaired silently.

do $$
begin
  if to_regclass('public.ai_usage_records') is null then
    raise exception 'migration_032_refused: public.ai_usage_records is missing';
  end if;

  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped
        and a.attname in ('cost_basis', 'pricing_version')) then
    raise exception 'migration_032_refused: ai_usage_records.cost_basis or pricing_version already exists';
  end if;

  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'estimated_cost'
        and a.attnotnull and pg_catalog.format_type(a.atttypid, a.atttypmod) = 'numeric') then
    raise exception 'migration_032_refused: ai_usage_records.estimated_cost is not the expected numeric NOT NULL column';
  end if;

  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.policy_documents'::regclass and not a.attisdropped and a.attname = 'processing_started_at') then
    raise exception 'migration_032_refused: migration 031 is not applied';
  end if;
end $$;

-- 1. The new columns. Existing rows take the default: their cost was the legacy flat-rate estimate.

alter table public.ai_usage_records
  add column cost_basis text not null default 'legacy_flat_rate',
  add column pricing_version text;

alter table public.ai_usage_records
  alter column estimated_cost drop not null;

-- 2. Consistency between cost, basis and version.

alter table public.ai_usage_records
  add constraint ai_usage_records_cost_basis_check
    check (cost_basis in ('legacy_flat_rate', 'rate_card', 'unpriced')),
  add constraint ai_usage_records_cost_matches_basis_check
    check (
      (cost_basis = 'unpriced' and estimated_cost is null)
      or (cost_basis = 'legacy_flat_rate' and estimated_cost is not null and pricing_version is null)
      or (cost_basis = 'rate_card' and estimated_cost is not null and estimated_cost >= 0 and pricing_version is not null)
    ),
  add constraint ai_usage_records_pricing_version_check
    check (pricing_version is null or pricing_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');

-- 3. Confirm the result.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and a.attname = 'estimated_cost'
        and not a.attisdropped and not a.attnotnull) then
    raise exception 'migration_032_failed: estimated_cost is still NOT NULL';
  end if;

  if exists (select 1 from public.ai_usage_records
      where cost_basis <> 'legacy_flat_rate' or pricing_version is not null or estimated_cost is null) then
    raise exception 'migration_032_failed: an existing row was not kept as a legacy flat-rate row';
  end if;

  if not (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = 'public.ai_usage_records'::regclass) then
    raise exception 'migration_032_failed: row level security is not enabled on ai_usage_records';
  end if;
end $$;
