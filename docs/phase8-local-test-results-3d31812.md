# Phase 8 local test results: 3d31812

**Final status: PASS**

Both test commands exited with code 0, with no failures, skips or warnings, and no
outbound network attempts. This covers local automated tests only. It does not show
that the migrations are safe on Staging (see "Limitations").

## Run identity

| Item | Value |
| --- | --- |
| Branch | `feat/phase8-durable-ai-jobs` |
| Commit | `3d318125fbc1c726d039c65f216e70c5f039f778` |
| Tracked changes at run time | None (`git status --porcelain --untracked-files=no` was empty before and after) |
| Run date | 2026-10-26, 16:46:15–16:46:53 SAST (UTC+02:00) |
| Node.js / npm | v24.18.1 / 11.16.0 |
| Key packages | jest 29.7.0, ts-jest 29.4.12, @electric-sql/pglite 0.2.17 |
| Host | Windows 11 Pro 10.0.26200 |

## Commands and results

| # | Command | Exit code | Result | Duration |
| --- | --- | --- | --- | --- |
| 1 | `npm run test:migrations` (`node --test supabase/tests/ai-generation-jobs-migrations.test.mjs`) | 0 | 9 suites, 71 tests: 71 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo | 7.95 s |
| 2 | `npm test -- --runInBand` (`jest --runInBand`) | 0 | 61 of 61 suites passed; 440 of 440 tests passed; 0 snapshots | 14.65 s |

Both commands ran sequentially, each with the network guard below preloaded through
`NODE_OPTIONS=--require <guard>`.

Phase 8 suites in command 2, all `PASS`:
- `supabase/tests/migrations.test.ts` reruns the PGlite suite from command 1 and requires `# fail 0`.
- `services/ai/ai-job-worker.test.ts`
- `services/ai/ai-generation-safety.test.ts`
- `app/api/ai/generate/route.test.ts`
- `app/api/cron/cron-routes.test.ts`
- `services/ai/ai-review.service.test.ts`

Skipped tests, warnings, errors: none. The Jest output has no `console.error`,
`console.warn`, `console.log`, ts-jest diagnostics, deprecation warnings, open-handle or
worker-failure messages. The migration output has no warnings or errors.

## External services

**No external service was contacted.**

Before the run:
- No test file, Jest configuration or setup file loads `.env*` files. Only standalone
  scripts outside the test suite call `loadEnvConfig`.
- The shell had no Supabase, OpenAI, Resend, cron, Sentry, database or email
  environment variables set.

Result: the Supabase clients fall back to `https://placeholder.supabase.co`
(`lib/supabase/admin.ts:3`, `client.ts:3`, `server.ts:26`). The OpenAI test uses a dummy
key and stubs the request method, and the Resend test only checks the constructor.
No real credentials were present.

Static review couldn't rule out every unmocked code path that might reach the
placeholder Supabase host. Both commands therefore ran with a runtime guard, kept
outside the repository in the session scratchpad. It:
- patched `net.Socket.prototype.connect`, which carries every TCP/TLS connection, so
  any non-loopback target was refused and logged before DNS resolution;
- patched `globalThis.fetch` the same way;
- was inherited by child processes through `NODE_OPTIONS`, including the `node --test`
  child spawned by `migrations.test.ts`.

A self-test confirmed that `https.get`, `fetch` and a spawned child were each blocked.

Guard logs from the run: the guard loaded in 5 processes for command 1 and 6 for
command 2. **0 connection attempts were recorded**, whether blocked or allowed, and
loopback included. Limitation: standalone DNS-only lookups (`dns.resolve*`) were not
intercepted. Any connection attempt would still have been logged and blocked before
its lookup.

No Supabase CLI commands, remote SQL, migrations against a remote database,
deployments or git write operations were run. The tests did not change the working
tree.

## Limitations

- **PostgreSQL version.** The migration suite runs on PGlite 0.2.17, which bundles
  **PostgreSQL 16.4** (version string in `node_modules/@electric-sql/pglite/dist/postgres.wasm`).
  Staging runs **PostgreSQL 17.6**. PG16 supports every feature the migrations use,
  including `ON DELETE SET NULL (column)` (PG15+), but behaviour on 17.6 hasn't been tested.
- **Stub schema.** The suite applies the real files `004` and `014`–`017` on top of a
  minimal stub of `001` and the Supabase roles and grants
  (`supabase/tests/ai-generation-jobs-migrations.test.mjs`). The stub doesn't cover
  Staging's actual grants, policies, ownership, row counts, lock contention, or the
  transaction behaviour of the Supabase CLI or SQL Editor.
- **Mocked application tests.** The Jest suites use mocked Supabase clients and in-memory
  stores, so they verify application logic, not behaviour against a live database.
- Lint, typecheck and `next build` were not part of this run.

## Raw output

The full console output and guard logs were saved outside the repository, in this
session's scratchpad (`test-migrations.out`, `test-jest.out`,
`guard-test-migrations.log`, `guard-jest.log`, `net-guard.cjs`). The scratchpad is
temporary, so this report is the lasting record.
