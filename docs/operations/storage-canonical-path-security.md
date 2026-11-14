# Storage Canonical-Path Security

Migration `027_storage_canonical_path_read_hardening.sql` closes cross-company reads through pre-existing forged rows in the `policy-documents` and `certificates` buckets.

## What was wrong

The migration 006 Storage read policies grant access to an object when a row the reader may see has `storage_path` equal to the object's name. They never check that the path belongs to the row's company.

Migrations 024 and 026 stopped clients creating or changing these rows. Rows created earlier could still exist:

- **Policy documents** (before 026): a company A admin could insert a row with company A's `company_id` and company B's file path. Every member of company A could then read company B's file.
- **Certificates** (before 024): a company A admin could insert a certificate row naming a company A employee and pointing at company B's PDF. That employee and company A's admins could then read it.

`storage_path` is not unique on either table, so a forged row can share a path with the genuine one.

## The rule after 027

A file is readable only if its path is bound to the company of the row that grants access.

| Bucket | Accepted path shapes | Other checks (unchanged from 006) |
| --- | --- | --- |
| `policy-documents` | `{company_id}/...` (application format `{companyId}/{policyId}/{file}`), or `company/{company_id}/...` (security-script format `company/{companyId}/policy-documents/{runId}-{id}.pdf`) | A `policy_documents` row with exactly this `storage_path` belongs to the reader's company |
| `certificates` | `company/{company_id}/certificates/...` (application format `company/{companyId}/certificates/{certificateId}.pdf`, and security-script format `company/{companyId}/certificates/{runId}-{id}.pdf`) | A `certificates` row with exactly this `storage_path` is owned by the reader, or belongs to the reader's company and the reader is an admin or super admin |

`{company_id}` is the row's own `company_id`, compared as lowercase UUID text. Path segments are split on `/`. Paths with a leading slash, a missing company segment, different capitalisation of `company`, or extra characters around the company ID are refused.

027 replaces the two 006 SELECT policies with:

- "Policy documents: members read company-bound paths"
- "Certificates: owner or company admin read company-bound paths"

The new names make the applied state unambiguous. Nothing else changes: the other Storage policies (including the 022 "Active users only" restrictive policy and the company-assets policies), the policies and grants on `policy_documents` and `certificates`, Storage privileges, and the service role.

## Application paths

The application never reads these buckets with a user's session. Uploads, text extraction, certificate issuance and reissue, cleanup, and signed download URLs all use the service role, which bypasses RLS. 027 therefore changes no application behaviour; it only narrows direct Storage API reads with a user's own login.

## Safety checks

- The migration refuses if either 006 read policy is missing, or if 027 is already applied.
- The rollback, `supabase/rollbacks/027_storage_canonical_path_read_hardening.rollback.sql`, runs in one transaction, refuses unless 027 is applied, and restores the exact 006 policies. It **reopens cross-company reads through pre-existing forged rows**. Use it only to recover from a defect in 027, then reapply a corrected version.

## Verification

`supabase/tests/storage-canonical-path-rls.test.mjs` (run by `npm run test:migrations`, and by Jest through `storage-canonical-path-rls.test.ts`) applies the real migrations to an in-process PGlite database. It seeds genuine files in both path formats, plus forged, company-mismatched and malformed rows standing in for rows created before 024 and 026. It checks:

- that forged and mismatched rows no longer grant cross-company reads, and that they did under 026;
- that malformed paths are refused;
- that genuine reads in both formats still work for owners, employees, admins and super admins, and that company B keeps its own access;
- that each viewer loses exactly the forged, mismatched and malformed objects and nothing else;
- that deactivated users stay blocked, and that service-role upload, extraction, signed-URL reads and removal are unaffected;
- that every other Storage policy, the table policies and all grants are identical to 026;
- the migration and rollback refusals, exact rollback, reapplication, and rolling back 027, 026, 025 and 024 in order.

## Before applying to a live environment

Local tests cannot show that live data is clean. Run these read-only queries first, and investigate every row they return:

```sql
-- Policy documents whose path is not under their own company (either accepted shape).
SELECT id, company_id, policy_id, storage_path, created_at FROM public.policy_documents
WHERE split_part(storage_path, '/', 1) <> company_id::text
  AND NOT (split_part(storage_path, '/', 1) = 'company' AND split_part(storage_path, '/', 2) = company_id::text);

-- Certificates whose path is not company/{company_id}/certificates/....
SELECT id, company_id, employee_id, storage_path, created_at FROM public.certificates
WHERE storage_path IS NOT NULL
  AND NOT (split_part(storage_path, '/', 1) = 'company'
           AND split_part(storage_path, '/', 2) = company_id::text
           AND split_part(storage_path, '/', 3) = 'certificates');

-- Paths shared by more than one row.
SELECT 'policy_documents' AS source, storage_path, count(*) FROM public.policy_documents GROUP BY storage_path HAVING count(*) > 1
UNION ALL
SELECT 'certificates', storage_path, count(*) FROM public.certificates WHERE storage_path IS NOT NULL GROUP BY storage_path HAVING count(*) > 1;
```

Rows returned by the first two queries lose direct Storage reads under 027. Forged rows are the intended effect; any genuine row (for example a manual dashboard upload) needs its path corrected first. 027 does not remove forged rows; deciding what to do with them is a separate data task.

PGlite also cannot establish:

- how the real Storage API normalises object names (for example leading slashes or `..`);
- whether the buckets are public, which would expose objects regardless of these policies;
- that hosted `postgres` can drop and create these policies.

## Open follow-ups

- **Exact path binding (variant A).** Requiring the full application path (the policy ID in policy-document paths, and `{certificateId}.pdf` for certificates) would also tie each row to exactly one file. It needs the live security scripts converted to the application formats first.
- `supabase/storage.sql` still contains the original 006-era policies, including the write policies removed by 025 and 026. It currently fails on invalid `create policy if not exists` syntax and nothing runs it.
