-- Stage 3B Phase B: Database guards that also bind service_role.
-- Generated content may only be inserted as UNDER_REVIEW, its status may only change inside
-- public.review_generated_content, and it may only be deleted by a company-deletion cascade.
-- Review and audit evidence is append-only, apart from the foreign-key actions of user and
-- company deletion.
--
-- Genuine foreign-key actions are recognised by two conditions together: they run inside
-- PostgreSQL's referential-action triggers (pg_trigger_depth() > 1, whereas any direct
-- statement fires these triggers at depth 1) and the referenced parent row is already gone.

-- 1. Generated content may only be inserted as UNDER_REVIEW.

create or replace function public.guard_generated_content_insert_status()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status is distinct from 'UNDER_REVIEW' then
    raise exception 'generated_content_insert_status_not_allowed';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_generated_content_insert_status on public.generated_content;

create trigger guard_generated_content_insert_status
before insert on public.generated_content
for each row
execute function public.guard_generated_content_insert_status();

-- 2. Status changes only through public.review_generated_content, which sets a
-- transaction-local marker naming the exact transition immediately before its update.
-- The marker cannot be set through the API: set_config is not in an exposed schema.

create or replace function public.guard_generated_content_status_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_transition text := old.status || '>' || new.status;
begin
  if v_transition in ('UNDER_REVIEW>APPROVED', 'UNDER_REVIEW>REJECTED', 'APPROVED>PUBLISHED')
    and pg_catalog.current_setting('safetyxp.review_transition', true) = v_transition then
    return new;
  end if;
  raise exception 'generated_content_status_change_not_allowed';
end;
$$;

drop trigger if exists guard_generated_content_status_transition on public.generated_content;

create trigger guard_generated_content_status_transition
before update of status on public.generated_content
for each row
when (old.status is distinct from new.status)
execute function public.guard_generated_content_status_transition();

-- 3. Generated content may only be deleted by the cascade from deleting its company.

create or replace function public.guard_generated_content_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.pg_trigger_depth() > 1
    and not exists (select 1 from public.companies c where c.id = old.company_id) then
    return old;
  end if;
  raise exception 'generated_content_delete_not_allowed';
end;
$$;

drop trigger if exists guard_generated_content_delete on public.generated_content;

create trigger guard_generated_content_delete
before delete on public.generated_content
for each row
execute function public.guard_generated_content_delete();

-- 4. Review records are append-only. Allowed foreign-key actions only:
--    reviewer_id ON DELETE SET NULL (user deletion), and
--    generated_content_id ON DELETE CASCADE (content deleted by its company's deletion).

create or replace function public.guard_content_reviews_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.pg_trigger_depth() > 1 then
    if tg_op = 'UPDATE'
      and old.reviewer_id is not null
      and new.reviewer_id is null
      and (pg_catalog.to_jsonb(new) - 'reviewer_id') = (pg_catalog.to_jsonb(old) - 'reviewer_id')
      and not exists (select 1 from public.profiles p where p.id = old.reviewer_id) then
      return new;
    end if;
    if tg_op = 'DELETE'
      and not exists (select 1 from public.generated_content g where g.id = old.generated_content_id) then
      return old;
    end if;
  end if;
  raise exception 'content_reviews_append_only';
end;
$$;

drop trigger if exists guard_content_reviews_append_only on public.content_reviews;

create trigger guard_content_reviews_append_only
before update or delete on public.content_reviews
for each row
execute function public.guard_content_reviews_append_only();

-- 5. Audit records are append-only. Allowed foreign-key actions only:
--    user_id ON DELETE SET NULL (user deletion), and
--    company_id ON DELETE CASCADE (company deletion).

create or replace function public.guard_audit_logs_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.pg_trigger_depth() > 1 then
    if tg_op = 'UPDATE'
      and old.user_id is not null
      and new.user_id is null
      and (pg_catalog.to_jsonb(new) - 'user_id') = (pg_catalog.to_jsonb(old) - 'user_id')
      and not exists (select 1 from public.profiles p where p.id = old.user_id) then
      return new;
    end if;
    if tg_op = 'DELETE'
      and not exists (select 1 from public.companies c where c.id = old.company_id) then
      return old;
    end if;
  end if;
  raise exception 'audit_logs_append_only';
end;
$$;

drop trigger if exists guard_audit_logs_append_only on public.audit_logs;

create trigger guard_audit_logs_append_only
before update or delete on public.audit_logs
for each row
execute function public.guard_audit_logs_append_only();

-- 6. TRUNCATE bypasses row triggers, so it is refused outright on the protected tables.

create or replace function public.guard_review_evidence_truncate()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'review_evidence_truncate_not_allowed';
end;
$$;

drop trigger if exists guard_generated_content_truncate on public.generated_content;
create trigger guard_generated_content_truncate
before truncate on public.generated_content
for each statement
execute function public.guard_review_evidence_truncate();

drop trigger if exists guard_content_reviews_truncate on public.content_reviews;
create trigger guard_content_reviews_truncate
before truncate on public.content_reviews
for each statement
execute function public.guard_review_evidence_truncate();

drop trigger if exists guard_audit_logs_truncate on public.audit_logs;
create trigger guard_audit_logs_truncate
before truncate on public.audit_logs
for each statement
execute function public.guard_review_evidence_truncate();

-- Trigger functions run without EXECUTE privilege; no API role needs to call them.

revoke all on function public.guard_generated_content_insert_status() from public, anon, authenticated, service_role;
revoke all on function public.guard_generated_content_status_transition() from public, anon, authenticated, service_role;
revoke all on function public.guard_generated_content_delete() from public, anon, authenticated, service_role;
revoke all on function public.guard_content_reviews_append_only() from public, anon, authenticated, service_role;
revoke all on function public.guard_audit_logs_append_only() from public, anon, authenticated, service_role;
revoke all on function public.guard_review_evidence_truncate() from public, anon, authenticated, service_role;

-- 7. review_generated_content (migration 018) with only the transition marker added around
-- its status update. CREATE OR REPLACE keeps its owner and grants; they are restated below.

create or replace function public.review_generated_content(
  p_content_id uuid,
  p_actor_id uuid,
  p_action text,
  p_expected_sha256 text,
  p_notes text,
  p_request_id uuid
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_from_status text;
  v_to_status text;
  v_event text;
  v_review_status text;
  v_notes text;
  v_actor_role text;
  v_actor_company_id uuid;
  v_content_status text;
  v_content jsonb;
  v_stored_sha256 text;
  v_current_sha256 text;
  v_approved_sha256 text;
  v_existing record;
  v_review_id uuid;
  v_constraint text;
begin
  if p_content_id is null or p_actor_id is null or p_request_id is null then
    raise exception 'invalid_request';
  end if;

  case p_action
    when 'approve' then
      v_from_status := 'UNDER_REVIEW';
      v_to_status := 'APPROVED';
      v_event := 'Generated Content Approved';
      v_review_status := 'approved';
    when 'reject' then
      v_from_status := 'UNDER_REVIEW';
      v_to_status := 'REJECTED';
      v_event := 'Generated Content Rejected';
      v_review_status := 'rejected';
    when 'publish' then
      v_from_status := 'APPROVED';
      v_to_status := 'PUBLISHED';
      v_event := 'Generated Content Published';
      v_review_status := null;
    else
      raise exception 'invalid_action';
  end case;

  if p_notes is not null and pg_catalog.char_length(p_notes) > 2000 then
    raise exception 'notes_too_long';
  end if;

  if p_action = 'publish' then
    if p_notes is not null then
      raise exception 'notes_not_allowed';
    end if;
    if p_expected_sha256 is not null then
      raise exception 'invalid_request';
    end if;
  else
    if p_expected_sha256 is null or p_expected_sha256 !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid_content_hash';
    end if;
    v_notes := nullif(pg_catalog.btrim(p_notes), '');
    if p_action = 'reject' and v_notes is null then
      raise exception 'notes_required';
    end if;
  end if;

  -- FOR SHARE makes a concurrent role or company change wait until this transaction ends.
  select p.role, p.company_id
  into v_actor_role, v_actor_company_id
  from public.profiles p
  where p.id = p_actor_id
  for share;

  if not found or v_actor_company_id is null or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  -- Missing and cross-company content are indistinguishable. FOR UPDATE serialises every
  -- transition on this row.
  select gc.status, gc.content, gc.content_sha256
  into v_content_status, v_content, v_stored_sha256
  from public.generated_content gc
  where gc.id = p_content_id
    and gc.company_id = v_actor_company_id
  for update;

  if not found then
    raise exception 'not_found';
  end if;

  -- A repeated request returns its original outcome only for the same actor, content and
  -- action; any other reuse of the request ID is refused.
  select a.user_id, a.entity_id, a.action, a.metadata
  into v_existing
  from public.audit_logs a
  where a.entity_type = 'generated_content'
    and (a.metadata ->> 'requestId') is not null
    and (a.metadata ->> 'requestId') = p_request_id::text
  limit 1;

  if found then
    if v_existing.user_id = p_actor_id
      and v_existing.entity_id = p_content_id
      and v_existing.action = v_event then
      return pg_catalog.jsonb_build_object(
        'status', v_existing.metadata ->> 'toStatus',
        'reviewId', v_existing.metadata -> 'reviewId',
        'contentSha256', v_existing.metadata ->> 'contentSha256',
        'requestId', p_request_id,
        'replayed', true
      );
    end if;
    raise exception 'request_id_conflict';
  end if;

  if v_content_status is distinct from v_from_status then
    raise exception 'invalid_transition' using detail = coalesce(v_content_status, '');
  end if;

  -- Recomputed from the locked row rather than trusting the stored column alone.
  v_current_sha256 := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_content::text, 'UTF8')), 'hex');
  if v_stored_sha256 is distinct from v_current_sha256 then
    raise exception 'content_changed';
  end if;

  if p_action = 'publish' then
    select r.content_sha256
    into v_approved_sha256
    from public.content_reviews r
    where r.generated_content_id = p_content_id
      and r.status = 'approved'
    order by r.reviewed_at desc nulls last
    limit 1;

    -- Approvals recorded before this migration carry no hash and cannot be published.
    if v_approved_sha256 is null then
      raise exception 'approval_hash_missing';
    end if;
    if v_approved_sha256 <> v_current_sha256 then
      raise exception 'content_changed';
    end if;
  elsif p_expected_sha256 <> v_current_sha256 then
    raise exception 'content_changed';
  end if;

  if v_review_status is not null then
    insert into public.content_reviews (generated_content_id, reviewer_id, status, notes, reviewed_at, content_sha256)
    values (p_content_id, p_actor_id, v_review_status, v_notes, pg_catalog.now(), v_current_sha256)
    returning id into v_review_id;
  end if;

  -- Authorises exactly this transition for the status guard (migration 020). The setting is
  -- transaction-local and is cleared straight after the update.
  perform pg_catalog.set_config('safetyxp.review_transition', v_from_status || '>' || v_to_status, true);

  update public.generated_content
  set status = v_to_status,
      updated_at = pg_catalog.now()
  where id = p_content_id
    and company_id = v_actor_company_id
    and status = v_from_status;

  -- Cannot happen while the row is locked; kept so a status change is never assumed.
  if not found then
    raise exception 'transition_failed';
  end if;

  perform pg_catalog.set_config('safetyxp.review_transition', '', true);

  begin
    insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
    values (
      v_actor_company_id,
      p_actor_id,
      v_event,
      'generated_content',
      p_content_id,
      pg_catalog.jsonb_build_object(
        'contentSha256', v_current_sha256,
        'requestId', p_request_id::text,
        'fromStatus', v_from_status,
        'toStatus', v_to_status
      ) || case
        when v_review_id is null then '{}'::jsonb
        else pg_catalog.jsonb_build_object('reviewId', v_review_id)
      end
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'idx_audit_logs_generated_content_request_id' then
        raise exception 'request_id_conflict';
      end if;
      raise;
  end;

  return pg_catalog.jsonb_build_object(
    'status', v_to_status,
    'reviewId', v_review_id,
    'contentSha256', v_current_sha256,
    'requestId', p_request_id,
    'replayed', false
  );
end;
$$;

revoke all on function public.review_generated_content(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;

grant execute on function public.review_generated_content(uuid, uuid, text, text, text, uuid) to service_role;
