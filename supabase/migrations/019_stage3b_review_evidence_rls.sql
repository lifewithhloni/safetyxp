-- Stage 3B Phase A: Remove direct user writes to review content and evidence.
-- Company administrators keep read access; every legitimate write already runs through the
-- service role or public.review_generated_content (migration 018).
-- Runs after the Phase 8 migrations 014-017 and supersedes two of their client permissions:
-- the "Admins can read ai generation jobs" policy from 015 is replaced below, and the
-- table-level revoke in section 4 also removes 016's column-level INSERT/UPDATE grants on
-- generated_content (016 assumed admins review through the user-scoped client, which
-- review_generated_content replaces).

-- 1. Drop the administrator FOR ALL policies.

drop policy if exists "Admins can manage generated content" on public.generated_content;
drop policy if exists "Admins can manage content reviews" on public.content_reviews;
drop policy if exists "Admins can manage audit logs" on public.audit_logs;
drop policy if exists "Admins can manage ai generation jobs" on public.ai_generation_jobs;
drop policy if exists "Admins can manage ai usage" on public.ai_usage_records;

-- Kept unchanged:
--   "Users can read generated content in their company" (004): members read PUBLISHED, admins read all.
--   "Users can read their review records" (002): the reviewer or a company admin.

-- 2. Audit logs are readable by company administrators only (previously every company member).

drop policy if exists "Users can read company audit logs" on public.audit_logs;
drop policy if exists "Admins can read company audit logs" on public.audit_logs;

create policy "Admins can read company audit logs"
on public.audit_logs
for select
to authenticated
using (public.is_company_admin(company_id));

-- 3. Read-only administrator access to generation jobs and usage records. The jobs status route
-- reads ai_generation_jobs with the administrator's session.

drop policy if exists "Admins can read ai generation jobs" on public.ai_generation_jobs;

create policy "Admins can read ai generation jobs"
on public.ai_generation_jobs
for select
to authenticated
using (public.is_company_admin(company_id));

drop policy if exists "Admins can read ai usage" on public.ai_usage_records;

create policy "Admins can read ai usage"
on public.ai_usage_records
for select
to authenticated
using (public.is_company_admin(company_id));

-- 4. No direct writes from client roles. SELECT remains subject to the policies above;
-- service_role is unchanged.

revoke insert, update, delete, truncate on table
  public.generated_content,
  public.content_reviews,
  public.audit_logs,
  public.ai_generation_jobs,
  public.ai_usage_records
from anon, authenticated;
