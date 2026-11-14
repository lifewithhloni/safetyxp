# Phase 8: legacy AI generation jobs

Migration `017_phase8_legacy_job_safety.sql` keeps the durable AI worker from paying
to process work that nobody asked for, or work that may already have produced
content. This page covers what the migration does to existing jobs and how to
resolve the jobs it reports.

Run everything below with the service-role key (for example in the Supabase SQL
editor of a **local** project). The functions are not callable by `anon` or
`authenticated`.

## What 017 changes automatically

| Existing job | What happens | Why |
| --- | --- | --- |
| `QUEUED`, never claimed | Held: `generation_requested_at` stays `NULL`, so the worker never claims it. `last_message` becomes "Awaiting a generation request." | Before Phase 8 nothing processed these (mostly document uploads). Processing them all now would bill AI generation for every historical upload. |
| `QUEUED` retry (claimed before) | Marked as requested and processed normally. | It was already claimed by the 014 worker protocol. |
| `ANALYZING` / `GENERATING` / `VALIDATING` with no lease, idle 30+ minutes | `CANCELLED`, `closed_reason = 'legacy_interrupted'`. | The old fire-and-forget code was interrupted; it may already have saved content without a `job_id`, so regenerating could duplicate it. |
| `READY_FOR_REVIEW` whose content has no `job_id` | Unchanged. Listed by the reconciliation report. | The link between job and content cannot be proven automatically. |

The migration prints these counts as `NOTICE`s. Nothing is deleted.

A held job is released when an admin calls `POST /api/ai/generate` for that
document: the same job is marked as requested (and an "AI Generation Requested"
audit entry is written) instead of a duplicate being created. Uploading a document
never requests generation by itself.

## Reconciliation report

```sql
select * from public.ai_generation_legacy_reconciliation();
```

Each row is a legacy job: a `READY_FOR_REVIEW` job with no linked content, or a job
closed as `legacy_interrupted`. `candidate_content_ids` lists unlinked content for
the same company, policy, and source document, created at or after the job, that is
not a per-item regeneration copy. The `recommendation` column is advisory only:

| Recommendation | Meaning | Suggested action |
| --- | --- | --- |
| `link_candidates` | Exactly nine candidates, one per content type, not shared with another legacy job. | Verify, then link (below). |
| `close_no_content` | `READY_FOR_REVIEW` but no candidate content exists. | Close (below). |
| `manual_review` | Candidates are missing, extra, or shared. | Inspect the content rows; link a verified set or close. |
| `review_existing_content_before_regenerating` | An interrupted job that left content behind. | Review that content (it is still reviewable through the content endpoints) before an admin requests generation again. |
| `no_content_found` | An interrupted job that left nothing. | Nothing; an admin may request generation again. |

The report changes nothing.

## Resolving a `READY_FOR_REVIEW` legacy job

These jobs block new generation for their document until resolved. Resolve one job
at a time, after checking the candidate rows:

```sql
select id, content_type, status, created_at, content
from public.generated_content
where id = any ('{...candidate_content_ids...}'::uuid[]);
```

**Link** the verified set. The function accepts exactly nine unlinked, original
(non-regenerated) rows, one per content type, for the job's own company, policy, and
document, and otherwise changes nothing. After linking, the job's status follows
the review state of those rows (migration 016): it stays `READY_FOR_REVIEW` while
any row is pending, and becomes `APPROVED`, `PUBLISHED`, or `REJECTED` once review
completes.

```sql
select public.link_legacy_ai_job_content('<job id>', '{<nine content ids>}'::uuid[]);
```

**Or close** the job, when there is no matching content or you choose not to link.
The job becomes `CANCELLED` (`closed_reason = 'legacy_closed_manually'`); its content
rows are left exactly as they are, and a new generation may be requested.

```sql
select public.close_legacy_ai_generation_job('<job id>');
```

## Timeouts and retries

- The worker gives each job a 240-second budget inside the 300-second cron route,
  and only claims a job while a full budget still fits in the run. A job that runs
  past its budget fails without retry ("Generation exceeded its time budget"),
  because a document that is too slow would only time out again at full cost.
- If the platform kills a run, the job's lease expires. The worker recovers an
  expired lease once; a second expiry ends the job as `FAILED` with
  `closed_reason = 'repeated_lease_expiry'`. A deterministic hard timeout therefore
  costs at most two runs.
- Ordinary failures still retry up to three attempts with backoff (migration 014).
