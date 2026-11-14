-- ROLLBACK for migration 021_user_deletion_attribution.sql. NOT a migration: run manually only,
-- for example: psql -v ON_ERROR_STOP=1 -f 021_user_deletion_attribution.rollback.sql
--
-- Schema-reversible but NOT data-reversible. Users deleted while 021 was active left NULL
-- creator/inviter references; their IDs are gone and must never be reconstructed or guessed.
-- NULL created_by values in generated_content, campaigns and policies are compatible with the
-- restored constraints. NULL invited_by / created_by values in employee_invitations and
-- employee_import_batches are not compatible with the original NOT NULL columns, so this script
-- stops before changing anything if any exist; fix forward instead.
-- Phase A (019) and Phase B (020) protections are not touched.

begin;

-- 1. Refuse to roll back if NOT NULL cannot be restored.

do $$
begin
  if exists (select 1 from public.employee_invitations where invited_by is null)
    or exists (select 1 from public.employee_import_batches where created_by is null) then
    raise exception 'rollback_017_not_possible: employee_invitations.invited_by or employee_import_batches.created_by already contains NULL after a user deletion; deleted user IDs cannot be restored. Fix forward instead.';
  end if;
end $$;

-- 2. Restore the original foreign-key actions (migrations 001 and 007).

alter table public.generated_content
  drop constraint generated_content_created_by_fkey;

alter table public.generated_content
  add constraint generated_content_created_by_fkey
  foreign key (created_by) references auth.users(id);

alter table public.campaigns
  drop constraint campaigns_created_by_fkey;

alter table public.campaigns
  add constraint campaigns_created_by_fkey
  foreign key (created_by) references auth.users(id);

alter table public.policies
  drop constraint policies_created_by_fkey;

alter table public.policies
  add constraint policies_created_by_fkey
  foreign key (created_by) references auth.users(id);

alter table public.employee_invitations
  drop constraint employee_invitations_invited_by_fkey;

alter table public.employee_invitations
  add constraint employee_invitations_invited_by_fkey
  foreign key (invited_by) references public.profiles(id) on delete restrict;

alter table public.employee_invitations
  alter column invited_by set not null;

alter table public.employee_import_batches
  drop constraint employee_import_batches_created_by_fkey;

alter table public.employee_import_batches
  add constraint employee_import_batches_created_by_fkey
  foreign key (created_by) references public.profiles(id) on delete restrict;

alter table public.employee_import_batches
  alter column created_by set not null;

-- 3. Restore the generated-content immutability function exactly as defined in migration 018.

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

commit;
