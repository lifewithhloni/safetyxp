-- ROLLBACK for migration 033_ai_usage_cost_qualifier.sql. NOT a migration: run manually only, for example:
-- psql -v ON_ERROR_STOP=1 -f 033_ai_usage_cost_qualifier.rollback.sql
--
-- WARNING: revert the Stage 2D.2 application code (the cost_qualifier write in
-- services/ai/ai-usage.service.ts) BEFORE running this rollback. Once the column is gone, every usage
-- insert that sends it fails (and is reported, not retried).
--
-- Refuses while any rate-card row is qualified 'upper_bound': without the qualifier its cost would
-- read as an exact rate-card cost. Decide what those rows should be first, then run it again.
--
-- Removes exactly what migration 033 created: the check constraint and the cost_qualifier column.
-- Unpriced rows keep cost_basis 'unpriced' and their NULL cost; only the recorded reason is lost.
-- Keeps every row and every other column, migration 032's columns and constraints, and the table's
-- RLS, policies, grants, indexes and foreign keys. Migration 032 can then be rolled back with its own
-- rollback (which refuses while unpriced rows exist).

begin;

-- 0. Refuse unless migration 033 is applied, and while any cost would lose its upper-bound qualification.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_attribute a
      where a.attrelid = 'public.ai_usage_records'::regclass and not a.attisdropped and a.attname = 'cost_qualifier') then
    raise exception 'rollback_033_refused: migration 033 is not applied';
  end if;

  if exists (select 1 from public.ai_usage_records where cost_qualifier = 'upper_bound') then
    raise exception 'rollback_033_refused: upper_bound rate-card rows exist; without the qualifier they would read as exact';
  end if;
end $$;

-- 1. The constraint, then the column.

alter table public.ai_usage_records
  drop constraint ai_usage_records_cost_qualifier_check;

alter table public.ai_usage_records
  drop column cost_qualifier;

commit;
