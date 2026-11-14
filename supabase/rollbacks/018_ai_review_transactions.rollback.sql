-- ROLLBACK for migration 018_ai_review_transactions.sql. NOT a migration: run manually only,
-- by an operator with pg_read_all_stats (or superuser), during an agreed maintenance window.
--
-- PRECONDITIONS, all checked; the script refuses and changes nothing if any is not met:
--   1. Migrations 023, 022, 021, 020 and 019 are already rolled back, in that order.
--   2. The Phase-8-era review path is restored: the "Admins can manage generated content"
--      policy and the authenticated column-level UPDATE grant on generated_content.status.
--   3. The operator acknowledges, in the same session before running this file, that the
--      deployed application no longer calls review_generated_content, that a maintenance
--      window is in effect, and that no content review is in flight:
--        set safetyxp.rollback_018_ack = 'app-compatible,maintenance-window,no-reviews-in-flight';
--   4. No other session is running review_generated_content once the tables are locked.
--
-- WARNING: after this rollback approve, reject and publish are no longer bound to a content
-- hash, request IDs are no longer unique, and generated content identity is no longer immutable
-- at the database level.
--
-- Data: generated_content.content_sha256 is cleared to NULL (the column is kept, nullable, so
-- reapplying migration 018 recomputes every hash from the stored content).
-- content_reviews.content_sha256 is preserved: it is review evidence. Both NULL-safe format
-- checks are kept. Reapplying migration 018 refuses with a clear error if request IDs were
-- reused while its unique index was absent.

begin;

-- 1. Preconditions.

do $$
begin
  if pg_catalog.to_regprocedure('public.enforce_company_admin_presence(uuid[], uuid[], uuid[])') is not null then
    raise exception 'rollback_018_refused: migration 023 is still applied; roll back 023, 022, 021, 020 and 019 first';
  end if;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles' and column_name = 'deactivated_at'
  ) then
    raise exception 'rollback_018_refused: migration 022 is still applied; roll back 022, 021, 020 and 019 first';
  end if;
  if exists (
    select 1 from pg_catalog.pg_constraint
    where conrelid = 'public.generated_content'::regclass
      and conname = 'generated_content_created_by_fkey'
      and confdeltype = 'n'
  ) then
    raise exception 'rollback_018_refused: migration 021 is still applied; roll back 021, 020 and 019 first';
  end if;
  if exists (
    select 1 from pg_catalog.pg_trigger
    where tgrelid = 'public.generated_content'::regclass
      and tgname = 'guard_generated_content_status_transition'
      and not tgisinternal
  ) then
    raise exception 'rollback_018_refused: migration 020 is still applied; roll back 020 and 019 first';
  end if;
  if not exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'generated_content' and policyname = 'Admins can manage generated content'
  ) or not pg_catalog.has_column_privilege('authenticated', 'public.generated_content', 'status', 'UPDATE') then
    raise exception 'rollback_018_refused: migration 019 is still applied (Phase-8-era review policy or status UPDATE grant missing); roll back 019 first';
  end if;

  if coalesce(pg_catalog.current_setting('safetyxp.rollback_018_ack', true), '')
    <> 'app-compatible,maintenance-window,no-reviews-in-flight' then
    raise exception 'rollback_018_refused: operator acknowledgement safetyxp.rollback_018_ack is missing or incorrect';
  end if;
  -- Single use: cleared when this transaction commits, restored if it aborts.
  perform pg_catalog.set_config('safetyxp.rollback_018_ack', '', false);

  if not exists (
    select 1 from pg_catalog.pg_roles r
    where r.rolname = current_user
      and (r.rolsuper or pg_catalog.pg_has_role(current_user, 'pg_read_all_stats', 'member'))
  ) then
    raise exception 'rollback_018_refused: the operator role cannot see other sessions; pg_read_all_stats is required';
  end if;
end $$;

-- 2. Block new reviews and wait (briefly) for in-flight ones. A review holds ROW EXCLUSIVE on
-- these tables until it commits, which conflicts with this lock.

set local lock_timeout = '10s';

lock table public.generated_content, public.content_reviews, public.audit_logs in share row exclusive mode;

do $$
begin
  if exists (
    select 1 from pg_catalog.pg_stat_activity a
    where a.pid <> pg_catalog.pg_backend_pid()
      and a.state is distinct from 'idle'
      and a.query ilike '%review_generated_content%'
  ) then
    raise exception 'rollback_018_refused: another session is running review_generated_content';
  end if;
end $$;

-- 3. Remove the review function, the content triggers and the request ID index.

drop function if exists public.review_generated_content(uuid, uuid, text, text, text, uuid);

drop trigger if exists prevent_generated_content_identity_changes on public.generated_content;
drop function if exists public.prevent_generated_content_identity_changes();

drop trigger if exists set_generated_content_sha256 on public.generated_content;
drop function if exists public.set_generated_content_sha256();

drop index if exists public.idx_audit_logs_generated_content_request_id;

-- 4. Clear the generated content hashes. The identity trigger that forbids this is gone, and no
-- remaining trigger fires on a content_sha256-only update.

alter table public.generated_content
  alter column content_sha256 drop not null;

update public.generated_content
set content_sha256 = null
where content_sha256 is not null;

-- 5. Confirm the end state before committing. Any failure aborts the rollback.

do $$
begin
  if pg_catalog.to_regprocedure('public.review_generated_content(uuid, uuid, text, text, text, uuid)') is not null
    or pg_catalog.to_regclass('public.idx_audit_logs_generated_content_request_id') is not null
    or exists (
      select 1 from pg_catalog.pg_trigger
      where tgrelid = 'public.generated_content'::regclass
        and tgname in ('prevent_generated_content_identity_changes', 'set_generated_content_sha256')
    ) then
    raise exception 'rollback_018_refused: a migration 018 object is still present';
  end if;
  if exists (select 1 from public.generated_content where content_sha256 is not null) then
    raise exception 'rollback_018_refused: generated_content.content_sha256 was not cleared';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'content_reviews' and column_name = 'content_sha256'
  ) then
    raise exception 'rollback_018_refused: content_reviews.content_sha256 must be preserved';
  end if;
end $$;

commit;
