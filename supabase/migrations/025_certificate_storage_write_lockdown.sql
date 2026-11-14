-- Migration 025: Certificate PDF storage write lockdown.
-- The migration 006 storage policy "Certificates: admins can write own-company certificates" let
-- company admins and super admins upload, overwrite, update and delete the stored PDF of any issued
-- certificate in their company through the Storage API, so a downloaded certificate could be
-- replaced with forged content or removed (which also blocks reissue).
--
-- After this migration no client role has a write policy on the 'certificates' bucket. Certificate
-- PDFs are written only by server-side services with the service role (issuance, finalize, failed
-- issuance cleanup, reissue), which bypasses RLS.
--
-- Unchanged: the "Certificates: owner or company admin can read" policy, the policy-documents and
-- company-assets policies, the 022 "Active users only" restrictive policy, and all storage
-- privileges. Rollback: supabase/rollbacks/025_*.rollback.sql.

drop policy if exists "Certificates: admins can write own-company certificates" on storage.objects;
