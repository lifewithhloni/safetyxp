# Phase 8 isolated type generation and type-check: 3d31812

**Status: TYPECHECK PASS**

Next.js route types were freshly generated in an isolated export of the commit, and
TypeScript reported 0 errors against them. No network connection was attempted. **This
is not a production build.** `next build` was not run, and the production build remains
unverified (`docs/phase8-isolated-build-results-3d31812.md`: BUILD NOT RUN).

## Identity

| Item | Value |
| --- | --- |
| Branch / commit | `feat/phase8-durable-ai-jobs` / `3d318125fbc1c726d039c65f216e70c5f039f778` (verified before and after; no tracked changes) |
| Run date | 2026-10-26, 17:02–17:03 SAST (UTC+02:00) |
| Toolchain | Node v24.18.1, next 16.3.0, TypeScript 5.9.3 |

## Isolation

- **Export.** `git archive --format=tar 3d31812 | tar -x --exclude='.env*' --exclude='.sentryclirc'`
  went into a new, empty scratch directory outside the repository. 389 of 389 tracked
  files were exported. Every text file matches the commit blob once line endings are
  normalised; the archive wrote CRLF because `core.autocrlf=true`.
- **No credentials.** The commit tracks no `.env*`, `.sentryclirc`, key or credential
  files. The export holds none, and the untracked `supabase/config.toml` isn't in it.
  Application source files are included as committed, among them `sentry.*.config.ts`,
  which carries the public DSN and no auth token.
- **Dependencies.** The repository `node_modules` was shared through an NTFS directory
  junction created in the export (`New-Item -ItemType Junction`). The original
  `node_modules` directory's modification time was unchanged, no `node_modules/.cache`
  was created, and no entry within three levels changed during the run.
- **Original repository untouched.** `.next/` (newest file 2026-10-20 08:34),
  `next-env.d.ts`, `tsconfig.tsbuildinfo`, every tracked file and the existing reports
  were all unchanged.

## Commands

Both commands ran from the export with these settings:
- `NEXT_TELEMETRY_DISABLED=1`;
- `SENTRY_AUTH_TOKEN` and `CI` unset;
- `HTTP(S)_PROXY`/`ALL_PROXY` set to `http://127.0.0.1:9`, a dead local port, so any
  native client that honours them fails closed;
- `NODE_OPTIONS=--require net-guard-strict.cjs`.

| # | Command | Exit code | Result |
| --- | --- | --- | --- |
| 1 | `node node_modules/next/dist/bin/next typegen` | 0 | "✓ Types generated successfully" |
| 2 | `node_modules/.bin/tsc --noEmit --incremental false -p tsconfig.json` | 0 | **0 errors** |

### Fresh route types

`typegen` created the export's `.next/` from scratch; there was none before. It wrote
four files at 17:02:
- `types/routes.d.ts`: 27 app routes and 23 route handlers, including
  `/api/cron/process-ai-jobs`, `/api/ai/generate` and `/api/ai/jobs/[jobId]`;
- `types/validator.ts`: 51 validation entries;
- `types/cache-life.d.ts`;
- `types/root-params.d.ts`.

It also created `next-env.d.ts` and left `tsconfig.json` unchanged.

`tsc --listFilesOnly` confirms that all four fresh files were part of the check. They
are identical, line endings aside, to the repository's 2026-10-20 `.next/types`. The
earlier quality-gate type-check therefore ran against equivalent route types.

### Warnings

One, from loading `next.config.ts`: `[@sentry/nextjs] Importing withSentryConfig from
@sentry/nextjs is deprecated and will stop working in v11. Import it from
@sentry/nextjs/config instead.` This doesn't affect the result, but it needs attention
before upgrading to Sentry v11.

## Network evidence

- **Strict guard** (JS layer, no allowlist). It blocks every non-loopback `net.Socket`
  connect (direct-IP connections included), every `fetch`, and `dns.lookup/resolve*`,
  callback and promise forms. It covers child processes through `NODE_OPTIONS`. A
  self-test before the run blocked a DNS lookup, a DNS resolve, a direct-IP
  connection, a `fetch` and a child-process connection.
  **Run logs: the guard loaded in each process, and 0 connection, DNS or fetch
  attempts were recorded, whether blocked or allowed.**
- **OS-level monitor.** `Get-NetTCPConnection` was polled for remote connections owned
  by any `node.exe` started during the run. It covers native sockets too.
  **It recorded 0 remote TCP connections** across 5 polls during typegen and 26
  during tsc.
- **Code path.** `next typegen` loads the config, loads the native SWC bindings, checks
  the TypeScript setup (no install was needed, because all type packages are present)
  and writes the type files. It doesn't start Turbopack, fetch fonts, or run any Sentry
  release or upload logic.

## Limitations

- **Not a production build.** Bundling, prerendering, `next/font` downloads and the
  build's own type-check step weren't exercised.
- **The OS monitor samples.** Polls were roughly 100–400 ms apart, so it can't prove that
  no short-lived native connection happened between them. It observes but can't block.
  Native code (SWC) is not OS-enforced; the native component known to make network
  calls, Turbopack's font fetcher, isn't invoked by `typegen` or `tsc`.
- The export is a Windows checkout (CRLF) using Windows native binaries. A
  Linux/Vercel environment wasn't tested.

## Artifacts

These are in this session's temporary scratchpad, not the repository:
- the export `typecheck-3d31812/` (left in place; nothing was deleted);
- `typegen.out` and `tsc-isolated.out`;
- `guard-typegen.log` and `guard-tsc-isolated.log`;
- `monitor-typegen.log` and `monitor-tsc.log`;
- `net-guard-strict.cjs` and `tcp-monitor.ps1`.

**TYPECHECK PASS**
