# Phase 8 freeze readiness checklist: 3d31812

**The checklist is complete. Snapshot capture is still blocked** by items A1–A10.
Migrations 014–017 remain unauthorized. A9 and A10 come from the reference audit in
section D (2026-11-01).

Sources:
- `docs/phase8-staging-writer-freeze-audit-3d31812.md` (FREEZE NOT VERIFIED)
- `docs/phase8-final-staging-snapshot-procedure-3d31812.md` (READY FOR REVIEW)
- `docs/phase8-staging-recovery-audit-3d31812.md` (RECOVERY STATUS UNKNOWN, before the
  dashboard facts below)

Commit `3d318125fbc1c726d039c65f216e70c5f039f778`. Project references were re-checked
on 2026-11-01. The Production reference has a discrepancy (section D1, item A9).

Type key: **H** = human acknowledgement, **D** = dashboard observation, **O** = command
run by the authorized operator.

## Completed

- Snapshot procedure written; inventory derived from 014–017; abort conditions defined.
- Client tools: `pg_dump`, `pg_restore` and `psql` 17.11, via the Docker `postgres:17` image.
- Snapshot directory exists, is outside the repository, and its ACL is limited to
  SYSTEM, Administrators and the operator.
- Staging scheduled backups are visible (latest observed 2026-10-26 03:13:56 UTC). PITR
  is not enabled.
- Staging `pg_cron` is disabled. No deployed Edge Functions are visible.
- Vercel Production uses the Production Supabase project. The Phase 8 branch isn't
  deployed or merged. Migrations 014–017 aren't applied.
- No writer process from this repository was running locally when audited.
- The 3 ten-byte `certificates` objects are identified as security-test leftovers. They
  stay untouched.
- The GitHub Actions scheduler is documented and **stays unchanged** (no action needed).

## A. Before capture (any time before the capture session)

| # | Item | Type | Done when |
| --- | --- | --- | --- |
| A1 | **Device encryption complete.** It was `3` (encrypting) on 2026-10-26 | O + D | P1 reads `1` **and** Settings → Device encryption shows On/complete |
| A2 | **Staging writer freeze, people:** the freeze owner notifies every Staging admin and every service-role key holder; the dashboard users allowed during the window are named (snapshot operator only) | H | Written acknowledgements, plus the freeze start time (UTC) |
| A3 | **Staging writer freeze, deployments:** no deployment connected to Staging is live and reachable during the window, or it is protected (Deployment Protection). If one exists, `AI_PROVIDER=mock` is set and the previous value recorded | D + H | Owner records the observation. Vercel Production and GitHub Actions are untouched |
| A4 | **Database webhooks:** none found so far, but absence not proven | D or H | Confirmed none, **or** written acceptance of the residual risk |
| A5 | **Local machine:** no `next dev`/`next start`, `test:security:live`, `provision-company`, or anything that sources `.env.staging.local`, until the window closes | H | Operator acknowledgement |
| A6 | **Expected corroboration values:** the 3 test-company IDs and the certificate object names from the earlier read-only query, written down for P6 | H | Values written into the run notes |
| A7 | **Second protected location** chosen (a separately encrypted medium) | H | Location recorded |
| A8 | **Second-person review** of the snapshot procedure | H | Reviewer sign-off |
| A9 | **Production reference confirmed** (D1). Read the exact Production ref from the Supabase dashboard URL and from Vercel → `safetyxp` → Settings → Environment Variables → Production `NEXT_PUBLIC_SUPABASE_URL` | D | Both values recorded character by character. The owner decides how to correct the docs and the P4/P5 guard string |
| A10 | **Preview environment confirmed** (D3, D4). In Vercel → `safetyxp` → Settings → Environment Variables, record which Supabase ref the Preview `NEXT_PUBLIC_SUPABASE_URL` uses. In Deployments, check whether a Preview exists for `fix/certificate-verification-status`, and whether it's protected | D | Values recorded. If Preview uses Staging, A3 applies to every live Preview deployment |

## B. Immediately before and during capture (same session, in order)

| # | Item | Type | Done when |
| --- | --- | --- | --- |
| B1 | Freeze still in effect: Supabase logs show no writes to `ai_generation_jobs`, `generated_content`, `content_reviews`, `policy_documents` or Storage since the freeze start | D | Observation recorded. P7 records the freeze start |
| B2 | Latest scheduled backup shown as successful | D | Time recorded in P7 |
| B3 | Staging pooler host from the dashboard; password from a trusted Staging source | O | P4 completes; the built-in guard passes |
| B4 | Procedure files saved and hashed, matching the reviewed text | O | P3 hash list kept |
| B5 | Identity, metadata and schema checks | O | P5 exits 0; M1–M7 match the expected results (any difference is a STOP) |
| B6 | Corroboration matches A6 | O | P6 output matches |
| B7 | Capture | O | P8 exits 0; every step `0`; before/after fingerprints equal |
| B8 | Offline verification, second copy, credentials removed | O | P9 exits 0 with the host checksum cross-check OK; P10 verified; P11 done |

## C. Before migrations 014–017 (not required for capture)

| # | Item | Type |
| --- | --- | --- |
| C1 | Disposable restore test of the dumps (throwaway local Postgres 17, never Staging or Production); catalog CSVs and fingerprints match | O |
| C2 | Reverse-migration script (017 → 014) written, reviewed by two people, and tested in the disposable copy | O + H |
| C3 | Signed recovery decision: primary path = reverse script plus correction of only the rows that changed; fallback = scheduled backup, accepting that every write since it is lost project-wide and Storage files aren't restored; who may trigger recovery | H |
| C4 | Migration method chosen (Supabase CLI or SQL Editor, never mixed); history corrected only with the same tool | H |
| C5 | Freeze still in effect, and preflight checks 00–8 re-run **immediately before** 014 | O + D |

Recovery is **available but unverified** (scheduled backups exist, no restore has been
tested) until C1–C3 are done.

## D. Reference and writer audit: 2026-11-01 (read-only)

**Method:** local file, git metadata and Vercel CLI cache inspection. There was no
database connection, network call, Vercel API call, script run, push, deploy, or env
change. Only refs and hostnames were printed, never secrets. **No discrepancy below
has been resolved.**

### D1. Supabase project references

| Source | Ref | Length | Label |
| --- | --- | --- | --- |
| `.env.staging.local` (`NEXT_PUBLIC_SUPABASE_URL` host) | `uyblrfweabzagxrpyvzr` | 20 | Staging |
| `supabase/.temp/project-ref`, `linked-project.json`, `pooler-url` | `uyblrfweabzagxrpyvzr` | 20 | `"SafetyXP Staging"` (CLI link) |
| `scripts/security/live-rls-target.mjs` allowlist | `uyblrfweabzagxrpyvzr` | 20 | Staging |
| Phase 7/8 docs and security results | `uyblrfweabzagxrpyvzr` | 20 | Staging |
| `.env.local` (`NEXT_PUBLIC_SUPABASE_URL` host) | `mixawnnpfjosqjvfmxod` | 20 | Production (by convention, not verified) |
| `.env.example` | `mixawnnpfjosqjvfmxod` | 20 | Template |
| Phase 8 docs: writer-freeze audit (l.17), recovery audit (l.15, l.94), snapshot procedure (l.12, l.117, l.219, l.493) | `mixawnnpfjosqjvfmxd` | **19** | Production, "previously confirmed" |
| `vercel.json`, `.vercel/repo.json` | none | n/a | `.vercel/repo.json` links Vercel project `safetyxp` (`prj_argQSxOa4gb0RDsvVnAUMPn70F8g`, team `team_jTGmEy1KrJLaSFUeOIl1Hz5I`). It holds no env values |

All Staging references agree.

### D2. Production reference discrepancy

- **Confirmed:** `.env.local` and `.env.example` use `mixawnnpfjosqjvfmxod`. The Phase 8
  docs use `mixawnnpfjosqjvfmxd`, which is the same string with the `o` before the
  final `d` missing.
- **Confirmed:** the 19-character form doesn't appear in any config file, script, or git
  history (`git log --all -p`). It exists only in the three untracked Phase 8 docs. No
  local artifact records the Vercel Production value it was supposedly confirmed
  against.
- **Confirmed:** every other Supabase ref in this repo has 20 lowercase characters.
- **Inference, not verified:** the 19-character form is probably a transcription error
  in the docs, not a different project. Only the dashboards can show the real value
  (A9).
- **Safety impact, confirmed by reading the text:** the snapshot procedure's
  secondary guards (`docs/phase8-final-staging-snapshot-procedure-3d31812.md` l.117,
  l.219, l.493) abort on `mixawnnpfjosqjvfmxd`. If the real Production ref is the
  20-character form, **these Production-detection guards can never fire.** The primary
  guards still hold, because they require `postgres.uyblrfweabzagxrpyvzr` and abort
  otherwise. Until A9 is resolved, treat the procedure as having a single working
  target guard. The procedure text hasn't been changed.

### D3. Can Vercel Preview environment variables be inspected locally?

**No. Dashboard verification is required (A10).**
- `.vercel/` contains only `repo.json` and `README.txt`. There is no `project.json` and no
  pulled `.env.*` file. `.gitignore` excludes `.vercel` and `.env*`.
- No `.env.preview*` or `.env.production*` file exists in the repo root.
- The Vercel CLI is installed globally, and `%APPDATA%\com.vercel.cli\Data` contains
  `auth.json` and `config.json` (a current team and a cached team slug). These hold no
  project env data. `auth.json` was not opened.
- `vercel env ls preview` would list variable names only, but it calls the Vercel API,
  so it wasn't run. `vercel env pull` writes decrypted secrets to disk and must not be
  used for this check.

### D4. Could a Preview deployment use Staging credentials?

**Possibly. This can't be ruled out locally.**
- **Confirmed:** `fix/certificate-verification-status` exists on `origin` at `9a28412`
  (local and remote are level, 0 ahead and 0 behind). It is 3 commits ahead of
  `origin/main` and touches only `app/verify/[verificationCode]/page.tsx` and
  certificate verification service and tests. It carries no migrations and no
  `process-ai-jobs` route.
- **Confirmed:** `feat/phase8-durable-ai-jobs` has no remote branch.
- **Unknown:** whether the `safetyxp` Vercel project has Git integration enabled for
  Preview builds. If it does, pushing `fix/certificate-verification-status` created a
  Preview deployment.
- **Unknown:** which Supabase project the Preview env vars point at. The app reads
  `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SECRET_KEY` (writer-freeze audit §2). If
  Preview uses Staging, any reachable Preview is a Staging writer: sign-in, admin
  routes, uploads, certificate reissue or revoke, and cron routes for anyone holding
  `CRON_SECRET`.
- **Unknown:** whether Deployment Protection is on for Previews.

### D5. GitHub Actions scheduler destination

| Statement | Status |
| --- | --- |
| The workflow is byte-identical on `main`, `origin/main`, `origin/fix/certificate-verification-status`, `feat/phase8-durable-ai-jobs` and the worktree (blob `6251007`) | Confirmed |
| The default branch is `main`, so scheduled runs use `main`'s copy | Confirmed (`origin/HEAD` → `origin/main`); GitHub behavior |
| All 6 jobs POST to `https://app.safetyxp.co.za/api/cron/<job>` with header `x-cron-secret` from repo secret `SAFETYXP_CRON_SECRET`. No job targets `process-ai-jobs` | Confirmed |
| The routes check `x-cron-secret` against server env `CRON_SECRET` (`services/automation/scheduler.service.ts:133-139`), and all 6 routes exist on `main` | Confirmed |
| `app.safetyxp.co.za` is the Vercel Production deployment of `safetyxp` | **Assumption.** No local file maps the domain to a Vercel project or environment |
| That deployment uses Production Supabase | **Assumption**, based on operator report. Which Production ref it uses is subject to D2 |
| The workflow is enabled and the repo secret is set | **Unknown.** It needs the GitHub Actions page |
| The scheduler writes to Staging | Not indicated by any local evidence. It is excluded only if both assumptions above hold |

The scheduler stays unchanged, as already agreed.

**CHECKLIST READY**
