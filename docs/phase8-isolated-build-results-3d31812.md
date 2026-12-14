# Phase 8 isolated production build: 3d31812

**Status: BUILD NOT RUN**

The required network isolation can't be reliably enforced for the project's default
build. No export was created, no build command ran, and no network traffic was
generated.

Companion reports, unchanged: `docs/phase8-local-test-results-3d31812.md` (tests: PASS)
and `docs/phase8-local-quality-gate-3d31812.md` (lint and type-check: PASS, build
deferred).

## Run identity

| Item | Value |
| --- | --- |
| Branch / commit | `feat/phase8-durable-ai-jobs` / `3d318125fbc1c726d039c65f216e70c5f039f778` (verified, no tracked changes) |
| Assessed | 2026-10-26, about 17:00 SAST (UTC+02:00) |
| Toolchain | Node v24.18.1, npm 11.16.0, next 16.3.0, @sentry/nextjs 10.73.0 |
| Build command (project) | `npm run build`, which runs `next build` |
| Exit code | n/a (not run) |

## Why the build wasn't run

Requirement 8 is the blocker: allow only `fonts.googleapis.com` and `fonts.gstatic.com`,
block everything else including direct-IP connections, and don't run the build if that
can't be reliably enforced.

1. **Turbopack is the default bundler.** In Next 16.3.0, `next build` uses Turbopack
   unless `--webpack` is passed (`node_modules/next/dist/lib/bundler.js`,
   `parseBundlerArgs`).
2. **Turbopack fetches Google Fonts natively.** The native binary
   `node_modules/@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node` contains the
   Rust HTTP client `reqwest` and the `fonts.googleapis.com` host. `app/layout.tsx` uses
   `next/font/google` (`Inter`), so the build would download fonts from native code
   inside the Node process.
3. **The available guard only covers JavaScript.** It patches `net.Socket` and `fetch`,
   so it sees only network calls made from JS. Native sockets bypass it, so it can
   neither allowlist the font hosts nor block direct-IP connections from native code.
   Proxy environment variables (`HTTPS_PROXY`) are honoured by `reqwest` by default, but
   that is voluntary, not enforcement.
4. **No OS-level control is available without changes.** The shell isn't elevated, so
   Windows Firewall rules can't be added; adding them would also change system
   configuration. Docker Desktop (29.9.1, WSL2) is installed, but enforcing the policy
   in a container would need Linux dependencies and therefore network access beyond the
   two font hosts (below).

## Isolation findings (verified locally)

- **Sentry release and upload: no token means no upload.** `@sentry/bundler-plugin-core`
  skips both when there's no auth token: "No auth token provided. Will not create
  release" and "... Will not upload source maps" (`dist/cjs/index.js`, around lines 5742
  and 5991). The token comes from `SENTRY_AUTH_TOKEN` or `.env.sentry-build-plugin`.
  That file wouldn't exist in a `git archive` export (`.env*` is git-ignored), and the
  variable isn't set in the shell. Either way, no release or upload would happen without
  the token.
- **Sentry telemetry: sent anyway.** `handleRunAfterProductionCompile` always calls
  `telemetry.emitBundlerPluginExecutionSignal()` (`handleRunAfterProductionCompile.js:37`).
  Telemetry is on by default, targets `o1.ingest.sentry.io`, and can only be turned off
  through `telemetry: false` in `next.config.ts`, with no environment switch. It runs in
  JS, so the guard would block it, but blocking it is the only way to prevent it
  without changing configuration.
- **Next telemetry:** can be turned off with `NEXT_TELEMETRY_DISABLED=1`.
- **Environment variables:** no required variable was found. The Supabase clients fall
  back to `https://placeholder.supabase.co` and placeholder keys (`lib/supabase/*.ts`),
  and the AI provider defaults to `mock`. Without a build, I can't confirm that
  prerendering succeeds without these variables. That remains an open question.
- **Existing `.next/` (about 3.2 GB) and repository files:** untouched. No export
  directory was created.

## Options (need a decision)

| Option | Enforcement | Fidelity | Extra network or changes |
| --- | --- | --- | --- |
| A. Docker: build container on an internal-only network, with an allowlisting CONNECT proxy for the two font hosts | **Strong.** Docker blocks direct and IP connections at the network level | Turbopack build, Linux toolchain | One-off pulls from Docker Hub, and `npm ci` against `registry.npmjs.org` for Linux native packages, in a separate stage before the build |
| B. Host build with `next build --webpack`, under the JS guard | Medium. The intended network paths (font loader, Sentry telemetry) are JS and guarded, but native code isn't OS-enforced | Webpack output, not the default Turbopack build | None |
| C. Windows Firewall outbound allowlist for `node.exe` (elevated) | Strong on the host | Default Turbopack build | Admin rights and a temporary system firewall change, which must be reverted |
| D. `next typegen` in a `git archive` export, then `tsc --noEmit` | Strong. No bundler and no font fetching; JS only, guarded | Fresh route types and a type-check only, not a production build | None |

Option D covers the route-type and type-check part of the objective with full
isolation. A production build still needs A, B or C.

## Limitations

- The production build, Next's build-time type-check, prerendering and bundle output
  are all **unverified**.
- The findings above come from static inspection of `node_modules` at the installed
  versions.

**BUILD NOT RUN**
