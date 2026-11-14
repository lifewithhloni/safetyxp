-- Stage 3A.2: Transactional AI content review with content-version binding.
-- Approve, reject and publish run in one transaction that records the review decision,
-- changes the status and writes the audit event, or changes nothing at all.
-- Hashes use the built-in pg_catalog.sha256 (PostgreSQL 11+), not pgcrypto.

-- 1. Database-computed content hash on generated_content.

alter table public.generated_content
  add column if not exists content_sha256 text;

update public.generated_content
set content_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(content::text, 'UTF8')), 'hex')
where content_sha256 is null;

alter table public.generated_content
  alter column content_sha256 set not null;

alter table public.generated_content
  drop constraint if exists generated_content_content_sha256_format;

alter table public.generated_content
  add constraint generated_content_content_sha256_format
  check (content_sha256 ~ '^[0-9a-f]{64}$');

-- Always computed from the stored content; any client-supplied value is overwritten.
create or replace function public.set_generated_content_sha256()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.content_sha256 := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(new.content::text, 'UTF8')), 'hex');
  return new;
end;
$$;

drop trigger if exists set_generated_content_sha256 on public.generated_content;

create trigger set_generated_content_sha256
before insert on public.generated_content
for each row
execute function public.set_generated_content_sha256();

-- 2. Content identity is immutable after insertion. Regeneration creates a new row.
-- policy_id and campaign_id are ON DELETE SET NULL, so they may only change to NULL.

create or replace function public.prevent_generated_content_identity_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.content is distinct from old.content
    or new.content_type is distinct from old.content_type
    or new.company_id is distinct from old.company_id
    or new.source_document_id is distinct from old.source_document_id
    or new.created_by is distinct from old.created_by
    or new.content_sha256 is distinct from old.content_sha256 then
    raise exception 'generated_content_immutable';
  end if;

  if (new.policy_id is distinct from old.policy_id and new.policy_id is not null)
    or (new.campaign_id is distinct from old.campaign_id and new.campaign_id is not null) then
    raise exception 'generated_content_immutable';
  end if;

  return new;
end;
$$;

drop trigger if exists prevent_generated_content_identity_changes on public.generated_content;

create trigger prevent_generated_content_identity_changes
before update of content, content_type, company_id, source_document_id, created_by, content_sha256, policy_id, campaign_id
on public.generated_content
for each row
execute function public.prevent_generated_content_identity_changes();

-- 3. Reviewed content hash on content_reviews. Historical reviews keep NULL.

alter table public.content_reviews
  add column if not exists content_sha256 text;

alter table public.content_reviews
  drop constraint if exists content_reviews_content_sha256_format;

alter table public.content_reviews
  add constraint content_reviews_content_sha256_format
  check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$');

-- 4. One audit event per review request ID. The row lock serialises retries on the same
-- content; this index rejects a request ID reused concurrently on different content.

-- Refuse with a clear error, instead of a bare unique violation, if existing audit events
-- already reuse a request ID (possible after rollback 018 removed the index).
do $$
begin
  if exists (
    select 1
    from public.audit_logs a
    where a.entity_type = 'generated_content'
      and (a.metadata ->> 'requestId') is not null
    group by (a.metadata ->> 'requestId')
    having pg_catalog.count(*) > 1
  ) then
    raise exception 'migration_018_refused: duplicate generated_content requestId values exist in audit_logs; resolve them before applying this migration';
  end if;
end $$;

create unique index if not exists idx_audit_logs_generated_content_request_id
  on public.audit_logs ((metadata ->> 'requestId'))
  where entity_type = 'generated_content' and (metadata ->> 'requestId') is not null;

-- 5. Transactional review function. Callable only by service_role; the application derives
-- p_actor_id from its verified session, and the actor is re-checked here in the transaction.
-- Errors are raised with fixed codes as the message and never include stored data.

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
