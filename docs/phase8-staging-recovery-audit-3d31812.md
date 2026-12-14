# Phase 8 Staging recovery audit: 3d31812

**Status: RECOVERY STATUS UNKNOWN**

Nothing local shows whether Staging (`uyblrfweabzagxrpyvzr`) has scheduled backups or
PITR, what its recovery window is, or that a restore has ever been tested. Only the
Supabase dashboard can show this (see "Manual verification"). This audit used local
files only. It made no Supabase connection, ran no SQL, and didn't read `.env.local`.

## Scope

| Item | Value |
| --- | --- |
| Commit | `3d318125fbc1c726d039c65f216e70c5f039f778` (`feat/phase8-durable-ai-jobs`, no tracked changes) |
| Target | Staging `uyblrfweabzagxrpyvzr`. Production `mixawnnpfjosqjvfmxd` is out of scope and must not be touched |
| Assessed | 2026-10-26 (SAST, UTC+02:00) |

## Local evidence

| Source | What it says | What it proves for Staging |
| --- | --- | --- |
| `docs/disaster-recovery.md` (commit `c577ebe`) | Generic **production** runbook. Says automated backups "depend on selected plan" (L8), PITR is optional (L9), "Confirm current Supabase plan backup behavior before production launch" and "Record verified RPO and RTO values" (L14-15), and a restore drill should run quarterly (L16) | **Nothing.** There are no recorded plan, backup schedule, PITR state, RPO/RTO or drill results, and it doesn't mention Staging |
| `docs/production-security-checklist.md:71-73` | "Backup capabilities verified…" and "Restore runbook validated" are checklist items | Unchecked requirements, not evidence |
| `docs/incident-response.md:56-58` | Points to the DR runbook for database corruption | Nothing |
| `docs/security-final-report-phase7j.md:57-59` | "Added disaster recovery runbook" | Shows the runbook exists, not that backups do |
| `supabase/config.toml` (untracked), `supabase/.temp/*` | Local CLI config; the linked ref is Staging, Postgres 17 | No plan, backup or PITR information. That isn't stored locally |
| Phase 8 reports (`phase8-*-3d31812.md`), `phase8-staging-preflight.sql` | Tests, lint, type-check and preflight | No backup or recovery information |

**No backup, PITR, logical dump, restore or drill evidence exists locally.**

## What 014–017 touch, and why it matters

- They change only the database: `public.ai_generation_jobs` and
  `public.generated_content`, plus functions, policies, grants, indexes, a trigger,
  and four `supabase_migrations.schema_migrations` rows if applied with the CLI.
- They don't touch Storage objects, `storage.*`, `auth.*` or other tables.
- Data updates in 016/017 are expected to affect 0 rows on Staging, based on the
  preflight (checks 5a, 6a and 7 empty). That holds only while the freeze holds.
- None of the files has a down migration.

So the recovery that matters here is **schema and data recovery for two tables**. A
full-project restore would also roll back everything else written to Staging after
the restore point.

## Database recovery vs Storage recovery

This is my understanding of Supabase behaviour. Confirm it against the dashboard and
current Supabase documentation.

- **Database (scheduled backups or PITR).** A restore covers the whole Postgres
  database (all schemas, including `auth` and `storage` metadata), not individual
  tables. It's done **in place** on the project, with downtime, and discards every
  write after the restore point.
  - Scheduled backups restore to the backup's timestamp, normally daily, so the
    restore point is at best the last backup **before** the migration, not the moment
    before it.
  - PITR restores to a chosen second inside the retention window.
  - Which of these Staging has depends on its plan and add-ons, which aren't known.
- **Storage objects** (files in buckets such as policy documents, certificates and
  company assets, per `docs/disaster-recovery.md:10`) are **not** in database backups.
  A restore brings back object *metadata* (`storage.objects` rows), not the files.
  Phase 8 doesn't touch Storage. But if a full restore were needed, files uploaded
  after the restore point would lose their metadata rows, and files deleted after it
  wouldn't come back.

## Can Staging be restored to a known point before 014?

**Unknown.** Possible outcomes, depending on the dashboard:

| Dashboard state | Recovery point before 014 | Assessment |
| --- | --- | --- |
| PITR enabled, window covers the rollout time | Any second just before 014 starts | Available but unverified until a drill or restore-to-new-project test |
| Scheduled backups only | Time of the latest backup before the rollout | Available but coarse; acceptable only if no relevant writes happen between that backup and 014 (the freeze) |
| No backups (e.g. plan without them) | None from the platform | **Blocked** until a logical dump is taken (below) |

### Fallback that doesn't depend on the platform

Whatever the dashboard shows, before 014 an operator can take a **logical dump** of
the affected objects:
- schema plus data of `public.ai_generation_jobs` and `public.generated_content`;
- the existing grants and policies on both tables;
- `supabase_migrations.schema_migrations`.

Use `pg_dump` or `supabase db dump` against Staging only. A dump reads and doesn't
change the database. It needs Staging credentials, and the output contains tenant
data, so store it encrypted and outside the repository. With 0 rows expected to
change, this dump plus a hand-written reverse script is a more precise recovery path
for Phase 8 than a whole-project restore. This audit didn't create a dump.

## Manual verification (dashboard; read-only, no restore)

1. Open `https://supabase.com/dashboard/project/uyblrfweabzagxrpyvzr`. **Confirm the ref
   in the URL and the project name are Staging before continuing.** Don't open
   `mixawnnpfjosqjvfmxd`.
2. **Plan:** Organization → Billing (or the plan badge). Record the plan name.
3. **Scheduled backups:** Project → Database → **Backups** → *Scheduled backups*.
   Record whether backups are listed, how many, and the newest timestamp with its
   timezone. Record whether the page says backups aren't available on this plan.
4. **PITR:** on the same page, the *Point in Time* tab, and Project Settings →
   **Add-ons** → Point in Time Recovery. Record enabled or disabled, the retention
   period, and the earliest and latest recoverable times shown.
5. **Restore options:** note whether restore is offered in place only, or also to a new
   project. **Don't click Restore**, and don't change add-ons or the plan.
6. **Storage:** Project → Storage. Record the bucket names and, if shown, object
   counts. Confirm that no backup covers objects, or record any separate
   Storage-backup arrangement.
7. **Ownership:** who in the organization can restore. The runbook needs two-person
   approval (`docs/disaster-recovery.md:29`).
8. Record the results (no secrets) in this report or a follow-up, with date, time and
   timezone, and who checked.

### Deciding the final status

| Status | Required evidence |
| --- | --- |
| RECOVERY VERIFIED | A backup or PITR window covering the rollout time, **and** a successful restore drill or restore-to-new-project test of Staging with recorded results |
| RECOVERY AVAILABLE BUT UNVERIFIED | Dashboard shows a usable backup or PITR window (or a fresh logical dump exists), but no restore has been tested |
| RECOVERY BLOCKED | No platform backup or PITR **and** no logical dump |
| RECOVERY STATUS UNKNOWN | Current state: no dashboard evidence and no dump |

## Recommendations before authorizing 014

1. Complete the manual verification above.
2. Take a logical dump of the two tables, their grants and policies, and the migration
   history, regardless of PITR, and record its timestamp.
3. If PITR is enabled, write down the exact time just before 014 starts as the target
   restore point.
4. Keep the freeze from the preflight (R2) in place, so the restore point and dump
   stay valid.
5. Don't treat recovery as verified until a restore has actually been exercised.

**RECOVERY STATUS UNKNOWN**
