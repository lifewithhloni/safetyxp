import { afterEach, beforeAll, describe, expect, it } from "@jest/globals";
import { NextRequest } from "next/server";
import { config, middleware } from "./middleware";

/**
 * E2.3.2.4 S2: middleware must skip only the policy-document upload route, because Next.js buffers
 * (and silently truncates) request bodies on every route the middleware runs on. These tests
 * compile `config.matcher` with Next.js's own matcher builder, so they check what Next.js applies.
 */

type MiddlewareMatcher = { regexp: string; originalSource: string };
type MatcherModule = { getMiddlewareMatchers: (matcher: unknown, nextConfig: Record<string, unknown>) => MiddlewareMatcher[] };
type RouteMatcherModule = {
  getMiddlewareRouteMatcher: (matchers: MiddlewareMatcher[]) => (pathname: string, request: unknown, query: Record<string, unknown>) => boolean;
};

let runsOn: (pathname: string) => boolean;

beforeAll(async () => {
  const { getMiddlewareMatchers } = (await import("next/dist/build/analysis/get-page-static-info.js" as string)) as MatcherModule;
  const { getMiddlewareRouteMatcher } = (await import("next/dist/shared/lib/router/utils/middleware-route-matcher.js" as string)) as RouteMatcherModule;
  const matches = getMiddlewareRouteMatcher(getMiddlewareMatchers(config.matcher, {}));
  runsOn = (pathname) => matches(pathname, { headers: {} }, {});
});

describe("middleware matcher", () => {
  it.each([
    "/api/policies/11111111-1111-4111-8111-111111111111/documents/upload",
    "/api/policies/policy-1/documents/upload",
  ])("skips the policy-document upload route: %s", (pathname) => {
    expect(runsOn(pathname)).toBe(false);
  });

  it.each([
    // Similar policy routes stay included.
    "/api/policies",
    "/api/policies/policy-1",
    "/api/policies/policy-1/documents",
    "/api/policies/policy-1/documents/uploads",
    "/api/policies/policy-1/documents/upload/extra",
    "/api/policies/policy-1/documents/upload-status",
    "/api/policies/documents/upload",
    "/api/policies/a/b/documents/upload",
    "/api/policies//documents/upload",
    "/api/other/policy-1/documents/upload",
    // Other API routes stay included.
    "/api/ai/generate",
    "/api/ai/content/content-1/review",
    "/api/cron/process-ai-jobs",
    // Pages stay included.
    "/",
    "/login",
    "/today",
    "/admin/dashboard",
    "/admin/policies/policy-1",
  ])("still runs on %s", (pathname) => {
    expect(runsOn(pathname)).toBe(true);
  });

  it.each([
    "/lesson/11111111-1111-4111-8111-111111111111",
    "/quick-check/11111111-1111-4111-8111-111111111111",
    "/scenario/11111111-1111-4111-8111-111111111111",
    "/mission-complete/11111111-1111-4111-8111-111111111111",
  ])("runs on the dynamic employee route %s", (pathname) => {
    expect(runsOn(pathname)).toBe(true);
  });

  it.each(["/_next/static/chunk.js", "/_next/image", "/favicon.ico", "/logo.svg", "/hero.png"])(
    "keeps the existing static-asset exclusion: %s",
    (pathname) => {
      expect(runsOn(pathname)).toBe(false);
    },
  );

  it("adds exactly one exclusion to the previous matcher", () => {
    expect(config.matcher).toEqual([
      "/((?!_next/static|_next/image|favicon.ico|api/policies/[^/]+/documents/upload$|.*\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
    ]);
  });
});

describe("middleware behaviour is unchanged for the routes it still runs on", () => {
  const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedPublishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const savedAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  afterEach(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore("NEXT_PUBLIC_SUPABASE_URL", savedUrl);
    restore("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", savedPublishable);
    restore("NEXT_PUBLIC_SUPABASE_ANON_KEY", savedAnon);
  });

  // Without Supabase configuration the middleware makes no network call, so this runs offline.
  function withoutSupabaseConfig() {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  }

  it("still sends admin pages to login when it cannot check the session", async () => {
    withoutSupabaseConfig();
    const response = await middleware(new NextRequest("https://example.com/admin/policies/policy-1"));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://example.com/login?redirect=%2Fadmin%2Fpolicies%2Fpolicy-1");
  });

  it.each([
    "/today",
    "/lesson",
    "/lesson/11111111-1111-4111-8111-111111111111",
    "/quick-check/11111111-1111-4111-8111-111111111111",
    "/scenario/11111111-1111-4111-8111-111111111111",
    "/mission-complete/11111111-1111-4111-8111-111111111111",
    "/certificates",
    "/profile",
  ])("fails closed for the protected route %s when it cannot check the session", async (pathname) => {
    withoutSupabaseConfig();
    const response = await middleware(new NextRequest(`https://example.com${pathname}`));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`https://example.com/login?redirect=${encodeURIComponent(pathname)}`);
  });

  it.each(["/", "/lessonx", "/rewards"])("does not redirect the unprotected path %s when it cannot check the session", async (pathname) => {
    withoutSupabaseConfig();
    const response = await middleware(new NextRequest(`https://example.com${pathname}`));

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("location")).toBeNull();
  });

  it("still passes API requests through to their route handlers", async () => {
    withoutSupabaseConfig();
    const response = await middleware(new NextRequest("https://example.com/api/ai/generate", { method: "POST" }));

    expect(response.headers.get("x-middleware-next")).toBe("1");
  });
});
