# Production Security Checklist

## Authentication
- Sessions validated server-side using Supabase Auth.
- No auth tokens persisted in localStorage.
- Expired/invalid sessions return safe unauthorized responses.
- Password reset and email verification flows validated.

## Authorization
- Admin API routes require authenticated admin or super_admin roles.
- Employee access restricted to employee-scoped records.
- No client-side role assertions trusted by server.

## RLS and Tenant Isolation
- RLS enabled for all company-owned tables.
- SELECT/INSERT/UPDATE/DELETE policies validated.
- Cross-company access tests executed and denied.

## Storage Security
- Buckets are private unless explicitly required otherwise.
- Storage object access mapped to authenticated tenant membership.
- Certificate reads restricted to owner or same-company admins.

## Secrets
- No service keys in client bundles.
- Production secrets configured separately from development/preview.
- .env* files ignored and not committed.

## AI Security
- Only admins can trigger generation/review/publish actions.
- AI generation is idempotent and rate-limited.
- AI outputs are schema-validated and human-reviewed before publish.

## Email Security
- Resend API key server-only.
- Invitation/reset links use secure tokens.
- No internal secrets in email URLs.

## Cron Security
- CRON_SECRET required for all cron endpoints.
- Missing/invalid secret denied.
- Cron responses do not leak internals.

## Rate Limiting
- Sensitive endpoints limited server-side.
- Retry-After responses returned on burst abuse.
- Rate limit scope and limitations documented.

## Headers and Browser Protections
- CSP configured with required service exceptions.
- HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy set.
- Frame embedding denied.

## Logging and Monitoring
- Security events captured in audit logs.
- Secrets and tokens excluded from logs.
- Alerting path defined for auth failures and job failures.

## Dependencies
- npm audit executed before release.
- Critical/high vulnerabilities triaged and tracked.

## Environment Separation
- Distinct Supabase and Vercel environments for dev/preview/prod.
- No production secrets in non-production deployments.
- `AI_PROVIDER=openai`, `OPENAI_API_KEY` and `OPENAI_MODEL` set for every `NODE_ENV=production` deployment; the mock provider is rejected there (docs/operations/ai-provider-configuration.md).
- `AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT=10` and `AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT=3` set for every deployment that runs the AI worker (missing or invalid values: the worker claims nothing). These are UTC-day attempt quotas, not token or monetary budgets: a reservation is used when a job is claimed and is never refunded (docs/operations/ai-provider-configuration.md).
- `AI_GENERATION_ENABLED=true` set only where AI generation is approved; a missing or any other value disables it (fail closed). A change needs a redeploy; revoke the OpenAI key for an immediate stop. In-flight requests finish or time out; requested queued jobs resume when re-enabled; held jobs stay held. Revoking the key is not a pause: claimed jobs can fail and need a new generation request by an administrator (docs/operations/ai-provider-configuration.md).
- Before production, decide on the deferred AI quota items: individual reservation records and administrative quota visibility, and removal or fencing of the dormant legacy provider path (Stage S2.2C) (docs/operations/ai-provider-configuration.md).

## Incident Response
- Incident playbook reviewed: docs/incident-response.md.
- On-call contacts and escalation tree verified.

## Backup and Recovery
- Backup capabilities verified against production RPO/RTO.
- Restore runbook validated: docs/disaster-recovery.md.
