-- Migration 021: Deleting a user keeps their content and records; only attribution is cleared.
-- Five creator/inviter references become ON DELETE SET NULL, and the generated-content
-- immutability trigger (migration 018) accepts exactly those clearings, plus the existing
-- policy/campaign deletions, when they come from a genuine foreign-key action.
--
-- Constraints are dropped by their exact names, without IF EXISTS, so a database whose names
-- differ fails here instead of keeping the old blocking constraint next to the new one.
-- Adding a foreign key locks the referenced table (auth.users, public.profiles) against writes
-- until this migration commits; the referencing tables are small.

-- 1. Creator references to auth.users.

alter table public.generated_content
  drop constraint generated_content_created_by_fkey;

alter table public.generated_content
  add constraint generated_content_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

alter table public.campaigns
  drop constraint campaigns_created_by_fkey;

alter table public.campaigns
  add constraint campaigns_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

alter table public.policies
  drop constraint policies_created_by_fkey;

alter table public.policies
  add constraint policies_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

-- 2. Invitation and import history: previously NOT NULL and ON DELETE RESTRICT.

alter table public.employee_invitations
  alter column invited_by drop not null;

alter table public.employee_invitations
  drop constraint employee_invitations_invited_by_fkey;

alter table public.employee_invitations
  add constraint employee_invitations_invited_by_fkey
  foreign key (invited_by) references public.profiles(id) on delete set null;

alter table public.employee_import_batches
  alter column created_by drop not null;

alter table public.employee_import_batches
  drop constraint employee_import_batches_created_by_fkey;

alter table public.employee_import_batches
  add constraint employee_import_batches_created_by_fkey
  foreign key (created_by) references public.profiles(id) on delete set null;

-- 3. Generated-content identity stays immutable. A foreign-key action (pg_trigger_depth() > 1)
-- may clear exactly one reference whose parent row is already gone, with every other column
-- unchanged. Outside that, created_by, policy_id and campaign_id may not change at all.
-- The trigger definition and its column list from migration 018 are unchanged.

create or replace function public.prevent_generated_content_identity_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if pg_catalog.pg_trigger_depth() > 1 then
    if old.created_by is not null
      and new.created_by is null
      and (pg_catalog.to_jsonb(new) - 'created_by') = (pg_catalog.to_jsonb(old) - 'created_by') then
      if not exists (select 1 from auth.users u where u.id = old.created_by) then
        return new;
      end if;
    elsif old.policy_id is not null
      and new.policy_id is null
      and (pg_catalog.to_jsonb(new) - 'policy_id') = (pg_catalog.to_jsonb(old) - 'policy_id') then
      if not exists (select 1 from public.policies p where p.id = old.policy_id) then
        return new;
      end if;
    elsif old.campaign_id is not null
      and new.campaign_id is null
      and (pg_catalog.to_jsonb(new) - 'campaign_id') = (pg_catalog.to_jsonb(old) - 'campaign_id') then
      if not exists (select 1 from public.campaigns c where c.id = old.campaign_id) then
        return new;
      end if;
    end if;
  end if;

  if new.content is distinct from old.content
    or new.content_type is distinct from old.content_type
    or new.company_id is distinct from old.company_id
    or new.source_document_id is distinct from old.source_document_id
    or new.created_by is distinct from old.created_by
    or new.content_sha256 is distinct from old.content_sha256
    or new.policy_id is distinct from old.policy_id
    or new.campaign_id is distinct from old.campaign_id then
    raise exception 'generated_content_immutable';
  end if;

  return new;
end;
$$;
