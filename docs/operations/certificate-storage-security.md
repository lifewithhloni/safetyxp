# Certificate Storage Security

Migration `025_certificate_storage_write_lockdown.sql` closes the certificate PDF storage finding. Before it, company admins and super admins could upload over, update and delete the stored PDF of any issued certificate in their company through the Supabase Storage API, using their own login.

The certificate *record* (the `certificates` row) is authoritative and was already protected by migration 024. The *PDF* is what employees download and hand to third parties, so a replaced PDF could carry false details while the public verification page still showed the genuine record as valid. A deleted PDF also blocked reissue.

## The rule

Certificate PDFs in the `certificates` bucket are written only by server-side services using the service role. No client role (`anon` or `authenticated`) has a write policy on the bucket.

## Storage policies on `storage.objects` after 025

| Policy | Command | Effect |
| --- | --- | --- |
| Certificates: owner or company admin can read | SELECT | The certificate's owner, or an admin or super admin of its company, can read the object whose name matches `certificates.storage_path` |
| Active users only (022) | ALL, restrictive | Deactivated users can read or write nothing |
| Policy documents and company assets policies (006) | SELECT / ALL | Unchanged by 025 |

Removed: **Certificates: admins can write own-company certificates** (006, `FOR ALL`).

No storage privileges were changed. Supabase manages privileges on `storage.objects`, and with no write policy left, RLS refuses every client write to the bucket.

## Application paths

Every certificate storage operation in the application already uses the service-role client (`services/certificates/certificate-storage.service.ts`), so 025 needed no application change.

| Workflow | Storage access |
| --- | --- |
| Issue, upload, finalize | Upload with upsert to `company/{companyId}/certificates/{certificateId}.pdf`, then record `storage_path` |
| Failed issuance cleanup | Remove, canonical paths only |
| Download (`/api/certificates/[id]/download`) | The route checks ownership or same-company admin and writes an audit entry; the service role then creates a 120-second signed URL |
| Revoke | None. The PDF is kept |
| Reissue | Checks the original PDF exists, then issues a replacement through the same pipeline |
| Public verification (`/verify/[code]`) | None. Reads the certificate record only |

## Rollback

`supabase/rollbacks/025_certificate_storage_write_lockdown.rollback.sql` recreates the exact 006 write policy, which **reopens admin overwrite and deletion of certificate PDFs**. It runs in one transaction and refuses unless 025 is applied. Use it only to recover from a defect in 025, then reapply a corrected version.

## Verification

`supabase/tests/certificate-storage-rls.test.mjs` (run by `npm run test:migrations`, and by Jest through `certificate-storage-rls.test.ts`) applies the real migrations to an in-process PGlite database and checks:

- the storage policy catalog, and that every other storage policy and privilege is identical to 024;
- that admins, super admins, employees, other companies, deactivated users and `anon` cannot upload, upsert, update or delete certificate PDFs, including re-uploading after deletion;
- that every viewer reads exactly the same objects in all three buckets as under 024;
- that the service role can upload, upsert, read and remove;
- rollback, refusal on the wrong state, reapplication, and rolling back 025, 024 and 023 in order.

PGlite models the Storage API's operations as the SQL they run against `storage.objects`. It cannot establish the following, which need a check in a real Supabase environment before Production:

- **Whether the `certificates` bucket is public.** No migration creates the bucket, and `supabase/config.toml` defines none. If the bucket is public, its files can be read through public URLs, bypassing RLS for reads.
- The bucket's file size limit and allowed MIME types.
- The exact policy combinations the real Storage API requires for upload, upsert and remove.
- That the hosted `postgres` role can drop this policy (it created it in 006).
- That `storage.buckets` refuses client bucket creation and changes.

## Open follow-ups

- **Canonical-path read hardening (deferred).** The read policy matches on `certificates.storage_path` and does not check that the path belongs to the certificate's company. Migration 024 stops admins changing `storage_path`; if 024 were rolled back, an admin could point a certificate at another company's file. Requiring `company/{company_id}/certificates/{id}.pdf` in the read policy closes this, but first needs a live check that every existing `storage_path` is canonical.
- **Policy-documents and company-assets buckets.** Admins still have `FOR ALL` write policies there, although the application writes both buckets only through the service role. Out of scope here.
- **Revoked certificates remain downloadable.** `getCertificateDownloadUrl` does not check the certificate's status. The verification page correctly reports "revoked".
- **Direct signed URLs skip the download audit.** Employees and admins can create signed URLs for readable objects directly through the Storage API, bypassing the route's audit entry and rate limit.
- **No PDF integrity record.** No hash of the stored PDF is recorded, so a replaced file could not be detected after the fact.
- **Live penetration coverage.** `scripts/security/live-rls-penetration.mjs` tests storage reads (STORE 1–10) but no storage writes.
