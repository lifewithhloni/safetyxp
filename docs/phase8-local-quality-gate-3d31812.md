# Phase 8 local quality gate: 3d31812

**Final status: INCOMPLETE.** Lint and type-check pass. The production build was not run
because it would contact external services and overwrite existing build output
(see "Build: not run").

Companion report: `docs/phase8-local-test-results-3d31812.md` (tests: PASS).

## Run identity

| Item | Value |
| --- | --- |
| Branch | `feat/phase8-durable-ai-jobs` |
| Commit | `3d318125fbc1c726d039c65f216e70c5f039f778` |
| Tracked changes | None, before and after |
| Run date | 2026-10-26, 16:49–16:51 SAST (UTC+02:00) |
| Node.js / npm | v24.18.1 / 11.16.0 |
| Tools | eslint 9.39.5 (eslint-config-next 16.3.0), TypeScript 5.9.3, next 16.3.0 |

Both commands ran with the same network guard as the test report: non-loopback socket
connections and `fetch` are blocked and logged, and child processes are covered too.
**0 connection attempts were recorded.**

## Results

| Check | Command | Exit code | Result |
| --- | --- | --- | --- |
| Lint | `npm run lint` (`eslint`, flat config `eslint.config.mjs`) | 0 | **PASS**: 0 errors, 44 warnings |
| Type-check | `node_modules/.bin/tsc --noEmit --incremental false -p tsconfig.json` | 0 | **PASS**: 0 errors |
| Production build | `npm run build` (`next build`) | not run | **NOT RUN** |

### Lint warnings

The 44 warnings fall under two rules: 41 `@typescript-eslint/no-unused-vars` and
3 `react-hooks/exhaustive-deps`, spread over 16 files. **None were introduced by
Phase 8.**
- 14 of the 16 files weren't changed by the Phase 8 commit.
- In `services/ai/mock-ai-provider.ts` (16 warnings), the commit only changed two
  `xpReward` values; the unused parameters were already there on `main`.
- In `services/ai/ai-validation.test.ts` (1 warning, unused `MINIMUM_CONTENT_COUNTS`),
  the import is also unused on `main`.

### Type-check notes

`package.json` has no type-check script, so the command above is the standard
equivalent. `--incremental false` stops `tsc` from rewriting the existing
`tsconfig.tsbuildinfo`; the file's timestamp and size were the same afterwards.

`tsconfig.json` includes `.next/types/**`, which comes from an earlier build
(2026-10-20). `tsc` doesn't regenerate those route types. `next build` runs its own
type-check against freshly generated types, and that hasn't been done.

## Build: not run

`next build` in this working copy would:

1. **Upload to Sentry.** `next.config.ts` wraps the config in `withSentryConfig`
   (org `lm-media-solutions`, project `safetyxp`, `widenClientFileUpload: true`), and
   `.env.sentry-build-plugin` holds a non-empty `SENTRY_AUTH_TOKEN`. The Sentry build
   plugin would create a release and upload source maps to sentry.io.
2. **Load real credentials.** Next loads `.env.local` during a build. It holds non-empty
   `SUPABASE_SECRET_KEY`, `OPENAI_API_KEY`, `RESEND_API_KEY` and `VERCEL_OIDC_TOKEN`.
   Its Supabase URL matches **neither** the Staging nor the Production ref. Server code
   that runs during prerendering could reach that project. `NEXT_PUBLIC_*` values would
   be built into the client bundle.
3. **Fetch fonts.** `app/layout.tsx` uses `next/font/google` (`Inter`). The build
   downloads font files from Google, and fails if it can't.
4. **Send telemetry.** Next telemetry sends usage data unless `NEXT_TELEMETRY_DISABLED=1`.
5. **Overwrite existing output.** It would replace `.next/` (about 3.2 GB from a build on
   2026-10-20) and possibly `next-env.d.ts`, both git-ignored. That conflicts with the
   instruction not to overwrite existing files.

The AGENTS.md/CLAUDE.md regeneration in Next only runs under `next dev`, so the build
wouldn't modify tracked files.

### Isolated build (needs approval)

1. Export the commit outside the repository, leaving the working copy and `.next/`
   untouched: `git archive 3d31812` into a new scratch folder.
2. Link `node_modules` from the repository read-only, using a directory junction.
3. Copy no `.env*` files into the export. That leaves no Sentry token, so the upload is
   skipped, and the Supabase clients use their placeholder fallback.
4. Set `NEXT_TELEMETRY_DISABLED=1` and run `npm run build` under the network guard.
5. Fonts are the one remaining dependency. Either allow only `fonts.googleapis.com` and
   `fonts.gstatic.com` (public, read-only downloads), or accept that a fully offline
   build is expected to fail on the font download. That failure would need to be
   separated from real build errors.

## Remaining blockers

- Production build and the build-time type-check are unverified (above).
- `.env.local` points to a Supabase project that is neither Staging nor Production.
  Confirm which project that is before anyone runs the app or a build with it.
- This gate authorizes no database change. The open questions in the rollout audit
  (Staging app version and schedulers, freeze owner, backup/PITR, CLI version and
  transaction behaviour, table sizes and lock window, `config.toml`, AI provider
  settings) are still unanswered.

Raw output (`lint.out`, `tsc.out`, guard logs) is in this session's temporary scratchpad
only.
