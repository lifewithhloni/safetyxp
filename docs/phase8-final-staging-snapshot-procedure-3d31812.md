# Phase 8 final Staging snapshot procedure: 3d31812

**Status: SNAPSHOT PROCEDURE READY FOR REVIEW**

This procedure has been reviewed but **not executed**. Capture is blocked until every
item under "READY TO CAPTURE" (section 8) is satisfied. Nothing in this document
authorizes migrations 014–017, and nothing here is a tested rollback.

| Item | Value |
| --- | --- |
| Commit | `3d318125fbc1c726d039c65f216e70c5f039f778` on `feat/phase8-durable-ai-jobs` (no tracked changes when written) |
| Target | Staging `uyblrfweabzagxrpyvzr` only. Production `mixawnnpfjosqjvfmxd` must never be the target |
| Snapshot root | `C:\Users\User\SafetyXP-Recovery\Phase8-PreMigration` (exists, empty, outside the repository) |
| Tools | Docker Desktop, image `postgres:17` (client 17.11). PowerShell 5.1 on the host |
| Written | 2026-10-26, from local inspection only. No connection, query, dump or restore was run |

## 1. Inventory: what migrations 014–017 touch

The inventory comes from the migration files. Pre-014 names come from migrations 001–013.

### Existing objects that the migrations change

| Object | Change | Migration |
| --- | --- | --- |
| `public.ai_generation_jobs` | +5 columns (`attempt_count` default 0, `claimed_at`, `lease_expires_at`, `worker_token`, `next_attempt_at`); +3 columns (`generation_requested_at`, `lease_expiry_count` default 0, `closed_reason`) | 014, 017 |
| `public.ai_generation_jobs` status CHECK (004, `ai_generation_jobs_status_check`) | **Dropped** (every check matching `READY_FOR_REVIEW`) and recreated with 9 values, then **replaced** with 10 values | 016, 017 |
| Policy `"Admins can manage ai generation jobs"` (004) | **Dropped**, replaced by `"Admins can read ai generation jobs"` | 015 |
| Table privileges on `ai_generation_jobs` | REVOKE writes from PUBLIC/anon/authenticated; REVOKE SELECT from PUBLIC/anon/authenticated; **column-level** SELECT to authenticated; GRANT ALL to service_role | 015 |
| `public.generated_content` | + `job_id` column; foreign key `generated_content_job_id_fkey` (014), **dropped** in favour of composite `generated_content_job_company_fkey` (016) | 014, 016 |
| Table privileges on `generated_content` | REVOKE INSERT/UPDATE from PUBLIC/anon/authenticated; **column-level** INSERT/UPDATE to authenticated (no `job_id`); GRANT ALL to service_role | 016 |
| Data in `ai_generation_jobs` | 016 backfill (`status`, `updated_at`); 017 `generation_requested_at` backfill, held-QUEUED `last_message` and `updated_at`, lease-less idle in-progress jobs → `CANCELLED` + `closed_reason`. Expected rows on Staging: **0** (checks 5a, 6a and 7 were empty). Re-verify | 016, 017 |
| `supabase_migrations.schema_migrations` | One row per migration, **if** applied with the Supabase CLI | 014–017 |

### New objects (must be absent before 014)

- **Functions:** `claim_ai_generation_jobs`, `advance_ai_generation_job`,
  `complete_ai_generation_job`, `fail_ai_generation_job`,
  `derive_ai_generation_job_review_status`, `sync_ai_generation_job_review_status`
  (SECURITY DEFINER), `ai_generation_legacy_reconciliation`,
  `link_legacy_ai_job_content`, `close_legacy_ai_generation_job`.
- **Trigger:** `sync_ai_generation_job_review_status` on `generated_content`.
- **Indexes:** `idx_generated_content_job_content_type`, `idx_ai_generation_jobs_queue`,
  `idx_ai_generation_jobs_expired_lease`, `idx_ai_generation_jobs_one_active_per_document`,
  `idx_ai_generation_jobs_requested_queue`.
- **Constraints:** `ai_generation_jobs_attempt_count_check`, `ai_generation_jobs_id_company_id_key`,
  `generated_content_job_company_fkey`, `ai_generation_jobs_lease_expiry_count_check`,
  `ai_generation_jobs_closed_reason_check`. The temporary `generated_content_job_id_fkey`
  from 014 is also absent before 014.

### Captured dependencies the migrations don't change

- **`public.content_reviews`:** foreign key `content_reviews_generated_content_id_fkey`,
  `ON DELETE CASCADE`. It matters for any restore that drops or truncates
  `generated_content`.
- **Parent tables** of the foreign keys: `companies`, `policies`, `policy_documents`,
  `campaigns`, `profiles`, `auth.users`.
- **What the policies and grants depend on:** `public.profiles`, `auth.uid()`, and the
  roles `anon`, `authenticated` and `service_role`.

### Expected pre-014 inventory (derived from 001–013; checked by M5)

| Table | Constraints | Indexes | Policies |
| --- | --- | --- | --- |
| `ai_generation_jobs` | `_pkey`, `_company_id_fkey`, `_policy_id_fkey`, `_policy_document_id_fkey`, `_campaign_id_fkey`, `_created_by_fkey`, `_status_check` | `ai_generation_jobs_pkey`, `idx_ai_generation_jobs_company_id`, `idx_ai_generation_jobs_policy_id`, `idx_ai_generation_jobs_status`, `idx_ai_generation_jobs_company_status` | `Admins can manage ai generation jobs` |
| `generated_content` | `_pkey`, `_company_id_fkey`, `_policy_id_fkey`, `_campaign_id_fkey`, `_created_by_fkey`, `_status_check` | `generated_content_pkey`, `idx_generated_content_company_id`, `idx_generated_content_company_status` | `Users can read generated content in their company`, `Admins can manage generated content` |
| `content_reviews` | `_pkey`, `_generated_content_id_fkey`, `_reviewer_id_fkey`, `_status_check` | `content_reviews_pkey` | `Users can read their review records`, `Admins can manage content reviews` |

The constraint names are Postgres's automatic names for inline constraints. **They
haven't been checked against Staging.** M5 compares them, and any difference is a STOP.

## 2. Is a targeted `pg_dump --table` dump enough?

**No, not on its own.** The targeted dump captures:
- the definitions, data, constraints and indexes of the selected tables;
- their triggers, RLS settings, policies, table and column ACLs, `OWNER TO` and comments.

It **excludes:**
- the parent tables and rows that the foreign keys reference;
- `auth.users` and `auth.uid()`;
- roles and schemas;
- publication membership and default privileges;
- foreign keys *into* these tables from tables that weren't selected;
- sequences that aren't explicitly listed (none are expected, which M6 checks);
- Storage files.

It is **not independently restorable**, and nobody has shown that it is. This procedure
therefore also takes a **full logical dump of `public` + `supabase_migrations`**. That
dump is safer for recovery (it includes the parent tables), but it still excludes
`auth`, `storage`, roles and Storage files. **Neither dump has been restored yet.** Only
a disposable restore test (section 8) can show either one is usable.

## 3. Credentials and identity: principles

- **Identity doesn't depend on the password.** Use the Staging **session pooler**:
  - port 5432; transaction mode (6543) doesn't work with pg_dump;
  - user **`postgres.uyblrfweabzagxrpyvzr`**: the pooler routes to the project named in
    the user, and a wrong password only fails authentication, it can't redirect.
  - Copy the pooler **host** from the Staging dashboard (Connect → Session pooler), with
    the ref confirmed in the browser URL.
  - Don't take connection details from `.env*` files, and don't trust a value because
    its name says "staging".
  - A direct connection (`db.<ref>.supabase.co`) is IPv6-only unless the IPv4 add-on is
    enabled, so it's not used here.
- **Password handling:**
  - Typed once with `Read-Host -AsSecureString`, which isn't echoed or recorded in history.
  - Written only into a `pgpass` file in an ACL-restricted folder (`_conn-phase8`), kept
    separate from the snapshot.
  - Mounted **read-only** into the container and copied to the container's in-memory
    `/tmp` with mode 600. libpq ignores pgpass files that others can read, and Windows
    bind mounts can't express 0600.
  - Never passed as an argument or environment variable, so it doesn't appear in process
    listings or `docker inspect`.
  - `--no-password` makes a missing credential fail immediately instead of hanging on a
    prompt.
- **Automated guard.** Every step that connects runs `\conninfo` first, and aborts
  unless the output contains `postgres.uyblrfweabzagxrpyvzr` and doesn't contain
  `mixawnnpfjosqjvfmxd`.
- **Order of reads:**
  1. identity (no table data);
  2. metadata, privileges and migration history;
  3. corroborating data (test companies, Storage metadata);
  4. capture.

  An operator review sits between steps 1–2 and step 3, and between step 3 and step 4.
- **Line endings.** All files are written LF-only without a BOM. CRLF breaks `sh` scripts
  and libpq service-file values.

## 4. PowerShell commands (in execution order)

Run them in **one** PowerShell 5.1 session as `TALISMANKWENA\User`. Don't run anything
until the `READY TO CAPTURE` checklist is complete. Native commands are never
redirected with `2>` in PowerShell 5.1: the containers write their own log files, and
PowerShell reads only `$LASTEXITCODE`.

### P0. Session safety and repository-independent paths

```powershell
Set-PSReadLineOption -HistorySaveStyle SaveNothing
$ErrorActionPreference = 'Stop'
$Root  = 'C:\Users\User\SafetyXP-Recovery\Phase8-PreMigration'
$Proc  = Join-Path $Root 'procedure'
$Conn  = 'C:\Users\User\SafetyXP-Recovery\_conn-phase8'
$Stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
$Cap   = Join-Path $Root "capture-$Stamp"
$Img   = 'postgres:17'
function Write-Lf([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, ($Text -replace "`r`n", "`n"), (New-Object Text.UTF8Encoding($false)))
}
```
Expected: no output. This disables history saving for the session, stops on the first
cmdlet error, and defines the paths.

### P1. Storage security checks (read-only)

```powershell
if ($Root.StartsWith('C:\Users\User\Downloads\xp1', [StringComparison]::OrdinalIgnoreCase)) { throw 'Snapshot root is inside the repository' }
(Get-Acl $Root).Access | Format-Table IdentityReference, FileSystemRights, AccessControlType, IsInherited -AutoSize
$bl = (New-Object -ComObject Shell.Application).NameSpace('C:').Self.ExtendedProperty('System.Volume.BitLockerProtection')
"BitLockerProtection(C:) = $bl"
```
Expected:
- **ACL:** only `NT AUTHORITY\SYSTEM`, `BUILTIN\Administrators` and `TALISMANKWENA\User`.
  That's what was observed on 2026-10-26.
- **STOP** if `Everyone`, `Users`, `Authenticated Users` or any other account appears.
- **Encryption:** `BitLockerProtection` reads without admin rights. It was **3** on
  2026-10-26. Values as commonly documented: `1` = on, `2` = off, `3` = encrypting,
  `4` = decrypting, `5` = suspended, `6` = on and locked. That mapping is not
  authoritative, so **confirm in Settings → Privacy & security → Device encryption.**
- **Capture requires `1`** and the Settings page showing encryption on and complete.
  `manage-bde -status` and `Get-BitLockerVolume` need administrator rights and aren't used.

### P2. Tool identity (local, no network to the database)

```powershell
docker image inspect $Img --format '{{.Id}} {{index .RepoDigests 0}}'
docker run --rm --network none $Img pg_dump --version
docker run --rm --network none $Img pg_restore --version
docker run --rm --network none $Img psql --version
```
Expected: the image ID and digest (record them), and three lines showing
`PostgreSQL) 17.11` (major version 17 is required; the server is 17.x).

### P3. Write the procedure files

```powershell
New-Item -ItemType Directory -Path $Proc -ErrorAction Stop | Out-Null
```
Save each block from section 5 (SQL) and section 6 (shell) into `$Proc` under its
file name, then normalise and fingerprint the files:
```powershell
Get-ChildItem $Proc -File | ForEach-Object {
  Write-Lf $_.FullName ([IO.File]::ReadAllText($_.FullName))
}
Get-ChildItem $Proc -File | Get-FileHash -Algorithm SHA256 | Format-Table Hash, @{n='File';e={Split-Path $_.Path -Leaf}} -AutoSize
```
Expected: 12 files (listed at the end of section 6), all LF and without a BOM. Keep the
hash list. It ties the reviewed procedure to what actually ran.

### P4. Connection files (no secret leaves this session)

```powershell
New-Item -ItemType Directory -Path $Conn -ErrorAction Stop | Out-Null
icacls $Conn /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F" | Out-Null
$PoolerHost = (Read-Host 'Staging session-pooler HOST only (from the Staging dashboard)').Trim()
if ($PoolerHost -notmatch '^[a-z0-9-]+\.pooler\.supabase\.com$') { throw 'Unexpected pooler host format' }
$PoolerUser = 'postgres.uyblrfweabzagxrpyvzr'
Write-Lf (Join-Path $Conn 'pg_service.conf') @"
[safetyxp-staging]
host=$PoolerHost
port=5432
dbname=postgres
user=$PoolerUser
sslmode=require
connect_timeout=15
application_name=safetyxp-phase8-snapshot
"@
$svc = Get-Content (Join-Path $Conn 'pg_service.conf') -Raw
if ($svc -notmatch 'user=postgres\.uyblrfweabzagxrpyvzr') { throw 'Service file is not Staging' }
if ($svc -match 'mixawnnpfjosqjvfmxd') { throw 'Production ref present - STOP' }
$sec = Read-Host 'Staging database password' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try { $pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
Write-Lf (Join-Path $Conn 'pgpass') ("{0}:5432:postgres:{1}:{2}`n" -f $PoolerHost, $PoolerUser, $pw.Replace('\','\\').Replace(':','\:'))
Remove-Variable pw, sec, ptr
```
Expected:
- no output except the two prompts;
- the service file contains the Staging user and no Production ref;
- the password is never displayed.

`sslmode=require` encrypts the connection but doesn't authenticate the server.
`verify-full` would, but it needs Supabase's CA certificate, which is an operator
decision.

### P5. Capture folder and identity (no table data read)

```powershell
New-Item -ItemType Directory -Path $Cap -ErrorAction Stop | Out-Null
$common = @('run','--rm','--read-only','--tmpfs','/tmp:rw,size=16m',
  '-v', "${Conn}:/secrets:ro", '-v', "${Proc}:/work:ro", '-v', "${Cap}:/out", '-w', '/out',
  '-e','PGSERVICEFILE=/secrets/pg_service.conf','-e','PGSERVICE=safetyxp-staging','-e','PGCLIENTENCODING=UTF8')
docker @common $Img sh /work/00-identity.sh | Out-Host; "exit=$LASTEXITCODE"
Get-Content (Join-Path $Cap '01-identity.txt'); Get-Content (Join-Path $Cap '02-meta.txt')
```
Expected: `exit=0`. Review both outputs against section 7 before continuing. Any
non-zero exit is a STOP (codes in section 6).

### P6. Corroborating data check (reads `companies`, `storage.objects` metadata)

```powershell
docker @common $Img sh /work/03-corroborate.sh | Out-Host; "exit=$LASTEXITCODE"
Get-Content (Join-Path $Cap '03-corroborate.txt')
```
Expected:
- 3 legacy test companies, with IDs equal to `<RECORDED_TEST_COMPANY_IDS>`;
- in the `certificates` bucket: 3 objects, 3 of them 10 bytes, 3 in legacy test companies;
- no `policy-documents` row.

The test companies **corroborate** but don't prove identity: the original security
script had no project allowlist.

### P7. Manual confirmations (recorded, not secret)

```powershell
$Freeze = Read-Host 'Freeze owner confirms Staging writers frozen since (UTC ISO time)'
$Backup = Read-Host 'Latest successful Staging scheduled backup shown in dashboard (UTC)'
Write-Lf (Join-Path $Cap 'operator-confirmations.txt') ("freeze_since_utc=$Freeze`nlatest_backup_utc=$Backup`nbitlocker_property=$bl`noperator=$env:USERDOMAIN\$env:USERNAME`nrecorded_utc=$([DateTime]::UtcNow.ToString('o'))`n")
```

### P8. Capture

```powershell
docker @common $Img sh /work/10-capture.sh | Out-Host; "exit=$LASTEXITCODE"
Get-Content (Join-Path $Cap 'exitcodes.txt')
```
Expected: `exit=0`, and every line of `exitcodes.txt` ending in ` 0`.

### P9. Offline verification (container has no network)

```powershell
docker run --rm --network none -v "${Proc}:/work:ro" -v "${Cap}:/out" -w /out $Img sh /work/20-verify.sh | Out-Host; "exit=$LASTEXITCODE"
$sums = Get-Content (Join-Path $Cap 'SHA256SUMS.txt') | ForEach-Object { $h, $f = $_ -split '\s+', 2; [pscustomobject]@{ File = $f.TrimStart('*').Trim(); Hash = $h.ToUpper() } }
$bad = $sums | Where-Object { (Get-FileHash -Algorithm SHA256 (Join-Path $Cap $_.File)).Hash -ne $_.Hash }
if ($bad) { throw "Checksum mismatch: $($bad.File -join ', ')" } else { "host SHA-256 cross-check OK: $($sums.Count) files" }
Get-ChildItem $Cap -File | Format-Table Name, Length, LastWriteTimeUtc -AutoSize
```
Expected:
- `exit=0`, and the host cross-check matches every file;
- no zero-length dump, TOC or CSV file. Empty CSVs still contain a header.

### P10. Second, separately protected copy

```powershell
$Second = '<SECOND_PROTECTED_LOCATION>'   # BLOCKER: operator decision (separately encrypted medium)
robocopy $Cap (Join-Path $Second (Split-Path $Cap -Leaf)) /E /COPY:DAT /R:1 /W:1 /NP | Out-Host
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
$bad2 = $sums | Where-Object { (Get-FileHash -Algorithm SHA256 (Join-Path (Join-Path $Second (Split-Path $Cap -Leaf)) $_.File)).Hash -ne $_.Hash }
if ($bad2) { throw "Second copy mismatch: $($bad2.File -join ', ')" } else { 'second copy verified' }
```

### P11. Remove credentials and record the manifest

```powershell
Remove-Item -Recurse -Force $Conn
Write-Lf (Join-Path $Cap 'MANIFEST.txt') ("commit=3d318125fbc1c726d039c65f216e70c5f039f778`ncapture_dir=$Cap`nimage=$(docker image inspect $Img --format '{{.Id}}')`nprocedure_files=$((Get-ChildItem $Proc -File | Get-FileHash -Algorithm SHA256 | ForEach-Object { (Split-Path $_.Path -Leaf) + ':' + $_.Hash }) -join ';')`nsecond_copy=$Second`nfinished_utc=$([DateTime]::UtcNow.ToString('o'))`n")
```
The manifest is written after `SHA256SUMS.txt`, so it isn't listed there. Record its
hash separately if required.

## 5. SQL files (in execution order)

All files start in read-only mode with `row_security = off`. With that setting, a query
that RLS would filter **fails** instead of returning partial results.

### `01-identity.sql` (catalog only, no table data)

```sql
\set ON_ERROR_STOP on
\conninfo
SET default_transaction_read_only = on;
SET row_security = off;
SELECT current_user, session_user, current_database() AS database,
       current_setting('server_version') AS server_version,
       current_setting('server_version_num')::int AS server_version_num,
       current_setting('transaction_read_only') AS read_only,
       now() AS server_now;
SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user;
```

### `02-meta.sql` (catalog, privileges, migration history)

```sql
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET row_security = off;
SET statement_timeout = '60s';

\echo '== M1 migration history'
SELECT m.version, (to_jsonb(m) - 'statements') AS meta FROM supabase_migrations.schema_migrations m ORDER BY m.version;
SELECT (SELECT array_agg(m.version::text ORDER BY m.version) FROM supabase_migrations.schema_migrations m)
       = ARRAY['001','002','003','004','005','006','007','008','009','010','011','012','013'] AS history_is_exactly_001_013;

\echo '== M2 tables, owners, RLS, privileges'
SELECT t.rel, c.oid IS NOT NULL AS present, pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
       has_table_privilege(current_user, c.oid, 'SELECT') AS can_select,
       pg_get_userbyid(c.relowner) = current_user AS current_user_owns
FROM (VALUES ('public.ai_generation_jobs'), ('public.generated_content'), ('public.content_reviews'),
             ('supabase_migrations.schema_migrations'), ('public.companies'), ('storage.objects')) AS t(rel)
LEFT JOIN pg_class c ON c.oid = to_regclass(t.rel)
ORDER BY 1;

\echo '== M3a fingerprint columns missing (expect 0 rows)'
SELECT t.rel, t.col FROM (VALUES
 ('public.ai_generation_jobs','id'),('public.ai_generation_jobs','company_id'),('public.ai_generation_jobs','policy_id'),('public.ai_generation_jobs','policy_document_id'),('public.ai_generation_jobs','campaign_id'),('public.ai_generation_jobs','created_by'),('public.ai_generation_jobs','status'),('public.ai_generation_jobs','last_message'),('public.ai_generation_jobs','created_at'),('public.ai_generation_jobs','updated_at'),
 ('public.generated_content','id'),('public.generated_content','company_id'),('public.generated_content','policy_id'),('public.generated_content','campaign_id'),('public.generated_content','content_type'),('public.generated_content','content'),('public.generated_content','status'),('public.generated_content','source_document_id'),('public.generated_content','created_by'),('public.generated_content','created_at'),('public.generated_content','updated_at'),
 ('public.content_reviews','id'),('public.content_reviews','generated_content_id'),('public.content_reviews','reviewer_id'),('public.content_reviews','status'),('public.content_reviews','notes'),('public.content_reviews','reviewed_at')
) AS t(rel, col)
WHERE to_regclass(t.rel) IS NULL
   OR NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass(t.rel) AND a.attname = t.col AND a.attnum > 0 AND NOT a.attisdropped);

\echo '== M3b Phase 8 columns present (expect 0 rows)'
SELECT attrelid::regclass, attname FROM pg_attribute
WHERE attrelid IN ('public.ai_generation_jobs'::regclass, 'public.generated_content'::regclass) AND NOT attisdropped
  AND attname IN ('attempt_count','claimed_at','lease_expires_at','worker_token','next_attempt_at','job_id','generation_requested_at','lease_expiry_count','closed_reason');

\echo '== M3c extra content_reviews columns (expect 0 rows)'
SELECT attname FROM pg_attribute WHERE attrelid = 'public.content_reviews'::regclass AND attnum > 0 AND NOT attisdropped
  AND attname NOT IN ('id','generated_content_id','reviewer_id','status','notes','reviewed_at');

\echo '== M4 Phase 8 objects present (expect 0 rows)'
SELECT 'function' AS kind, p.oid::regprocedure::text AS name FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('claim_ai_generation_jobs','advance_ai_generation_job','complete_ai_generation_job','fail_ai_generation_job','derive_ai_generation_job_review_status','sync_ai_generation_job_review_status','ai_generation_legacy_reconciliation','link_legacy_ai_job_content','close_legacy_ai_generation_job')
UNION ALL SELECT 'trigger', tgname::text FROM pg_trigger WHERE tgname = 'sync_ai_generation_job_review_status'
UNION ALL SELECT 'index', indexname::text FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('idx_generated_content_job_content_type','idx_ai_generation_jobs_queue','idx_ai_generation_jobs_expired_lease','idx_ai_generation_jobs_one_active_per_document','idx_ai_generation_jobs_requested_queue','ai_generation_jobs_id_company_id_key')
UNION ALL SELECT 'constraint', conname::text FROM pg_constraint WHERE conname IN ('ai_generation_jobs_attempt_count_check','generated_content_job_id_fkey','ai_generation_jobs_id_company_id_key','generated_content_job_company_fkey','ai_generation_jobs_lease_expiry_count_check','ai_generation_jobs_closed_reason_check')
UNION ALL SELECT 'policy', policyname::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' AND policyname = 'Admins can read ai generation jobs';

\echo '== M5 inventory difference vs migrations 001-013 (expect 0 rows)'
WITH expected(kind, rel, name) AS (VALUES
 ('constraint','public.ai_generation_jobs','ai_generation_jobs_pkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_company_id_fkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_policy_id_fkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_policy_document_id_fkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_campaign_id_fkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_created_by_fkey'),('constraint','public.ai_generation_jobs','ai_generation_jobs_status_check'),
 ('constraint','public.generated_content','generated_content_pkey'),('constraint','public.generated_content','generated_content_company_id_fkey'),('constraint','public.generated_content','generated_content_policy_id_fkey'),('constraint','public.generated_content','generated_content_campaign_id_fkey'),('constraint','public.generated_content','generated_content_created_by_fkey'),('constraint','public.generated_content','generated_content_status_check'),
 ('constraint','public.content_reviews','content_reviews_pkey'),('constraint','public.content_reviews','content_reviews_generated_content_id_fkey'),('constraint','public.content_reviews','content_reviews_reviewer_id_fkey'),('constraint','public.content_reviews','content_reviews_status_check'),
 ('index','public.ai_generation_jobs','ai_generation_jobs_pkey'),('index','public.ai_generation_jobs','idx_ai_generation_jobs_company_id'),('index','public.ai_generation_jobs','idx_ai_generation_jobs_policy_id'),('index','public.ai_generation_jobs','idx_ai_generation_jobs_status'),('index','public.ai_generation_jobs','idx_ai_generation_jobs_company_status'),
 ('index','public.generated_content','generated_content_pkey'),('index','public.generated_content','idx_generated_content_company_id'),('index','public.generated_content','idx_generated_content_company_status'),
 ('index','public.content_reviews','content_reviews_pkey'),
 ('policy','public.ai_generation_jobs','Admins can manage ai generation jobs'),
 ('policy','public.generated_content','Users can read generated content in their company'),('policy','public.generated_content','Admins can manage generated content'),
 ('policy','public.content_reviews','Users can read their review records'),('policy','public.content_reviews','Admins can manage content reviews')),
actual(kind, rel, name) AS (
 SELECT 'constraint', n.nspname || '.' || c.relname, con.conname::text FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE con.conrelid IN ('public.ai_generation_jobs'::regclass, 'public.generated_content'::regclass, 'public.content_reviews'::regclass)
 UNION ALL SELECT 'index', schemaname || '.' || tablename, indexname::text FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ('ai_generation_jobs','generated_content','content_reviews')
 UNION ALL SELECT 'policy', schemaname || '.' || tablename, policyname::text FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('ai_generation_jobs','generated_content','content_reviews'))
SELECT 'missing' AS diff, * FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) m
UNION ALL
SELECT 'unexpected', * FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) u
ORDER BY 1, 2, 3, 4;

\echo '== M6 owned sequences (expect 0 rows), publications, dependent views'
SELECT s.oid::regclass AS seq, d.refobjid::regclass AS owned_by FROM pg_class s JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass
 WHERE s.relkind = 'S' AND d.refobjid IN ('public.ai_generation_jobs'::regclass, 'public.generated_content'::regclass, 'public.content_reviews'::regclass, 'supabase_migrations.schema_migrations'::regclass);
SELECT pubname, schemaname, tablename FROM pg_publication_tables WHERE schemaname = 'public' AND tablename IN ('ai_generation_jobs','generated_content','content_reviews');
SELECT DISTINCT r.ev_class::regclass AS dependent_view, d.refobjid::regclass AS on_table FROM pg_depend d JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND r.oid = d.objid
 WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid IN ('public.ai_generation_jobs'::regclass, 'public.generated_content'::regclass, 'public.content_reviews'::regclass) AND r.ev_class <> d.refobjid;

\echo '== M7 long transactions (NULL columns = insufficient visibility, not "none") and sizes'
SELECT pid, usename, application_name, state, xact_start, now() - xact_start AS age FROM pg_stat_activity
 WHERE xact_start < now() - interval '5 minutes' AND pid <> pg_backend_pid();
SELECT s.relid::regclass AS rel, s.n_live_tup, pg_size_pretty(pg_total_relation_size(s.relid)) AS total_size FROM pg_stat_user_tables s
 WHERE s.relid IN ('public.ai_generation_jobs'::regclass, 'public.generated_content'::regclass, 'public.content_reviews'::regclass, 'supabase_migrations.schema_migrations'::regclass);
SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size;
```

### `03-corroborate.sql` (reads `companies`, `storage.objects` metadata)

```sql
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET row_security = off;
SELECT
  count(*) FILTER (WHERE starts_with(c.name, 'SAFETYXP_SECURITY_TEST_COMPANY_')) AS legacy_test_companies,
  count(*) FILTER (WHERE starts_with(c.name, 'SAFETYXP_SECURITY_TEST_'))         AS all_test_named_companies,
  array_agg(c.id ORDER BY c.id) FILTER (WHERE starts_with(c.name, 'SAFETYXP_SECURITY_TEST_COMPANY_')) AS legacy_test_company_ids,
  array_agg(DISTINCT c.industry) FILTER (WHERE starts_with(c.name, 'SAFETYXP_SECURITY_TEST_')) AS observed_industries
FROM public.companies c;
SELECT o.bucket_id, count(*) AS objects,
       count(*) FILTER (WHERE (o.metadata->>'size')::bigint = 10) AS ten_byte_objects,
       count(*) FILTER (WHERE split_part(o.name, '/', 2) IN (
         SELECT c.id::text FROM public.companies c WHERE starts_with(c.name, 'SAFETYXP_SECURITY_TEST_COMPANY_'))) AS in_legacy_test_companies
FROM storage.objects o WHERE o.bucket_id IN ('certificates', 'policy-documents') GROUP BY o.bucket_id;
```

### `10-fp-before.sql` and `12-fp-after.sql`

The two files are identical except for the output file name (`fingerprints-before.csv`
and `fingerprints-after.csv`).

```sql
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET row_security = off;
SET statement_timeout = '15min';
SET TimeZone = 'UTC';
SET DateStyle = 'ISO, YMD';
SET IntervalStyle = 'postgres';
\copy (SELECT 'ai_generation_jobs' AS t, count(*) AS n, md5(coalesce(string_agg(md5(row(j.id, j.company_id, j.policy_id, j.policy_document_id, j.campaign_id, j.created_by, j.status, j.last_message, j.created_at, j.updated_at)::text), '' ORDER BY j.id), '')) AS fp FROM public.ai_generation_jobs j UNION ALL SELECT 'generated_content', count(*), md5(coalesce(string_agg(md5(row(c.id, c.company_id, c.policy_id, c.campaign_id, c.content_type, c.content, c.status, c.source_document_id, c.created_by, c.created_at, c.updated_at)::text), '' ORDER BY c.id), '')) FROM public.generated_content c UNION ALL SELECT 'content_reviews', count(*), md5(coalesce(string_agg(md5(row(r.id, r.generated_content_id, r.reviewer_id, r.status, r.notes, r.reviewed_at)::text), '' ORDER BY r.id), '')) FROM public.content_reviews r) TO 'fingerprints-before.csv' WITH (FORMAT csv, HEADER)
```

### `11-catalog.sql` (catalog CSVs, data CSVs, migration-history CSV)

```sql
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET row_security = off;
SET statement_timeout = '15min';
SET lock_timeout = '10s';
SET TimeZone = 'UTC';
SET DateStyle = 'ISO, YMD';
SET IntervalStyle = 'postgres';
SET bytea_output = 'hex';
\copy (SELECT n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity, c.reloptions::text, c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid IN ('public.ai_generation_jobs'::regclass,'public.generated_content'::regclass,'public.content_reviews'::regclass,'supabase_migrations.schema_migrations'::regclass) ORDER BY 1,2) TO 'cat-relations.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT a.attrelid::regclass AS rel, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) AS default_expr, a.attacl::text FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid IN ('public.ai_generation_jobs'::regclass,'public.generated_content'::regclass,'public.content_reviews'::regclass,'supabase_migrations.schema_migrations'::regclass) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1,2) TO 'cat-columns.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT conrelid::regclass AS rel, conname, contype, confrelid::regclass AS references_rel, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid IN ('public.ai_generation_jobs'::regclass,'public.generated_content'::regclass,'public.content_reviews'::regclass,'supabase_migrations.schema_migrations'::regclass) OR confrelid IN ('public.ai_generation_jobs'::regclass,'public.generated_content'::regclass,'public.content_reviews'::regclass) ORDER BY 1,2) TO 'cat-constraints.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes WHERE (schemaname, tablename) IN (('public','ai_generation_jobs'),('public','generated_content'),('public','content_reviews'),('supabase_migrations','schema_migrations')) ORDER BY 1,2,3) TO 'cat-indexes.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT tgrelid::regclass AS rel, tgname, tgenabled, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('public.ai_generation_jobs'::regclass,'public.generated_content'::regclass,'public.content_reviews'::regclass) ORDER BY 1,2) TO 'cat-triggers.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('ai_generation_jobs','generated_content','content_reviews') ORDER BY 2,3) TO 'cat-policies.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT p.oid::regprocedure AS signature, p.prokind, p.prosecdef, p.proconfig::text, pg_get_userbyid(p.proowner) AS owner, p.proacl::text, md5(pg_get_functiondef(p.oid)) AS def_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p') ORDER BY 1) TO 'cat-functions.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT p.oid::regprocedure AS signature, pg_get_functiondef(p.oid) AS definition FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p') ORDER BY 1) TO 'cat-function-defs.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT pubname, schemaname, tablename FROM pg_publication_tables WHERE schemaname = 'public' AND tablename IN ('ai_generation_jobs','generated_content','content_reviews')) TO 'cat-publications.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT pg_get_userbyid(defaclrole) AS role, defaclnamespace::regnamespace AS schema, defaclobjtype, defaclacl::text FROM pg_default_acl ORDER BY 1,2,3) TO 'cat-default-acl.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT to_regclass('public.profiles') IS NOT NULL AS has_profiles, to_regclass('auth.users') IS NOT NULL AS has_auth_users, to_regprocedure('auth.uid()') IS NOT NULL AS has_auth_uid, to_regrole('anon') IS NOT NULL AS has_anon, to_regrole('authenticated') IS NOT NULL AS has_authenticated, to_regrole('service_role') IS NOT NULL AS has_service_role) TO 'cat-restore-prereqs.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT m.version, (to_jsonb(m) - 'statements')::text AS meta FROM supabase_migrations.schema_migrations m ORDER BY m.version) TO 'migration-history.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT current_database() AS database, current_user AS db_user, current_setting('server_version') AS server_version, now() AS captured_at, (SELECT max(version) FROM supabase_migrations.schema_migrations) AS current_migration_version) TO 'target-identity.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT * FROM public.ai_generation_jobs ORDER BY id) TO 'data-ai_generation_jobs.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT * FROM public.generated_content ORDER BY id) TO 'data-generated_content.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT * FROM public.content_reviews ORDER BY id) TO 'data-content_reviews.csv' WITH (FORMAT csv, HEADER)
\copy (SELECT status, count(*) FROM public.ai_generation_jobs GROUP BY 1 ORDER BY 1) TO 'dist-job-status.csv' WITH (FORMAT csv, HEADER)
```

## 6. Container shell files

### `_lib.sh`

```sh
set -eu
install -m 600 /secrets/pgpass /tmp/.pgpass
export PGPASSFILE=/tmp/.pgpass
PSQL="psql -X --no-password -v ON_ERROR_STOP=1"
guard() {
  if ! $PSQL -At -c '\conninfo' > /tmp/conninfo.txt 2> /out/conninfo.err; then echo 'ABORT 10: connection failed (see conninfo.err)'; exit 10; fi
  grep -q 'postgres.uyblrfweabzagxrpyvzr' /tmp/conninfo.txt || { echo 'ABORT 11: not connected as the Staging pooler user'; exit 11; }
  if grep -q 'mixawnnpfjosqjvfmxd' /tmp/conninfo.txt; then echo 'ABORT 12: Production ref in connection'; exit 12; fi
  cp /tmp/conninfo.txt /out/conninfo.txt
}
run() {
  name=$1; shift
  set +e; sh -c "$*"; rc=$?; set -e
  echo "$name $rc" >> /out/exitcodes.txt
  [ "$rc" -eq 0 ] || { echo "ABORT 20: step $name failed ($rc)"; exit 20; }
}
```

### `00-identity.sh`

```sh
. /work/_lib.sh
guard
$PSQL -f /work/01-identity.sql > /out/01-identity.txt 2> /out/01-identity.err || { echo 'ABORT 13: identity query failed'; exit 13; }
grep -q 'server_version_num' /out/01-identity.txt
$PSQL -f /work/02-meta.sql > /out/02-meta.txt 2> /out/02-meta.err || { echo 'ABORT 14: metadata query failed'; exit 14; }
echo 'identity + metadata captured; review 01-identity.txt and 02-meta.txt'
```

### `03-corroborate.sh`

```sh
. /work/_lib.sh
guard
$PSQL -f /work/03-corroborate.sql > /out/03-corroborate.txt 2> /out/03-corroborate.err || { echo 'ABORT 15: corroboration query failed'; exit 15; }
```

### `10-capture.sh`

```sh
. /work/_lib.sh
guard
: > /out/exitcodes.txt
{ pg_dump --version; psql --version; } > /out/tool-versions.txt
run identity_at_capture "$PSQL -f /work/01-identity.sql > /out/identity-at-capture.txt 2> /out/identity-at-capture.err"
run fp_before     "$PSQL -f /work/10-fp-before.sql 2> /out/10-fp-before.err"
run dump_targeted "pg_dump --no-password --dbname=service=safetyxp-staging --format=custom --compress=6 --lock-wait-timeout=10s --table=public.ai_generation_jobs --table=public.generated_content --table=public.content_reviews --table=supabase_migrations.schema_migrations --file=/out/phase8-targeted.dump 2> /out/pg_dump-targeted.err"
run dump_schema   "pg_dump --no-password --dbname=service=safetyxp-staging --schema-only --format=plain --lock-wait-timeout=10s --table=public.ai_generation_jobs --table=public.generated_content --table=public.content_reviews --table=supabase_migrations.schema_migrations --file=/out/phase8-targeted-schema.sql 2> /out/pg_dump-schema.err"
run dump_full     "pg_dump --no-password --dbname=service=safetyxp-staging --format=custom --compress=6 --lock-wait-timeout=10s --schema=public --schema=supabase_migrations --file=/out/phase8-full-public.dump 2> /out/pg_dump-full.err"
run catalog       "$PSQL -f /work/11-catalog.sql 2> /out/11-catalog.err"
run fp_after      "$PSQL -f /work/12-fp-after.sql 2> /out/12-fp-after.err"
cmp -s /out/fingerprints-before.csv /out/fingerprints-after.csv || { echo 'ABORT 21: data changed during capture'; exit 21; }
echo 'capture complete'
```

### `20-verify.sh` (runs with `--network none`)

```sh
set -eu
cd /out
for f in phase8-targeted.dump phase8-full-public.dump; do
  [ -s "$f" ] || { echo "ABORT 30: missing or empty $f"; exit 30; }
  pg_restore --list "$f" > "toc-$f.txt" || { echo "ABORT 31: unreadable archive $f"; exit 31; }
done
missing=0
while IFS= read -r name; do
  [ -n "$name" ] || continue
  grep -F -q -- "$name" toc-phase8-targeted.dump.txt || { echo "NOT IN TARGETED TOC: $name"; missing=1; }
done < /work/expected-toc.txt
for t in ai_generation_jobs generated_content content_reviews schema_migrations; do
  grep -E -q "TABLE DATA [a-z_]+ $t " toc-phase8-targeted.dump.txt || { echo "NO TABLE DATA: $t"; missing=1; }
done
for f in phase8-targeted-schema.sql fingerprints-before.csv fingerprints-after.csv migration-history.csv cat-relations.csv cat-columns.csv cat-constraints.csv cat-indexes.csv cat-policies.csv cat-functions.csv target-identity.csv; do
  [ -s "$f" ] || { echo "MISSING OR EMPTY: $f"; missing=1; }
done
cmp -s fingerprints-before.csv fingerprints-after.csv || { echo 'ABORT 33: fingerprint mismatch'; exit 33; }
ls -1 | grep -v -x 'SHA256SUMS.txt' | grep -v -x 'file-listing.txt' | xargs sha256sum > SHA256SUMS.txt
ls -l --time-style=+%Y-%m-%dT%H:%M:%S%z > file-listing.txt
[ "$missing" -eq 0 ] || { echo 'ABORT 32: expected objects missing'; exit 32; }
echo 'offline verification passed'
```

### `expected-toc.txt` (one name per line; derived from section 1)

```
ai_generation_jobs_pkey
ai_generation_jobs_company_id_fkey
ai_generation_jobs_policy_id_fkey
ai_generation_jobs_policy_document_id_fkey
ai_generation_jobs_campaign_id_fkey
ai_generation_jobs_created_by_fkey
idx_ai_generation_jobs_company_id
idx_ai_generation_jobs_policy_id
idx_ai_generation_jobs_status
idx_ai_generation_jobs_company_status
Admins can manage ai generation jobs
generated_content_pkey
generated_content_company_id_fkey
generated_content_policy_id_fkey
generated_content_campaign_id_fkey
generated_content_created_by_fkey
idx_generated_content_company_id
idx_generated_content_company_status
Users can read generated content in their company
Admins can manage generated content
content_reviews_pkey
content_reviews_generated_content_id_fkey
content_reviews_reviewer_id_fkey
Users can read their review records
Admins can manage content reviews
```
CHECK constraints are part of the table definition in a pg_dump TOC and have no
separate entry, so they're verified through `cat-constraints.csv` and M5 instead.

Procedure files in `$Proc` (12): `01-identity.sql`, `02-meta.sql`, `03-corroborate.sql`,
`10-fp-before.sql`, `11-catalog.sql`, `12-fp-after.sql`, `_lib.sh`, `00-identity.sh`,
`03-corroborate.sh`, `10-capture.sh`, `20-verify.sh`, `expected-toc.txt`.

## 7. Expected results and abort conditions

| Check | Expected | Abort if |
| --- | --- | --- |
| P1 ACL / encryption | Only SYSTEM, Administrators and the operator; encryption on and complete | Any broader principal; encryption not complete (value ≠ 1, or Settings not "On") |
| P2 tools | `17.11` (major 17) | Major version ≠ 17 or tools missing |
| P4 service file | Staging pooler user, `*.pooler.supabase.com` host | Host format unexpected, Staging user absent, Production ref present |
| Guard (exit 10/11/12) | `\conninfo` shows `postgres.uyblrfweabzagxrpyvzr` on the pooler host | Connection failure, wrong user, Production ref |
| `01-identity` | `current_user` = `postgres`, database `postgres`, `server_version_num` 170000–179999, `read_only` = `on` | Anything else |
| M1 | `history_is_exactly_001_013` = `t` | `f` or NULL (**unexpected migration history**) |
| M2 | All 6 present; `can_select` = `t`; for the 3 Phase 8 tables, `current_user_owns` = `t` or `rolbypassrls` = `t` | Any table missing; **insufficient privileges**. RLS would filter: `row_security = off` makes such reads fail, and that failure must not be worked around |
| M3a / M3b / M3c | 0 rows each | Any row (**missing objects**, or Phase 8 already partly applied) |
| M4 | 0 rows | Any row (Phase 8 objects already exist) |
| M5 | 0 rows | Any `missing` or `unexpected` row (schema drift; resolve before capture) |
| M6 | No owned sequences; publications and views recorded | An owned sequence (add it as an explicit `--table` after review) |
| M7 | No long transactions; sizes recorded | Long transactions present (wait); size too large for disk or timeout (re-plan) |
| P6 | 3 legacy test companies with the recorded IDs; 3×10-byte `certificates` objects in them; no `policy-documents` row | Any difference (wrong project or state changed). Investigate first |
| P7 | Freeze confirmed; latest backup time recorded | Freeze not confirmed; **no successful scheduled backup** visible, or the latest one failed or is incomplete |
| P8 `exitcodes.txt` | Every step ` 0`; fingerprints equal (exit 21 otherwise) | Any non-zero; data changed during capture |
| P9 | `offline verification passed`; host checksums match | 30–33 or any mismatch |
| P10 | Second copy verified | robocopy ≥ 8 or a hash mismatch |

## 8. What the checks prove, and what they don't

**They prove:**
- the session reached the Staging pooler user and saw the expected migration state;
- the archives are complete files that `pg_restore` can read;
- the expected objects appear in the TOC and catalog CSVs;
- data didn't change during capture (fingerprints);
- the copies are bit-identical (SHA-256).

**They don't prove:**
- that either dump **restores** cleanly;
- that ownership, ACLs and policies reproduce exactly;
- that a reverse migration works;
- that Storage can be recovered.

Scheduled backups and logical dumps are recovery **options**, not a tested rollback. No
restore or test may be run against the real Staging or Production database.

## 9. Checklists

### READY TO REVIEW (this document)
- [x] Inventory derived from 014–017, with dependencies from 001–013.
- [x] Identity guard independent of the password; credentials kept out of arguments,
  environment, logs and history.
- [x] Targeted and full logical dumps, catalog CSVs, data CSVs, migration-history CSV,
  identity record.
- [x] Offline verification, double SHA-256, second copy, abort conditions.
- [ ] Reviewed and approved by a second person.

### READY TO CAPTURE (all must be true; these are the current blockers)
- [ ] **Freeze verified:** the Staging app, uploads, generation, review/regenerate,
  certificate reissue/revoke and every external writer are paused (writer audit). The
  freeze start is recorded.
- [ ] **Device encryption complete.** It was `3` (encrypting) on 2026-10-26.
- [ ] **Staging pooler host** taken from the dashboard; the password comes from a
  trusted Staging source.
- [ ] **`<RECORDED_TEST_COMPANY_IDS>`** and the expected certificate object names from
  the earlier read-only query are written down before P6.
- [ ] **`<SECOND_PROTECTED_LOCATION>`** chosen (separately encrypted medium).
- [ ] **Latest scheduled backup** confirmed successful in the dashboard. Its time will
  be recorded in P7.
- [ ] Procedure files saved and hashed (P3), matching the reviewed text.
- [ ] Database webhooks: absence not proven. Either confirm that none exist, or accept
  this explicitly in writing.
- [ ] **Schema details validated at capture time.** P5's M1–M7 must pass. The
  `schema_migrations` version format, constraint, index and policy names, the
  privileges of `postgres` and the feasibility of the full `public` dump are all
  **unverified** until P5/P8 run. Any failure there is a STOP, not something to guess
  around.

### RECOVERY VERIFIED (none done)
- [ ] Disposable restore test: restore the dumps into a throwaway local Postgres 17,
  never Staging or Production. It needs stub roles, `auth.users` and `auth.uid()`, and
  the parent tables. Then re-run `11-catalog.sql` against it: catalog CSVs and
  fingerprints must match the snapshot.
- [ ] Reverse-migration script (017 → 014) written, reviewed by two people, and tested
  in the disposable copy: apply 014–017, reverse them, and the state must equal the
  snapshot.
- [ ] Written recovery decision signed off:
  - primary path: the reverse script plus correction of only the rows that changed;
  - fallback: the scheduled backup, with explicit acceptance that every write since that
    backup is lost project-wide and Storage files aren't restored;
  - who may trigger recovery.
- [ ] Migration history is corrected only with the tool that applied the migrations
  (CLI or SQL Editor, never mixed).
- [ ] Earlier read-only preflight checks 00–8 re-run **immediately before** 014, after
  the snapshot.

**SNAPSHOT PROCEDURE READY FOR REVIEW**
