-- Rollback of migration 045 (campaign publication and assignment serialisation).
--
-- Restores the exact migration 043 bodies of public.publish_campaign(uuid, uuid, uuid)
-- (md5 d0f8b53d4b3d646331ee71eab3227b03) and public.guard_campaign_participant_insert()
-- (md5 b2aa58dc675eeb4d179c455c302d3e1b), with the same owner, SECURITY DEFINER, empty search_path and
-- ACLs. Nothing else changes: no table, policy, grant of any other object, trigger or row.
--
-- Rolling back REINTRODUCES defects D1, D2 and D3 (see migration 045). Rows written while 045 was
-- installed remain valid under 043, whose rules are the same but unserialised.
-- Order: run this before any rollback of 044 or 043 (043's rollback drops these functions; after this
-- rollback, 044's recorded pin of publish_campaign matches again). Run as the functions' owner (postgres).

do $$
begin
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = '505b547a87e66a34626d792db18ea50c')
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()')
        and md5(replace(p.prosrc, chr(13), '')) = 'ac71d19f02bd9713738bef06b3485615') then
    raise exception 'rollback_045_refused: migration 045 is not installed';
  end if;
end;
$$;

create or replace function public.publish_campaign(p_actor_id uuid, p_company_id uuid, p_campaign_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor_role text;
  v_actor_company uuid;
  v_actor_deactivated timestamptz;
  v_campaign public.campaigns%rowtype;
  v_issues text[];
  v_participant record;
  v_participants integer := 0;
  v_skipped integer := 0;
  v_missions integer := 0;
  v_now timestamptz := pg_catalog.now();
begin
  if p_actor_id is null or p_company_id is null or p_campaign_id is null then
    raise exception 'invalid_request';
  end if;

  select p.role, p.company_id, p.deactivated_at into v_actor_role, v_actor_company, v_actor_deactivated
  from public.profiles p where p.id = p_actor_id
  for share;
  if not found or v_actor_company is distinct from p_company_id or v_actor_deactivated is not null
    or coalesce(v_actor_role, '') not in ('admin', 'super_admin') then
    raise exception 'forbidden';
  end if;

  select * into v_campaign from public.campaigns c
  where c.id = p_campaign_id and c.company_id = p_company_id
  for update;
  if not found then
    raise exception 'campaign_not_found';
  end if;

  -- Idempotent: a retry after a committed publication answers without writing anything.
  if v_campaign.status = 'published' then
    return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'published',
      'publishedAt', v_campaign.published_at, 'alreadyPublished', true, 'missionsCreated', 0,
      'participantsWithMissions', 0, 'participantsSkipped', 0);
  end if;
  if v_campaign.status = 'archived' then
    raise exception 'campaign_archived';
  end if;
  if v_campaign.status is distinct from 'draft' then
    raise exception 'campaign_not_draft';
  end if;

  perform 1 from public.profiles p
  join public.campaign_participants cp on cp.employee_id = p.id
  where cp.campaign_id = p_campaign_id
  order by p.id
  for share of p;

  v_issues := public.campaign_publication_issues(p_campaign_id);
  if pg_catalog.cardinality(v_issues) > 0 then
    raise exception '%', v_issues[1];
  end if;

  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', p_campaign_id::text, true);

  -- Modules become employee-readable (040: published modules of a non-draft campaign).
  update public.learning_modules m set status = 'published'
  where m.campaign_id = p_campaign_id and m.status = 'draft';

  update public.campaigns c
  set status = 'published', published_at = v_now, updated_at = v_now
  where c.id = p_campaign_id;

  for v_participant in
    select cp.employee_id, p.deactivated_at
    from public.campaign_participants cp
    join public.profiles p on p.id = cp.employee_id
    where cp.campaign_id = p_campaign_id
    order by cp.employee_id
  loop
    if v_participant.deactivated_at is not null then
      v_skipped := v_skipped + 1;
    else
      v_missions := v_missions + public.create_campaign_participant_missions(p_campaign_id, v_participant.employee_id);
      v_participants := v_participants + 1;
    end if;
  end loop;

  perform pg_catalog.set_config('safetyxp.campaign_lifecycle', '', true);

  insert into public.audit_logs (company_id, user_id, action, entity_type, entity_id, metadata)
  values (p_company_id, p_actor_id, 'Campaign Published', 'campaign', p_campaign_id,
    pg_catalog.jsonb_build_object('participantsWithMissions', v_participants, 'participantsSkipped', v_skipped,
      'missionsCreated', v_missions));

  return pg_catalog.jsonb_build_object('campaignId', p_campaign_id, 'status', 'published', 'publishedAt', v_now,
    'alreadyPublished', false, 'missionsCreated', v_missions, 'participantsWithMissions', v_participants,
    'participantsSkipped', v_skipped);
end;
$fn$;

create or replace function public.guard_campaign_participant_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_status text;
  v_company uuid;
begin
  -- FOR SHARE: waits for a publication in progress (FOR UPDATE) and blocks one until this commits.
  select c.status, c.company_id into v_status, v_company
  from public.campaigns c where c.id = new.campaign_id
  for share;
  if not found then
    raise exception 'campaign_not_found';
  end if;
  if v_status is distinct from 'draft' and v_status is distinct from 'published' then
    raise exception 'campaign_not_assignable';
  end if;
  if not exists (select 1 from public.profiles p
      where p.id = new.employee_id and p.role = 'employee' and p.company_id = v_company and p.deactivated_at is null) then
    raise exception 'participant_ineligible';
  end if;
  return new;
end;
$fn$;

revoke all on function public.publish_campaign(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.publish_campaign(uuid, uuid, uuid) to service_role;
revoke all on function public.guard_campaign_participant_insert() from public, anon, authenticated, service_role;

do $$
declare
  v_grants text;
begin
  if not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)')
        and md5(replace(p.prosrc, chr(13), '')) = 'd0f8b53d4b3d646331ee71eab3227b03'
        and p.prosecdef and p.proconfig = array['search_path=""'] and p.proowner = 'postgres'::regrole)
    or not exists (select 1 from pg_catalog.pg_proc p
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()')
        and md5(replace(p.prosrc, chr(13), '')) = 'b2aa58dc675eeb4d179c455c302d3e1b'
        and p.prosecdef and p.proconfig = array['search_path=""'] and p.proowner = 'postgres'::regrole) then
    raise exception 'rollback_045_failed: the migration 043 functions were not restored';
  end if;
  select coalesce(pg_catalog.string_agg(case a.grantee when 0 then 'PUBLIC' else a.grantee::regrole::text end
           || ':' || a.privilege_type || ':' || a.is_grantable, ',' order by 1), '') into v_grants
  from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
  where p.oid = to_regprocedure('public.publish_campaign(uuid, uuid, uuid)') and a.grantee <> p.proowner;
  if v_grants is distinct from 'service_role:EXECUTE:false'
    or exists (select 1 from pg_catalog.pg_proc p, pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))) a
      where p.oid = to_regprocedure('public.guard_campaign_participant_insert()') and a.grantee <> p.proowner) then
    raise exception 'rollback_045_failed: the restored functions do not have the migration 043 ACLs';
  end if;
end;
$$;
