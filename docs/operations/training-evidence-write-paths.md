# Training Evidence Write Paths

Migration `024_training_evidence_write_lockdown.sql` closes security finding S1: company administrators could write training evidence directly through the Supabase API and so fabricate completions, scores, XP and certificates.

This page records who may write each evidence table, and through which path.

## The rule

Training evidence is written only by trusted server-side code using the service role. Client roles (`anon` and `authenticated`, which includes every logged-in employee and administrator) can read evidence according to the read policies, but cannot create, change or delete it.

The one exception is campaign assignment, described below.

## Tables

| Table | Client SELECT | Client writes | Server-side writer today |
| --- | --- | --- | --- |
| `certificates` | Owner, or admins of the company | None | `services/certificates/certificate.service.ts` (issue, finalize, fail, revoke, reissue) via `supabaseAdmin` |
| `employee_xp` | Owner, or admins of the company | None | None yet |
| `mission_progress` | Owner, or admins of the campaign's company | None | None yet |
| `daily_missions` | Owner, or admins of the campaign's company | None | None yet (the cron job reads only) |
| `quiz_answers` | Owner, or admins of the company | None | None yet |
| `scenario_answers` | Owner, or admins of the company | None | None yet |
| `campaign_participants` | Company members, limited by profile visibility | Admin INSERT of `campaign_id` and `employee_id` only | Assignment: `services/admin/campaign-management.service.ts` as the admin |

"None yet" means no production code writes the table today. The employee learning flow (mission completion, answers, scoring, XP) must be built as server-side services that authenticate the employee, validate ownership, company and account status, grade answers on the server, and write with the service role. It must not reintroduce client write grants or policies.

## Campaign assignment

Admins and super admins keep the ability to assign employees of their own company to their company's campaigns:

- `authenticated` has INSERT on `campaign_participants (campaign_id, employee_id)` only.
- The policy "Admins can assign campaign participants" (INSERT only) requires that the caller is an admin or super admin of the campaign's company, and that the assigned profile is an employee of the same company.
- `status`, `completion_percentage`, `completed_at`, `assigned_at` and `id` cannot be supplied, so every assignment starts as `assigned` at 0%.
- The application's upsert with `ignoreDuplicates` becomes `INSERT ... ON CONFLICT DO NOTHING`, which needs no UPDATE privilege. Repeating an assignment is a no-op.
- There is no client UPDATE or DELETE. Progress and completion changes, and removing an assignment, are service-role operations.

## What did not change

- SELECT privileges and every read policy. Admin read access to quiz and scenario answers, previously granted by the removed `FOR ALL` policies, is kept by two new read-only policies.
- The 022 "Active users only" restrictive policies. Deactivated users still see and write nothing.
- The service role's privileges.
- The `campaigns` table and its policies. Admins still configure campaign certificate requirements.

## Rollback

`supabase/rollbacks/024_training_evidence_write_lockdown.rollback.sql` restores the exact pre-024 grants and policies, which **reopens S1**. It refuses to run unless 024 is applied, and runs in a single transaction. Use it only to recover from a defect in 024, then reapply a corrected version.

## Verification

`supabase/tests/training-evidence-rls.test.mjs` (run by `npm run test:migrations` and by Jest through `training-evidence-rls.test.ts`) applies the real migrations to an in-process PGlite database and checks:

- the grants and policies in the catalog;
- that same-company admins, super admins, employees, other companies and `anon` are refused;
- that every viewer reads exactly the same rows as under 001–023;
- assignment, service-role writes and deactivated accounts;
- rollback, reapplication, and rolling back 024 then 023.

These checks need a real Supabase environment before Production:

- Supabase's actual default grants. On PostgreSQL 17 the migration also revokes MAINTAIN, which PGlite (PostgreSQL 16) cannot exercise.
- That supabase-js sends only `campaign_id` and `employee_id` for the assignment upsert. If it sent other columns, assignment would fail with "permission denied".
- The live penetration script (`npm run test:security:live`) does not yet attempt same-company admin evidence writes.

## Open follow-ups

- **Certificate PDF storage.** The migration 006 storage policy "Certificates: admins can write own-company certificates" still lets company admins upload or overwrite certificate PDFs in the `certificates` bucket. This is a separate finding that needs its own inspection and approval.
- **Campaign requirements.** Admins can change a campaign's pass marks and completion requirements. This is intended product configuration, kept unchanged.
