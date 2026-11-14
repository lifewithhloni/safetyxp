# Administrator Lifecycle and Database Recovery

Operational guidance for offboarding company administrators, handling the `last_active_admin`
rejection from Supabase Auth, and recovering from PostgreSQL deadlocks.

## Status and scope

Every statement below is labelled:

- **Implemented**: behaviour of the code and migrations in this repository.
- **Recommended**: an operational procedure for operators to follow. Nothing automates it.
- **Not implemented**: a possible future improvement. Do not assume it exists.

The database behaviour described here comes from migrations 018–023. At the time of writing
these migrations are implemented and tested on the local scratch environment only. They have
**not** been applied to Staging or Production. Until they are, those environments behave as
before 023. In particular, company admins can still change roles and delete profiles there, and
no last-administrator protection exists. Applying them requires separate approval (see
"Security and operational restrictions").

Numbering: the Phase 8 durable AI job migrations are 014–017, and the security migrations follow
them as 018–023 (earlier drafts of this sequence numbered them 014–019). They are applied in that
order; `supabase/tests/phase8-security-integration.test.mjs` runs the whole 001–023 chain and the
rollbacks against an in-process database.

Sources: `supabase/migrations/001`, `004`, `007`, `009`, `010`, `020`, `021`, `022`, `023`;
`supabase/rollbacks/023_admin_hierarchy_and_last_admin.rollback.sql`;
`services/provisioning/company-provisioning.service.ts`;
`services/admin/employee-provisioning.service.ts`; `services/admin/employee-management.service.ts`.

## Key rules (Implemented, migration 023)

- **Active administrator** means a profile with role `admin` or `super_admin` and
  `deactivated_at IS NULL`. A deactivated admin does not count.
- **Last-active-administrator invariant.** After every INSERT, UPDATE or DELETE statement on
  `public.profiles`, every company that still exists and still has profiles must have at least one
  active administrator. Two operations are always allowed:
  - deleting the company itself, which removes all of its profiles;
  - deleting the company's final profile, so that no profiles remain (provisioning recovery).
- The rule applies in both directions:
  - an administrator cannot leave a company (delete, demote, deactivate, move) if that would
    leave other profiles without an active administrator;
  - a non-admin profile cannot be inserted into, or moved into, a company that has no active
    administrator.
- A **move** (company transfer) of a company's final active administrator is always refused, even
  when that administrator is the company's only profile.
- The check runs at the end of each SQL statement, not at commit, and cannot be deferred.
  Violations raise `last_active_admin`, SQLSTATE `P0001`.
- The check requires READ COMMITTED isolation. Under REPEATABLE READ or SERIALIZABLE, an operation
  that needs the check fails with `last_admin_check_requires_read_committed`.
- **Role, company and profile-id changes** (`role`, `company_id`, `id`) are accepted only from
  requests made with the service-role JWT. Everyone else gets either `42501 permission denied`
  (missing column privilege) or `profile_identity_fields_protected`. This includes company admins,
  employees, and direct SQL sessions such as the Supabase SQL editor running as `postgres`.
- Company admins cannot insert or delete profiles. They can update ordinary fields only on
  employee profiles in their own company and on their own profile. They cannot edit other
  administrators' profiles.

## 1. Administrator offboarding

### Why administration must be transferred first (Implemented)

An administrator's account cannot be removed while they are the company's last active
administrator and other profiles remain. Deleting the Auth user, deleting the profile, demoting it
or deactivating it is refused with `last_active_admin`. Another person must become an active
administrator first.

### Prefer deactivation to deletion

**Implemented**: deleting a profile, or the Auth user it belongs to (the profile is deleted by
cascade), **permanently deletes** that person's own records:

- certificates (`certificates.employee_id`). Deleted certificates no longer exist for verification;
- XP and achievements (`employee_xp`, `employee_achievements`);
- missions and progress (`daily_missions`, `mission_progress`);
- quiz and scenario answers (`quiz_answers`, `scenario_answers`);
- notifications and notification preferences;
- campaign assignments (`campaign_participants`);
- their own invitations (`employee_invitations.employee_id`);
- AI generation jobs they created and their AI usage records (`ai_generation_jobs.created_by`,
  `ai_usage_records.user_id`).

Records they *authored* are kept and lose their attribution, which is set to NULL (migrations
020, 021 and 022):

- generated content, campaigns and policies (`created_by`);
- invitations they sent (`invited_by`) and import batches (`created_by`);
- content reviews (`reviewer_id`);
- audit log entries (`user_id`). The audit event itself is kept; only the actor reference is
  cleared;
- other profiles' `deactivated_by`.

**Implemented** (migration 022): `public.set_profile_active_state` deactivates or reactivates a
profile while keeping every historical record.
- A deactivated user can read and write nothing through the API (restrictive RLS), even with a
  still-valid token.
- `public.review_generated_content` also refuses a deactivated reviewer itself (`forbidden`), so
  this does not depend on the application's checks. This includes replays of the reviewer's
  earlier requests.
- Deactivation does **not** ban the Auth account; sign-in can still succeed, but the database
  refuses all access.
- The function is callable by the service role only.
- **Not implemented**: no application screen, API route or service calls it yet.

**Recommended**: offboard administrators by **deactivating** them unless deletion is specifically
required (for example a verified data-erasure request). Deletion is irreversible and removes the
records listed above.

### Identify another active administrator (Recommended)

**Not implemented**: the admin employee screens list `employee` profiles only; there is no screen
listing a company's administrators. Use a read-only query through approved database access:

```sql
-- Read-only. Replace :company_id.
select id, email, first_name, last_name, role, deactivated_at
from public.profiles
where company_id = :company_id
  and role in ('admin', 'super_admin')
order by role, created_at;
```

Only rows with `deactivated_at` NULL are active administrators. Confirm the remaining
administrator with the customer before continuing.

### Order of operations (Recommended)

1. **Confirm the request.** Get written confirmation from an authorised customer contact, naming
   the departing administrator and the successor.
2. **Check for another active administrator** with the query above.
3. **If there is none, appoint a successor first.**
   - Promote an existing employee to `admin` through an approved service-role operation (see
     "Changing roles" below).
   - Re-run the query and confirm the successor is active.
4. **Deactivate the departing administrator** (preferred) using `set_profile_active_state`:
   - call it with the service role, with `p_action = 'deactivate'`;
   - use one of the reason codes `left_company`, `leave_of_absence`, `role_change`,
     `disciplinary_action`, `other`;
   - generate a new `p_request_id` for this offboarding, record it, and reuse it on any retry.

   The function's own rules (Implemented, migration 022) mean that:
   - the actor (`p_actor_id`) must be an active administrator of the same company;
   - **only a super_admin may deactivate an admin or super_admin**. An ordinary admin calling it
     for another admin receives `forbidden_hierarchy`;
   - nobody can deactivate themselves (`forbidden_self`).

   Because provisioning creates only `admin` accounts, many companies have no super_admin. In that
   case deactivating an admin needs a super_admin in the company, or an approved service-role
   change of the departing admin's role first.
5. **Delete only if required.** Delete the Auth user through the Supabase Auth admin API once the
   successor is active. The profile and the person's own records are removed as described above.
6. **Verify:**
   - the successor is active;
   - the departing user is deactivated, or both the user and the profile are gone;
   - the company still has an active administrator.

### Changing roles (Implemented constraint, Recommended procedure)

- **Implemented**: only a request carrying the service-role JWT may change `role`. In practice
  that means the PostgREST API called with the service-role key, by a reviewed one-off script or
  by the operator under change approval.
- The Supabase SQL editor (`postgres`) is refused with `profile_identity_fields_protected`. Do
  not work around this by setting JWT claims in a SQL session.
- **Not implemented**: there is no role-management screen or API route; a super-admin
  role-management workflow is a separate future feature.
- Illustrative request only. Never paste a real key into tickets or chat:

```http
PATCH /rest/v1/profiles?id=eq.<successor-profile-id>
apikey: <service-role key from the secret store>
Authorization: Bearer <service-role key from the secret store>
Content-Type: application/json
Prefer: return=representation

{ "role": "admin" }
```

### What happens when the last active administrator is targeted (Implemented)

| Attempt | Result |
|---|---|
| Delete the profile while other profiles remain | Refused, `last_active_admin` |
| Delete the Auth user while other profiles remain | Refused, `last_active_admin` (see section 2) |
| Demote (`role` to `employee`) | Refused, `last_active_admin` |
| Deactivate through `set_profile_active_state` | Refused. The actor must be a *different* active administrator of the same company (`forbidden_self` / `forbidden` otherwise), so the last one can never be deactivated through it; the 023 check (`last_active_admin`) also applies |
| Move to another company | Refused, `last_active_admin` (even if they are the only profile) |
| Delete the profile when it is the company's only profile | Allowed. The company is left with no profiles (used by provisioning recovery) |
| Delete the whole company | Allowed. The company and all of its profiles and dependent records are removed |

### Super-admins versus company admins (Implemented)

- Both `admin` and `super_admin` count as active administrators for the invariant.
- Only a `super_admin` can deactivate or reactivate another admin or super_admin through
  `set_profile_active_state`.
- Only a `super_admin` can update the company record (RLS policy "Super admins can update own
  company").
- Under migration 023 a super_admin, like an admin, cannot change roles and cannot edit other
  administrators' profile fields; both can edit employee profiles in their own company.
- Company provisioning creates `admin` accounts only. No application path grants `super_admin`.

## 2. Supabase Auth (GoTrue) `last_active_admin` rejection

### Expected behaviour (Implemented; observed in local testing)

Deleting an Auth user through the Auth admin API (`DELETE /auth/v1/admin/users/{id}`) when that
user is the company's last active administrator and other profiles remain returns:

```
HTTP 500
{"code":"P0001","message":"last_active_admin"}
```

The deletion runs in a single database transaction. When it is refused, nothing is deleted: the
Auth user, the profile and all related records are unchanged. This was verified locally with
GoTrue v2.197.0. Hosted Supabase may wrap the error differently, so match on the
`last_active_admin` message. The Supabase dashboard's "delete user" action uses the same Auth
admin API; expect the same refusal (not separately verified).

**Implemented, application side:**
- Employee provisioning cleanup deletes only newly created *employees*, so it is not affected.
- Company provisioning recovery deletes a newly created admin whose profile is the company's only
  profile, which is the allowed final-profile case. It does not inspect the `deleteUser` result.

### What it means

The database refused the deletion because the company would keep profiles but lose its last
active administrator. It is a correct, intended refusal, not an outage.

### Investigate (Recommended)

1. Identify the user and their company (read-only):

   ```sql
   select p.id, p.company_id, p.role, p.deactivated_at
   from public.profiles p
   where p.id = :user_id;
   ```

2. List the company's administrators with the query in section 1, and count the remaining
   profiles:

   ```sql
   select count(*) from public.profiles where company_id = :company_id;
   ```

3. Confirm that no other active administrator exists. That is the only reason this error is
   raised.

### Resolve safely (Recommended)

- **The person should keep access:** cancel the deletion.
- **The person is leaving:** follow the offboarding order in section 1. Appoint and verify a
  successor, prefer deactivation, and delete only if required.
- **The whole company is being removed:** delete the company (approved procedure). This removes
  all of its profiles together.

### Verify nothing was partially deleted (Recommended)

After a refused deletion, confirm all of the following:

- `GET /auth/v1/admin/users/{id}` (service role) still returns the user.
- The profile row still exists with the same `role` and `company_id` (query above).
- The person's certificates, XP and other records still exist, for example:
  `select count(*) from public.certificates where employee_id = :user_id;`
- The company still has an active administrator.

### Never bypass the protection

Do not:

- disable the profile triggers;
- set `session_replication_role = replica`, which disables triggers *and* foreign keys;
- set JWT claims in a SQL session to impersonate the service role;
- delete rows in a different order to get around the check.

Bypassing it can leave users in a company that nobody can administer. It can also break
referential integrity, and it defeats the audited security model. Resolve the cause instead.

## 3. Deadlock and transaction recovery

### What a deadlock is

Two transactions each hold a lock the other needs. PostgreSQL detects the cycle (normally after
about one second, `deadlock_timeout`) and aborts one transaction so the other can finish.

### Why profile operations can deadlock (Implemented)

Migrations 022 and 023 serialise changes per company with a transaction-level advisory lock
(`hashtextextended('safetyxp.profile_state:' || company_id, 0)`):

- `set_profile_active_state` takes the company lock first, then locks profile rows.
- A direct service-role write locks the affected profile rows first. Its statement-level check
  then takes the company lock at the end of the statement.
- Within a single statement, company locks are taken in ascending company-id order, so two
  multi-company statements do not deadlock with each other. Locks taken by *separate* statements
  in the same transaction can still cross.

When these orders cross, PostgreSQL may report a deadlock. Two-session tests locally reproduced
both cases: the RPC against a direct delete, and opposite-order locks.

### Why the database fails closed (Implemented)

The aborted transaction is rolled back completely; none of its changes are kept. The surviving
transaction runs its check under the lock and against current data. A deadlock can therefore
delay or reject an operation, but cannot leave a company without an active administrator.

### Identify a deadlock

- SQLSTATE `40P01`, message `deadlock detected`. The error details name the two processes and the
  locks involved.
- Through supabase-js the error `code` is `40P01`. The HTTP status returned by PostgREST or GoTrue
  for this case was not verified; rely on the code or message, not the status.
- PostgreSQL server logs record each deadlock with the competing statements.

### Retry the whole transaction (Recommended)

PostgreSQL rolls back the **entire** transaction, not only the statement that hit the deadlock.
Every earlier statement in that transaction is undone. Retrying only the last statement would run
it without the work it depended on. Always re-run the whole unit of work from the beginning, in a
new transaction.

### Current behaviour (Implemented)

**No deadlock retry is implemented anywhere in the application.** The only retry logic in the
codebase is for notification delivery and the API rate limiter's `Retry-After` header. A deadlock
surfaces to the caller as an error.

### Retry limits and logging (Recommended for operators; Not implemented in code)

- Retry only on `40P01` (and `40001` serialisation failure). Never retry on business errors such
  as `last_active_admin`, `forbidden`, `forbidden_hierarchy`, `invalid_transition`,
  `request_id_conflict` or `42501`. These will fail again.
- At most 3 attempts in total, with jittered backoff (for example about 200 ms, then about 1 s).
- If all attempts fail, stop and investigate; do not loop.
- Log each attempt: the operation, company id, target profile id, request id (if any), attempt
  number, SQLSTATE and message. Never log keys or tokens.

### Avoid duplicate operations when retrying (Recommended)

- **`set_profile_active_state`** is idempotent per `p_request_id` (Implemented). Re-sending the
  **same** request id returns the original outcome with `"replayed": true` and writes no second
  audit event. Always retry with the same `p_request_id`; never generate a new one for a retry.
  Re-using a request id for a different actor, target or action returns `request_id_conflict`.
- **Role and field updates** that set a fixed value (for example `role = 'admin'`) are safe to
  repeat.
- **Inserts** are not idempotent. Before retrying, check whether the row already exists, or use an
  upsert keyed on the profile id.
- **Auth user deletion**: before retrying, check `GET /auth/v1/admin/users/{id}`. If the user no
  longer exists, the earlier attempt succeeded.

### Future improvements (Not implemented)

- A shared helper that retries a whole transaction on `40P01` / `40001` with the limits above.
- An administrator-lifecycle service and screen that sequences successor appointment,
  deactivation and deletion.
- Handling of the `deleteUser` result in company-provisioning recovery.

## 4. Security and operational restrictions

- **The active-administrator invariant** (migration 023) keeps every company with users
  administrable. Treat any `last_active_admin` refusal as protection working, never as something
  to bypass.
- **Role changes are service-role only** because a company admin able to change roles could
  promote themselves or others to super_admin, or remove other administrators. Before migration
  023 this was possible, and it was the vulnerability 023 fixed.
- **Service-role credentials** bypass row-level security and can change roles.
  - Never expose them to employees, company administrators, browsers, client-side code, tickets
    or chat.
  - Keep them in the approved secret store and use them only from reviewed server-side code or
    approved operator procedures.
  - Rotate them immediately if exposed (see `docs/incident-response.md`).
- **Do not disable triggers or change `session_replication_role`.** Doing so switches off the
  023 checks, the 020/022 guards and, for replica mode, foreign keys.
  - Disabling a trigger requires ownership of the table (`postgres`).
  - Setting `session_replication_role` requires elevated database privileges.
  - The API roles (`anon`, `authenticated`, `service_role`) have neither (verified locally).
  - Operators who do have such access must not use it to "unblock" an operation.
- **Rollback of migration 023** (`supabase/rollbacks/023_admin_hierarchy_and_last_admin.rollback.sql`)
  reopens the vulnerabilities it fixed. Use it only to recover from a defect in 023, with approval.
- **Rollback order** for the security migrations is strictly 023, 022, 021, 020, 019, 018. Each
  rollback runs in one transaction and refuses, changing nothing, while a later migration is still
  applied. By owner decision, rollbacks 019 and 020 do not restore client write access to review
  and audit evidence, nor its append-only and TRUNCATE guards. Rollback 018 additionally requires
  019's Phase-8-era review path to be restored, the operator acknowledgement
  `safetyxp.rollback_018_ack`, `pg_read_all_stats`, and no review in flight. It clears
  `generated_content.content_sha256` (reapplying 018 recomputes it) and keeps
  `content_reviews.content_sha256`. If a rollback is refused, the acknowledgement stays set in that
  session; reset it before retrying.
- **Staging and Production** changes need separate, explicit approval for each environment:
  migrations, rollbacks, role changes, deactivations, deletions and running the live penetration
  script. Before 023 is released, complete the read-only pre-release audit of each environment:
  - the PostgreSQL version;
  - the current `profiles` privileges;
  - companies that already have profiles but no active administrator;
  - who can disable triggers or set `session_replication_role`.
