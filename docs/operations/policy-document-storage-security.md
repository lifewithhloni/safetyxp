# Policy-Document Storage Security

Migration `026_policy_document_storage_write_lockdown.sql` closes a cross-company vulnerability in policy documents.

## What was wrong

Two weaknesses combined:

1. **The `policy_documents` table.** The migration 002 policy "Admins can manage policy documents" (`FOR ALL`), together with Supabase's default client grants, let a company admin insert and update rows checking only `company_id`. `storage_path` and `extracted_text` could be set to anything.
2. **The `policy-documents` Storage bucket.** The migration 006 Storage policies grant access to any file whose name matches a `policy_documents.storage_path` in the user's company. The admin write policy also allowed overwriting and deleting the company's own documents.

So a company A admin could insert a row pointing at company B's file, `{companyB}/{policyB}/{file}`, and then read, overwrite or delete that file, and every member of company A could read it. The attacker needs company B's path. Those IDs are not normally exposed across companies, but any signed URL ever shared for the file contains the full path.

## The rule after 026

Policy documents (rows and files) are written only by server-side services using the service role. Client roles (`anon` and `authenticated`) can read according to the company-scoped read policies, but cannot create, change or delete rows or files.

| Object | Client access after 026 |
| --- | --- |
| `public.policy_documents` | SELECT only, through "Users can read policy documents in their company" (002). No INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER or MAINTAIN privilege, and no write policy |
| `policy-documents` bucket | Read through the 006 read policy (stored truncated to 63 bytes as "Policy documents: company members can read own-company document"). No write policy |

Unchanged: the 022 "Active users only" restrictive policies, the certificates and company-assets Storage policies, bucket settings, and the service role's privileges.

## Application paths

All application writes already use the service role, so 026 needed no application change.

| Workflow | Access |
| --- | --- |
| Upload (`POST /api/policies/[policyId]/documents/upload`) | The route checks the admin's role and company, stores the file at `{companyId}/{policyId}/{file}` (no upsert), inserts the row, and removes the file if the insert fails. All through `supabaseAdmin` |
| Text extraction (`extractAndPersistDocumentText`) | Downloads the file and updates `processing_status` and `extracted_text` through `supabaseAdmin` |
| AI generation request (`POST /api/ai/generate`) | Reads the document row with the user's session. SELECT is unchanged |
| AI generation worker | Reads the row through `supabaseAdmin` |

## Rollback

`supabase/rollbacks/026_policy_document_storage_write_lockdown.rollback.sql` restores the exact 002 table policy, the exact 006 Storage write policy and the original client grants. It **reopens the cross-company vulnerability**. It runs in one transaction and refuses unless 026 is applied and the read policies are present. Use it only to recover from a defect in 026, then reapply a corrected version.

The migration itself refuses to run if either read policy it relies on is missing.

## Verification

`supabase/tests/policy-document-storage-rls.test.mjs` (run by `npm run test:migrations`, and by Jest through `policy-document-storage-rls.test.ts`) applies the real migrations to an in-process PGlite database and checks:

- the grants and policies in the catalog, and that every other Storage policy and the read policies are identical to 025;
- that the cross-company attack is refused at every step, and that it was open under 025;
- that admins, super admins, employees, deactivated users and `anon` cannot write rows or files;
- that every viewer reads exactly the same rows and files as under 025;
- the service-role upload, row insert, extraction update and cleanup;
- rollback, refusal on the wrong state, reapplication, and rolling back 026, 025 and 024 in order.

PGlite models PostgREST and Storage API calls as the SQL they run. These need a check in a real Supabase environment before Production:

- **Whether the attack was already used.** 026 stops new forged rows, but a forged row created before 026 would still grant its company read access to the other company's file, because the read policies trust `storage_path`. Run this read-only query, and investigate any row it returns:

  ```sql
  SELECT id, company_id, policy_id, storage_path, created_at FROM public.policy_documents
  WHERE split_part(storage_path, '/', 1) <> company_id::text;
  ```

- Whether the `policy-documents` bucket is public, and its size and MIME limits (the upload route assumes 20 MB).
- The real Storage API's policy requirements, and that hosted `postgres` can drop these policies and revoke the grants.
- Supabase's real default grants, including MAINTAIN on PostgreSQL 17.

## Open follow-ups

- **Canonical-path read hardening (deferred).** Requiring the first path segment to equal the row's `company_id` in the read policy would neutralise any pre-existing forged row. It first needs the live query above to confirm every existing path is canonical.
- **`policy_documents.updated_at`.** The extraction service writes `updated_at` on every status update, but no migration creates that column on `policy_documents`, and `types/database.ts` does not list it. Unrelated to 026. Check whether the live table has the column; if it does not, extraction status updates fail.
- **Company-assets bucket.** Admins still have a `FOR ALL` write policy there, although nothing in the application uses the bucket (Stage A4.2).
