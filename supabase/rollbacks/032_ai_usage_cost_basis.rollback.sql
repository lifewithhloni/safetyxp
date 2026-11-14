-- ROLLBACK for migration 032_ai_usage_cost_basis.sql. NOT a migration: run manually only, for example:
-- psql -v ON_ERROR_STOP=1 -f 032_ai_usage_cost_basis.rollback.sql
--
-- WARNING: revert the Stage 2D application code (services/ai/ai-pricing.ts and the cost_basis /
-- pricing_version writes in services/ai/ai-usage.service.ts) BEFORE running this rollback. Once the
-- columns are gone, every usage insert that sends them fails (and is reported, not retried).
--
-- Refuses while migration 033 is applied: roll back 033 first (its rollback, then this one).
--
-- Refuses while any row is 'unpriced' (estimated_cost NULL): restoring estimated_cost NOT NULL would
-- need a cost for those rows, and this rollback never invents one. Decide what those rows should be
-- first (for example, keep them by not rolling back, or delete them deliberately), then run it again.
--
-- Removes exactly what migration 032 created: the three check constraints and the cost_basis and
-- pricing_version columns, and restores estimated_cost NOT NULL. 'rate_card' rows keep their cost;
-- what is lost is only the record that it came from a rate card (and which one). Keeps every row and
-- every other column, the table's RLS, policies, grants, indexes and foreign keys.

begin;

-- 0. Refuse unless migration 032 is fully applied, and while any row has no cost.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'cost_basis')
    or not exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'pricing_version') then
    raise exception 'rollback_032_refused: migration 032 is not (fully) applied';
  end if;

  -- Migration 033's constraint references cost_basis: dropping that column would silently drop the
  -- constraint and leave cost_qualifier behind, unconstrained. Its own rollback must run first.
  if exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'cost_qualifier') then
    raise exception 'rollback_032_refused: migration 033 is still applied (ai_usage_records.cost_qualifier exists). Roll back 033 first.';
  end if;

  if exists (select 1 from public.ai_usage_records where estimated_cost is null) then
    raise exception 'rollback_032_refused: unpriced usage rows (estimated_cost NULL) exist; they would need an invented cost';
  end if;
end $$;

-- 1. Constraints first (they reference the columns), then the columns.

alter table public.ai_usage_records
  drop constraint ai_usage_records_cost_basis_check,
  drop constraint ai_usage_records_cost_matches_basis_check,
  drop constraint ai_usage_records_pricing_version_check;

alter table public.ai_usage_records
  drop column cost_basis,
  drop column pricing_version;

-- 2. estimated_cost back to NOT NULL (every row has a cost, checked above). Its default 0 was never removed.

alter table public.ai_usage_records
  alter column estimated_cost set not null;

commit;
