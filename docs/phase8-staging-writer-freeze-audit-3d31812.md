# Phase 8 Staging writer freeze audit: 3d31812

**Status: FREEZE NOT VERIFIED**

Several writers have a target or running state that local files can't establish:
- any deployment that may be connected to Staging;
- direct API access by Staging users;
- service-role key holders;
- dashboard users;
- database webhooks.

The absence of scheduled jobs or Edge Functions doesn't establish a freeze.

| Item | Value |
| --- | --- |
| Commit | `3d318125fbc1c726d039c65f216e70c5f039f778` (`feat/phase8-durable-ai-jobs`, no tracked changes) |
| Target | Staging `uyblrfweabzagxrpyvzr`. Production `mixawnnpfjosqjvfmxd` is out of scope |
| Assessed | 2026-10-26 (SAST, UTC+02:00) |
| Method | Source and configuration inspection. A local process and container listing (keyword match only). Supabase URL lines in local env files compared by ref, with only the category printed. No connection, query, script, test or app run; no secret printed |

## 1. Affected tables and why freezing them matters

The snapshot fingerprints cover `ai_generation_jobs`, `generated_content` and
`content_reviews`. Migrations 014–017 change `ai_generation_jobs` and
`generated_content`. Any write to these tables between the snapshot and migration
makes the snapshot stale. Writes to other tables (policy documents, certificates,
Storage) don't affect the Phase 8 fingerprints. They do matter if a full-project
backup restore ever becomes necessary.

## 2. Application writers (Next.js server code)

All of these write with the service-role client (`supabaseAdmin`) unless marked *user
client*.

**Target:** whichever Supabase project the deployment's `NEXT_PUBLIC_SUPABASE_URL` names
(`lib/supabase/admin.ts:3`, `client.ts:3`, `server.ts:26`, with
`https://placeholder.supabase.co` as the fallback). **No local file can show which
deployment, if any, points at Staging.**

**Status:** unknown for every row. That depends on whether a Staging-connected
deployment exists and is reachable.

| Route / function | Modifies | Triggered by | Code |
| --- | --- | --- | --- |
| `POST /api/ai/generate` → `createAiGenerationJob` / `requestHeldJob` | `ai_generation_jobs` (insert; set `generation_requested_at`), `audit_logs` | Admin request | `app/api/ai/generate/route.ts:90`; `services/ai/ai-job.service.ts:327,397,247` |
| `main` version of the same route → also `void processAiGenerationJob` | `ai_generation_jobs`, `generated_content`, `ai_usage_records`; AI provider cost | Admin request, on any deployment running `main` | `git show main:app/api/ai/generate/route.ts` line 98 |
| `POST /api/policies/[policyId]/documents/upload` | Storage `policy-documents` (upload or remove), `policy_documents` (insert; `processing_status` updates), `ai_generation_jobs` (QUEUED) | Admin upload | `upload/route.ts:82,92,105,123`; `document-analysis.service.ts:45,74,86` |
| `POST /api/ai/content/[contentId]/review` → approve / reject / publish | `generated_content.status` (*user client*), `content_reviews` (insert) | Admin review | `services/ai/ai-review.service.ts:36,45,63,72,94` |
| `POST /api/ai/content/[contentId]/regenerate` → `regenerateGeneratedContent` | `generated_content` (insert), `audit_logs`; AI cost | Admin request | `ai-review.service.ts:115,136` |
| `POST /api/cron/process-ai-jobs` → `processQueuedAiGenerationJobs` (**HEAD only**) | RPCs `claim_…`, `advance_…`, `complete_…`, `fail_…` → `ai_generation_jobs`, `generated_content`; AI cost | `CRON_SECRET` caller | `ai-job.service.ts:100,224,741,906`. Not on `main`, and no committed scheduler calls it. You report this branch isn't deployed (unverified here) |
| `POST /api/certificates/[id]/reissue` → `reissueCertificate` → `issueCertificate` | `certificates` (insert/update), Storage `certificates`, `audit_logs` | Admin request | `certificate.service.ts:214,257,284`; `certificate-storage.service.ts:7`. Reissue is the **only** issue path |
| `POST /api/certificates/[id]/revoke` → `revokeCertificate` | `certificates.status` | Admin request | `certificate.service.ts:434` |
| Cron routes `daily-missions`, `risk-analysis`, `deadline-reminders`, `certificate-expiry`, `process-notifications`, `weekly-summary` | Missions, notifications and deliveries, `certificates` expiry, `cron_job_locks`; email; AI cost (risk analysis) | `CRON_SECRET` caller (§3) | `services/automation/*`, `notification-queue.service.ts`, `scheduler.service.ts:32,64,100` |
| Admin, employee and campaign routes; `/api/employee-invitations/accept`; `/auth/confirm` | Campaigns, participants, modules, profiles, departments, invitations | Admin or user request | `campaign-management.service.ts`, `employee-provisioning.service.ts`, `employee-invitation.service.ts` |

Not Phase 8, but they write to Staging if deployed against it: `company.service.ts:31`
is used by the admin dashboard service. `profile.service.ts`,
`department.service.ts` and `notification.service.ts` have write functions that no
current code imports.

**Verified:** no server actions (`"use server"`), and no browser-side Supabase writes
in `app`, `components`, `hooks`, `providers` or `features`.

## 3. Scheduled and automated callers

| Caller | Evidence | Target provable locally? | Status |
| --- | --- | --- | --- |
| GitHub Actions `.github/workflows/safetyxp-scheduler.yml` (6 jobs, schedules `0/15/30/45 5 * * *`, `*/15 * * * *`, `0 6 * * 1`) | POSTs to `https://app.safetyxp.co.za/api/cron/<job>`. **No `process-ai-jobs` job.** Identical on `main` and HEAD | No. You report Vercel Production uses Production Supabase. That `app.safetyxp.co.za` is that Production deployment hasn't been confirmed | **Active**, and believed to write Production, not Staging. Mapping unverified. Do not modify |
| Vercel crons | `vercel.json` has none | n/a | Not configured in repo. Dashboard not checked here |
| Vercel Preview / Development deployments | `.vercel/repo.json` links project `safetyxp`. Preview builds use Preview environment variables | No | **Unknown.** This branch has no upstream locally, and you report it isn't deployed. Any other preview that uses Staging variables would be a writer |
| Supabase `pg_cron` | No `pg_cron` in the repo's SQL | n/a | **Reported disabled** (dashboard, by operator). Not independently verified |
| Supabase Edge Functions | No `supabase/functions` directory | n/a | **Reported none deployed.** Not independently verified |
| Supabase database webhooks / `pg_net` | None in the repo's SQL | n/a | **Unknown.** None found in the sections inspected; absence not proven |

## 4. Direct and manual writers outside the application

| Writer | What it can modify | Trigger | Target provable? | Status |
| --- | --- | --- | --- | --- |
| Any Staging **admin user** calling the Supabase REST or Storage API directly with the public key and their own session | Under the current (pre-015/016) RLS and default grants: `ai_generation_jobs` (004 policy `FOR ALL`), `generated_content` and `content_reviews` (002 `FOR ALL` admin policies), Storage uploads permitted by the bucket policies | Manual or scripted HTTP | n/a (always Staging) | **Unknown.** App-level controls don't stop it. Needs communication, or a temporary revocation, which would be a database change outside this audit |
| **Service-role key holders**: people, other repositories, CI secrets, tools | Everything (bypasses RLS) | Manual or automated | No | **Unknown** |
| **Supabase dashboard** users (Table Editor, SQL Editor, Storage UI) | Everything | Manual | n/a | **Unknown** |
| `npm run test:security:live` (`scripts/security/live-rls-penetration.mjs`) | 3 companies, policies, campaigns, `policy_documents`, `certificates`, missions, notifications, XP, Storage (then cleans up) | Manual. Variables come from the environment only; the target guard permits **only** `uyblrfweabzagxrpyvzr` | Target is guarded to Staging | **Not running on this machine now** (§5). Must not run during the freeze |
| `npm run provision-company` (`scripts/provision-company.ts`) | Companies, admin profile, invitation, audit | Manual. Loads `.env*` through `loadEnvConfig` | Via `.env.local`: other or unknown project, **not Staging**. Would be Staging only if Staging values were supplied explicitly | Not running now |
| `diagnose-resend-direct.ts`, `test-resend-auth.ts`, `scripts/verify-openai-config.ts` | Email or OpenAI only, no Supabase writes | Manual | n/a | Not running now |

## 5. Local machine state (verified at audit time)

- **Processes:** 2 `node.exe` processes, started 16:24, with no keyword matches (`next`,
  `tsx`, `live-rls`, `provision-company`, `process-ai-jobs`, `supabase`, the
  Resend/OpenAI scripts) and not started from this repository.
- **Containers:** a **local** Supabase stack (`supabase_*_xp1`, local Postgres
  17.6.1.166). It runs on this machine and doesn't write to Staging.
- **Environment files** (ref comparison only):
  - `.env.local` → an **other or unknown** project (neither Staging nor Production);
  - `.env.staging.local` → **Staging**;
  - `.env.example` → other.
  Next.js loads only `.env`, `.env.local` and `.env.<development|production|test>[.local]`,
  so it never loads `.env.staging.local` itself, and nothing in the repository
  references that file. Anything that explicitly sources it, copies it, or exports its
  values would target Staging.
- This is a point-in-time observation. It doesn't show that the machine stays inactive
  during capture.

## 6. What decides the target, and what can be proven locally

- **Deployed app:** the Vercel environment variables of each environment. These can't be
  proven locally.
- **Local Next.js:** `.env.local`, which is **not** Staging (category check only).
- **Live RLS test:** the shell environment plus a hard-coded Staging-only allowlist.
- **Provisioning and diagnostic scripts:** `.env*` through `loadEnvConfig`, i.e.
  `.env.local` (not Staging).
- **Direct API, service-role and dashboard writers:** inherently Staging when they use
  Staging credentials. They can't be verified locally.

## 7. Required to reach FREEZE VERIFIED

1. **Vercel**, read-only: for every environment and deployment, check whether
   `NEXT_PUBLIC_SUPABASE_URL` contains `uyblrfweabzagxrpyvzr` (compare the ref only). Map
   `app.safetyxp.co.za` to its environment. List preview deployments.
   - For any deployment on Staging: apply Deployment Protection, or confirm it is
     disabled, for the whole freeze window.
   - Set `AI_PROVIDER=mock` there, recording the previous value.
2. **People:** have the freeze owner notify every Staging admin and every service-role
   key holder, and get an acknowledgement. Name the dashboard users allowed during the
   window (snapshot operator only).
3. **Supabase Staging dashboard:** re-confirm that `pg_cron` is disabled, there are no
   Edge Functions, and there are **no database webhooks** (Database → Webhooks;
   Integrations).
4. **Evidence of no writes:** in Supabase Logs (API/Postgres), confirm no writes to
   `ai_generation_jobs`, `generated_content`, `content_reviews`, `policy_documents` or
   Storage since the freeze start. The capture procedure's before/after fingerprints
   then prove no change *during* capture.
5. **This machine:** don't run `test:security:live`, `provision-company`, `next dev`
   or `next start`, or anything that sources `.env.staging.local`, until the snapshot
   and migration window closes.
6. **GitHub Actions:** leave it as it is. Confirm that `app.safetyxp.co.za` is the
   Production deployment. If it turns out to be Staging-connected, the decision returns
   to the owner; don't modify it from here.

Until items 1–4 have evidence, every app route, direct-API, service-role and dashboard
writer stays **unknown**.

**FREEZE NOT VERIFIED**
