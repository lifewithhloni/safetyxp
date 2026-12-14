# AI Provider Configuration

SafetyXP chooses its AI provider in `services/ai/ai-provider-factory.ts`. The only code that creates a provider and sends provider requests is the durable generation worker (`services/ai/ai-job.service.ts`), and only after a job was claimed with a daily quota reservation. The risk-insight service no longer creates a provider (Stage 1), and the legacy content service was removed (Stage S2.2C). `services/ai/ai-provider-entry-points.test.ts` fails if any other source file creates a provider or calls a provider generation method.

The factory never falls back to the mock provider without being told to. Missing or invalid configuration throws `AIProviderConfigurationError`. Its message starts with `AI provider configuration error:` and names the variables involved. It never includes their values.

## Variables

| Variable | Values | Notes |
| --- | --- | --- |
| `AI_PROVIDER` | `openai` or `mock` | Required. It must match exactly, in lowercase. Any other value is rejected, and the error doesn't repeat the value. |
| `OPENAI_API_KEY` | OpenAI secret key | Required when `AI_PROVIDER=openai`. Server-side only. Never prefix it with `NEXT_PUBLIC_`. |
| `OPENAI_MODEL` | OpenAI model ID | Required when `AI_PROVIDER=openai`. The factory doesn't fill in a default model. |
| `AI_GENERATION_ENABLED` | exactly `true` | The central AI generation kill switch (see below). Anything else, including a missing value, disables AI generation. Server-side only. |
| `AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT` | positive integer (approved: `10`) | Attempts all companies together may start per UTC day (see below). Required. Server-side only. |
| `AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT` | positive integer (approved: `3`) | Attempts one company may start per UTC day (see below). Required. Server-side only. |

Blank or whitespace-only values count as missing.

## Central AI generation kill switch (`AI_GENERATION_ENABLED`)

AI generation runs only when `AI_GENERATION_ENABLED` is exactly `true`. Missing, empty, `false` and every other value (including `TRUE`, ` true`, `1` or `yes`) disable it: the switch fails closed. It is read on every check and has no client-side variant; no request can override it.

While it is off:

- **Generation requests** (`POST /api/ai/generate`) are refused with `503` and `{ "error": "AI generation is currently unavailable.", "code": "ai_generation_disabled" }`. No job is created and no held job is released. Authentication and role checks still come first (401/403).
- **Uploads and extraction retries** keep working. They only create held jobs, which never run until an administrator requests generation.
- **The worker** (`POST /api/cron/process-ai-jobs`) claims nothing, creates no provider and skips the provider configuration check. The route returns `200` with `result.skipped = "ai_generation_disabled"`; this is not reported as a failure.
- **Provider requests:** no provider can be created, and every OpenAI HTTP send (including the SDK's own retries) is refused before it leaves the process, also for a provider constructed directly.
- **A job interrupted mid-run** (the switch went off after it was claimed) is returned to `QUEUED`. Its source pin, request and data are unchanged. Usage of any paid request already made is recorded as usual. Its daily quota reservation is **not** refunded (see the quota section below). Whether the pause uses one of the job's three attempts depends on whether a provider request was sent (Stage S2.2B):
  - *No provider request sent in that attempt* (the switch went off before the first request): the attempt is returned, so such pauses never use up the job's attempts or fail it.
  - *One or more provider requests sent, or possibly sent* (including a request that timed out, failed, or returned no usage): the attempt is kept. The job is re-queued through the normal owner-checked retry path and can be claimed again once AI is re-enabled; if that was its third attempt, it becomes `FAILED` like any other job that used its three attempts.

When it is turned on again:

- jobs that an administrator had already requested resume through the normal worker;
- held jobs stay held until an administrator requests generation;
- nothing is created or released automatically.

### Limitations and emergency procedure

- **Redeploy required.** The value comes from the deployment's environment, so a change applies after a redeploy, not to deployments already running.
- **Immediate stop: revoke or rotate the OpenAI API key** at the provider. That is the emergency fallback while a redeploy is pending. It is **not** a pause: a job that sends a request with a revoked key gets a provider rejection, which is not retried, so the job becomes `FAILED` (it is not returned to the queue) and has used its claim's attempt and daily quota reservation. Jobs are not re-queued automatically: once a valid key is in place, an administrator must request generation again for each affected document.
- **Requests already in flight are not recalled.** A request already sent finishes or ends under the existing limits (60 s request timeout, the job's 240 s deadline and its AbortSignal). No further request starts once the switch is off.
- Set `AI_GENERATION_ENABLED=true` only in an environment where AI generation is deliberately approved. Jest enables it by default (`test/setup/ai-generation-enabled.ts`); kill-switch tests unset it.

## Daily AI attempt quotas (Stage S2.1, migration 035)

Every AI generation attempt starts when the worker claims a job (`claim_ai_generation_jobs`). Each claim reserves one attempt against two daily quotas, atomically, inside the claim's own database transaction:

| Quota | Variable | Approved value |
| --- | --- | --- |
| All companies together | `AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT` | `10` per UTC day |
| Each company | `AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT` | `3` per UTC day |

- **Fail closed.** Both variables are required. Each must be a positive integer written only in digits (no sign, spaces, decimals, exponent or leading zeros) and no larger than 2147483647. If either is missing or invalid, the worker claims nothing, creates no provider and returns 200 with `result.skipped = "ai_quota_configuration_invalid"`; the problem is reported to Sentry by setting name only. There is no default and never an unlimited fallback.
- **UTC days.** Quotas reset at 00:00 UTC (the database clock), not in company local time.
- **What consumes an attempt:** every successful claim, at the moment the claim commits (the reservation and the job update are one transaction). That includes the first attempt, automatic retries, lease recoveries, and attempts of a new job requested after a failed one.
- **What does not:** held jobs (uploads and extraction retries), jobs that are queued but not yet claimed, reuse of an existing active job, a worker run while the kill switch is off (it claims nothing), and a claim transaction that rolls back (nothing of it is kept).
- **A committed claim counts even if no provider request follows.** Examples: the worker stops after claiming (crash, timeout of the platform, lost database response), the source or source-pin checks fail before any request, or the kill switch pauses the job before its first request.
- **No refunds.** A committed reservation is never given back: not for provider failures, timeouts, connection failures (also when no usage was reported), worker crashes, cancellations, failures before any provider request, or kill-switch pauses. Over-counting is intended and conservative. A kill-switch pause before any provider request returns the job's own attempt (out of three), but never the daily reservation.
- **Lease recovery is a new claim.** A job whose worker stopped is claimed again after its lease expires (once only; a second expiry closes it as `FAILED`). That claim uses another daily reservation and another job attempt.
- **No per-document cap.** After a job ends (failed, rejected or approved), an administrator may request generation for the same document again; each new job gets three attempts of its own. Repeated requests are limited only by the global and company daily quotas (and the route's rate limit).
- **Company quota used up:** that company's jobs stay `QUEUED` and are passed over until the next UTC day; other companies' jobs are still claimed. The worker result reports `companyQuotaSkips`: the number of companies found over quota by its claims (each claim counts a company once, however many of its jobs are waiting; the worker adds up its claims). It is a number only; never which company.
- **Bounded job locking (migration 036).** A claim takes one eligible job at a time, oldest first, and stops selecting once its batch is full, so it never locks jobs it does not claim, apart from one waiting job per company found over quota (a job no worker may claim that day). Concurrent workers therefore see the remaining eligible jobs.
- **Global quota used up:** nothing more is claimed until the next UTC day. The worker result has `globalDailyQuotaReached: true`.
- **An empty queue** is reported as `queueEmpty: true`, so it is not confused with a quota stop.
- **Limits are never taken from a request.** The counters are only reachable through the database functions; no API role (`service_role` included) can read or write the counter table directly.

**These are attempt quotas, not token or monetary budgets.** OpenAI prices are not verified in this repository (the rate card is empty and all usage is recorded as unpriced), so no monetary cap exists yet.

### Attempts, reservations, requests, sends and usage

Five different quantities; they are not interchangeable:

| Quantity | Meaning | Bound today |
| --- | --- | --- |
| **Job attempt** | The job's `attempt_count`: one per claim of that job. | 3 per job (a kill-switch pause before any provider request returns one; see above). |
| **Daily quota reservation** | One per successful claim, counted in the global and the company counter for the UTC day. | 10 per UTC day in total, 3 per company. |
| **Logical provider request** | One provider operation of the generation pipeline: analysis, summary, lessons, quiz, scenarios, flashcards, key rules and grounding (learning objectives are derived locally). | Up to 8 per attempt; the pipeline stops at the first failed step. |
| **HTTP send** | One actual transmission to the provider. The OpenAI SDK may retry a failed request once, which is another send. | Up to 2 per logical request (the retry is only allowed while at least 180 s of the job's 240 s budget remain), so at most 16 per attempt. |
| **Billable usage** | Tokens the provider reports for a response. | Not every send is billed, and reporting can be incomplete: a timeout, connection failure or HTTP error may have incurred usage that is never reported. Recorded per attempt in `ai_usage_records`: a completed attempt always (reported, partially reported, or a labelled estimate when nothing was reported); a failed attempt only from usage the provider actually reported, so a failed attempt without reported usage leaves no usage row. |

So the daily attempt quota bounds logical requests (at most 8 per reserved attempt) and HTTP sends (at most 16 per attempt), not tokens or cost. The 8 logical requests are an upper bound, not a guarantee that 8 billable requests happen.

### Current limitations and deferred work

- **No reservation ledger.** The counters are totals per UTC day (global and per company). Operators cannot trace an individual increment back to the claim, job or attempt that made it. Individual reservation records are deferred; reconsider them before production if an auditable reservation history is required.
- **No quota dashboard.** Administrators cannot see quota use: no API role can read the counters, and the worker reports `globalDailyQuotaReached` and `companyQuotaSkips` only in the cron response. Administrative visibility is deferred together with the ledger.
- **Legacy provider path removed (Stage S2.2C, done).** `services/ai/ai-content.service.ts`, which called the provider directly without a quota reservation and had no application callers, was deleted together with its barrel export and its test. The entry-point test above keeps any such path from returning.
- **Usage accounting of a refused SDK retry (Stage S2.2D, not yet done).** When the kill switch refuses the SDK's retry after a real first send, that send is not counted in the attempt's usage record. The job attempt is still kept (Stage S2.2B); only the usage accounting is incomplete.

### Approved policy (Stage S2.2 decisions)

| Decision | Status |
| --- | --- |
| Quota consumed when a job is successfully claimed | Implemented (migration 035) |
| A pause returns the job attempt only when no provider request was sent in that attempt | Implemented (Stage S2.2B, application code; not yet deployed) |
| Committed daily reservations are never refunded | Implemented (no refund path exists) |
| API-key revocation may fail claimed jobs; administrators request generation again | Accepted; current behaviour |
| Reservation ledger and administrative quota visibility | Deferred; revisit before production |
| No per-document generation cap | Current behaviour; the daily quotas are the control |
| Dormant legacy provider path | Removed (Stage S2.2C, application code; not yet deployed) |

**Rollout.** Migration 035 replaces `claim_ai_generation_jobs(uuid, integer, integer)` with a five-argument version that requires both limits. Apply the migration and deploy the matching application code together. Until both are in place the worker claims nothing (the old call fails), which is safe: nothing runs and nothing is spent. Migration 036 replaces only the claim's candidate loop (same signature and result); it needs no application change and can be applied after 035. Roll back in reverse order: `036_ai_generation_claim_bounded_locking.rollback.sql` first, then `035_ai_generation_quotas.rollback.sql`.

## Required configuration at a glance

AI generation needs all of these in the server environment. None has a fallback in a deployed build.

1. `AI_PROVIDER=openai`
2. `OPENAI_API_KEY`: a secret. Set it in the hosting platform only; never commit it.
3. `OPENAI_MODEL`
4. `AI_GENERATION_ENABLED=true`
5. `AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT` and `AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT`

The names are also listed in `.env.example`. That file is git-ignored (`.env*`), so it exists only where it was created.

## Model configuration

- The model is whatever `OPENAI_MODEL` contains. The application has no default model and does not check the name against a list. It must support the Responses API with strict JSON Schema output.
- **Target model: `gpt-6-luna`** (2026-12-07). It replaces `gpt-4.1-mini`, which OpenAI has deprecated (API shutdown announced for 2027-01-14). Set `OPENAI_MODEL=gpt-6-luna` exactly: the reasoning setting below matches only that exact name, not dated snapshots. The direct-construction fallbacks (provider constructor, usage-row label, diagnostics script) also use `gpt-6-luna`; the factory still requires `OPENAI_MODEL`.
- Schemas sent to OpenAI omit `minLength`, which Structured Outputs does not support. Every response is still validated against the full Zod schemas, which keep their non-empty-string checks.
- For exactly `gpt-6-luna` the request sets reasoning effort `none`. Reasoning tokens count toward the output limit, so for any other reasoning model review the limits below first.
- Output token limits per request (`PROVIDER_MAX_OUTPUT_TOKENS` in `services/ai/providers/openai.provider.ts`): analysis 2,000; summary 1,500; lessons 8,000; quiz 4,000; scenarios 4,000; flashcards 6,000; key rules 6,000; grounding 2,500. Flashcards and key rules were raised from 3,500 in the v1.8 correction, after a live flashcard response that included a commentary message was cut off; all limits are ceilings, not targets. They are provisional until a live run is approved. A response cut off at its limit fails the job.
- When a response labels its messages with `phase`, only the single `final_answer` message is parsed; commentary is never joined to it, parsed or stored. No final answer, more than one, or an incomplete one fails the request closed. Unlabelled responses are handled as before.
- Documents longer than 80,000 characters of extracted text are refused before any request. Text is never cut to fit.

## Timeouts and retries

| Setting | Value |
| --- | --- |
| One HTTP request | 60 s |
| SDK retry of a failed request | At most 1, and only while at least 180 s of the job's budget remain |
| Time needed to start another request | 20 s |
| One job | 240 s |
| One worker run | 270 s |
| Job lease | 600 s |
| Attempts per job | 3 |
| Delay before the next attempt | 60 s after the first, 120 s after the second |

- Temporary provider failures (timeouts, connection failures, rate limits, server errors) are retried within those limits.
- Rejected requests (for example an invalid key), a confirmed billing-exhaustion 429, content failures and a job that runs out of its 240 s are not retried: the job becomes `FAILED`.

## Package validation before review (Phase 8 Task 2)

The worker checks the whole package before it saves anything (`services/ai/generated-package-rules.ts`). The rules are at least as strict as `materialize_ai_generation_package` (migration 042), so an approved package can be copied into a campaign. A package that breaks one is not saved, and the job becomes `FAILED` without another attempt.

- Item ids are assigned by the server (`lesson-1`, `quiz-1`, ...). The model's ids are not used.
- Refused: blank or whitespace-only text, repeated answer options, a correct answer that is not an option, invalid numbers, and missing source references, learning objectives, workplace examples, key takeaways or scenario consequences.
- An older package that could not be copied cannot be approved (`package_invalid`). It can still be rejected, and then generated again.
- The prompt version is `1.11` (each version's change is listed above `PROMPT_VERSION` in `services/ai/ai-schemas.ts`). In 1.11 the key-rule prompt alone also states the two citation rules the grounding prompt has had since 1.9: keep punctuation, quotation marks and dash characters exactly as in the policy text (never straighten curly quotes or turn an en or em dash into a hyphen), and never cite across a page header or footer or remove one from the middle of an excerpt. The other seven prompts change only in the version number, and acceptance is unchanged (exact quote of at least 8 words). In 1.10 the key-rule prompt alone gains key-rule citation rules: every `sourceExcerpt` has at least 8 words (punctuation and standalone dashes are not words); a longer continuous body-text passage that keeps the rule's conditions and exceptions is preferred; a summary sentence shorter than 8 words is copied together with the sentence immediately before or after it, as one continuous passage of at least 8 words; adjacent sentences are allowed, non-adjacent passages are never joined; quotations are never paraphrased, rewritten or invented; and the excerpt must contain the words that state the rule. The shared source reference guidance and the other seven prompts are unchanged apart from the version number; the 8-word minimum and the exact-quote check are unchanged. In 1.9 the grounding prompt has its own citation rules: each `sourceExcerpt` is one continuous passage copied character for character from the policy text (same punctuation, quotation marks and dash characters), with no paraphrase, ellipsis, omission marker or joined passages, nothing copied from the generated content, and never a passage that runs across a page header or footer. Its former topical example sentence, which is not in any supplied policy, is replaced by a labelled neutral example. The other seven prompts changed only in the version number. The exact-quote check is unchanged. Since 1.5 the grounding prompt defines its terms and the grounding request no longer contains the worker's pending grounding placeholder. In 1.6 the grounding result lists its issues and source references before the verdict and confidence; a `false` verdict must be explained by an error-severity issue, and with no error issues the verdict must be `true`; one standard applies (claims must be supported by, or consistent with, the policy); the request states the trusted document id; and every issue carries an allowlisted category (`contradiction`, `unsupported_claim`, `ambiguity`, `illustrative_content`, `unverifiable_metadata`). The grounding gate is unchanged.
- Grounding diagnostics: the `AI Generation Failed` and `AI Generation Completed` audit events record `groundingIssueCategories`, the number of issues per allowlisted category and severity (plus any uncategorized issues). Counts only: issue messages, excerpts and generated text are never stored.
- Grounding citation diagnostics (1.9): when a grounding citation fails the exact-quote check (`grounding_reference_invalid`), the `AI Generation Failed` audit event also records `groundingCitationDiagnostics` (`services/ai/grounding-citation-diagnostics.ts`). For at most 10 rejected citations it records the index, the existing reason code, and whether the citation would have matched with quotation-mark or dash variants folded, or with page header/footer lines removed from a private copy of the source; whether it appears in the generated content instead; whether it is a prompt example sentence; whether it contains an ellipsis; its word count; and the longest run of its words found in the source, as a percentage. These comparisons are diagnostics only: they run after the rejection and never accept a citation. The stored value is rebuilt from an allowlist (codes, booleans and bounded integers, under 4 KB); citation text, source text and any substring of either are never stored, logged or sent to Sentry. It is not shown on the admin failure page.
- Item citation diagnostics (1.10): when an item citation (lesson, quiz question, scenario, flashcard or key rule) fails the excerpt check (`source_excerpt_invalid`), the `AI Generation Failed` audit event also records `itemCitationDiagnostics` (`services/ai/item-citation-diagnostics.ts`). For at most 10 rejected citations it records the section, the item index, the existing reason code, its word count (counted as the validator counts them), whether it appears in the source exactly (ignoring the minimum length), and, when it lies within a single source sentence, the word count of the shortest such sentence and whether that sentence together with the sentence immediately before or after it (in the same paragraph) would reach 8 words. These are diagnostics only: they run after the rejection, inside a try/catch, and never accept a citation or change the failure. The stored value is rebuilt from an allowlist (codes, booleans and bounded integers, under 3 KB); citation text, source text and any substring of either are never stored, logged or sent to Sentry. It is not shown on the admin failure page.
- Provider failure diagnostics (2026-12-14): when a job fails because a provider request was rejected (`provider_rejected`), or because transient failures used up its attempts, the `AI Generation Failed` audit event also records `providerFailure` (`services/ai/provider-failure-diagnostics.ts`). It holds the failure kind, the error class (`http_status`, `connection`, `timeout`, `aborted`, `budget`, `output` or `other`) and, for an HTTP error, the status code plus OpenAI's error `type` and `code` when they are on a fixed allowlist (`invalid_api_key`, `insufficient_quota`, `credit_balance_exhausted`, `model_not_found`, ...). Any other type or code is recorded as `other`. It never records the error message, request id, headers or parameter names. It goes to audit metadata only, never to Sentry, and it does not change retry behaviour or the job's message. For example, a key rejected on the first request appears as `providerFailure: { kind: "provider_rejected", errorClass: "http_status", httpStatus: 401, providerErrorCode: "invalid_api_key" }`.
- A lesson's `content` is composed by the server: its learning objectives, the generated body, then the workplace examples and key takeaways. Campaigns copy `content`, so employees see all of them.

## Requirements by environment

The production rules apply whenever `NODE_ENV=production`. That covers every deployed build (`next build` / `next start`), including Staging and Preview deployments, not only the Vercel Production environment.

| Environment | `AI_PROVIDER` | `OPENAI_API_KEY` | `OPENAI_MODEL` |
| --- | --- | --- | --- |
| Local development (`next dev`, `NODE_ENV=development`) | Required. Use `mock` for local work or `openai` to test against OpenAI | Only for `openai` | Only for `openai` |
| Automated tests (Jest, `NODE_ENV=test`) | Optional. Defaults to `mock` when unset | Not needed, and tests must not depend on one | Not needed |
| Staging (`NODE_ENV=production`) | Must be `openai` | Required (a Staging key, separate from Production) | Required |
| Production (`NODE_ENV=production`) | Must be `openai` | Required | Required |

The Jest default exists so tests stay isolated and never need an OpenAI key. It applies only when `NODE_ENV=test`.

## When configuration is invalid

- **Generation worker** (`POST /api/cron/process-ai-jobs`): `processQueuedAiGenerationJobs` checks the configuration before it claims any job. If the configuration is invalid, the run throws before claiming anything. The route returns 500 and reports the failure through `reportCronJobFailure`. Queued jobs stay `QUEUED` and keep their attempt counts, so fixing the configuration is enough to let them run.
- **No other provider path**: the generation worker is the only caller of `getAIProvider()`. The risk-insight service creates no provider, and the legacy content service was removed (Stage S2.2C), so invalid AI configuration affects nothing else.
- **Telling failure types apart**: configuration failures are `AIProviderConfigurationError` instances (`error.name === "AIProviderConfigurationError"`). OpenAI request failures come back as unsuccessful provider responses, or as other error types, inside job processing.

## Staging writer freeze

Earlier Phase 8 freeze procedures say to set `AI_PROVIDER=mock` on any live Staging deployment. Staging deployments run with `NODE_ENV=production`, so that setting now fails the configuration check instead of producing mock content:

- the worker claims no jobs;
- AI service calls fail with a configuration error.

That still meets the freeze goal of no AI writes and no OpenAI spend. Expect the `process-ai-jobs` cron to return 500 while the freeze is in place.

The preferred way to stop AI generation is now to leave `AI_GENERATION_ENABLED` unset (or set it to anything other than `true`): the worker then returns 200 with a skipped result instead of failing.

## Checking configuration locally

Configuration validation never calls OpenAI. `scripts/verify-openai-config.ts` reports whether the variables are present (and whether `OPENAI_MODEL` is exactly `gpt-6-luna`) and builds the provider without sending a request.
