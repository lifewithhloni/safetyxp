import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { RequestCookies } from "next/dist/server/web/spec-extension/cookies";
import {
  appendMutableCookies,
  MutableRequestCookiesAdapter,
} from "next/dist/server/web/spec-extension/adapters/request-cookies";

/**
 * E2.3.2.4 S2: middleware no longer runs on the upload route, so the route refreshes the Supabase
 * session itself. These tests run the real route, the real api-security guards, the real
 * lib/supabase/server client and the real @supabase/ssr client. Only these are replaced:
 * - next/headers cookies(): Next.js's own mutable cookie store for route handlers;
 * - global fetch: an in-memory Supabase Auth/REST stand-in (any other host throws, so no network);
 * - the service-role client, extraction and job creation, at their module boundaries.
 * The response's Set-Cookie headers are built with Next.js's own appendMutableCookies, exactly as
 * the App Router does for every route-handler response.
 */

// A reserved .invalid host, so nothing here can resolve even if the stand-in were bypassed.
const SUPABASE_ORIGIN = "http://s2auth.test.invalid";
const AUTH_COOKIE = "sb-s2auth-auth-token";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_ORIGIN;
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "s2-test-publishable-key";

type CookieStore = ReturnType<typeof MutableRequestCookiesAdapter.wrap>;
const mockCookies: { store: CookieStore | null } = { store: null };

jest.mock("next/headers", () => ({
  cookies: async () => mockCookies.store,
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

const mockUpload = jest.fn(async () => ({ error: null }));
const mockInsert = jest.fn(async () => ({ error: null }));
const mockPolicyCompanyIds: { allowed: string } = { allowed: "company-a" };

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "policies") {
        const filters: Record<string, unknown> = {};
        const query = {
          select: () => query,
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return query;
          },
          maybeSingle: async () => ({
            data: filters.company_id === mockPolicyCompanyIds.allowed ? { id: filters.id, company_id: filters.company_id, title: "Policy" } : null,
            error: null,
          }),
        };
        return query;
      }
      return { insert: mockInsert };
    },
    storage: { from: () => ({ upload: mockUpload, remove: jest.fn(async () => ({ error: null })) }) },
  },
}));

jest.mock("@/services/ai/document-analysis.service", () => ({
  extractAndPersistDocumentText: jest.fn(async () => ({ text: "Synthetic extracted text." })),
  SUPPORTED_MIME_TYPES: new Set(["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]),
}));

jest.mock("@/services/ai/ai-job.service", () => ({
  createAiGenerationJob: jest.fn(async () => ({ jobId: "job-session" })),
}));

type RoutePost = typeof import("./route").POST;
let POST: RoutePost;

const ADMIN = { id: "8a5c0f8e-1111-4111-8111-000000000001", email: "admin@example.test" };
const PROFILE = {
  id: ADMIN.id,
  company_id: "company-a",
  email: ADMIN.email,
  first_name: "Ada",
  last_name: "Admin",
  role: "admin",
  job_title: null,
  department_id: null,
  employee_number: null,
  avatar_url: null,
};

/** A structurally valid but unsigned JWT; the stand-in, not a signature, decides whether it is valid. */
function fakeJwt(label: string, expiresAt: number) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: ADMIN.id, role: "authenticated", exp: expiresAt, session_id: label })}.c2lnbmF0dXJl`;
}

function session(label: string, expiresAt: number) {
  return {
    access_token: fakeJwt(label, expiresAt),
    refresh_token: `refresh-${label}`,
    token_type: "bearer",
    expires_in: Math.max(0, expiresAt - Math.floor(Date.now() / 1000)),
    expires_at: expiresAt,
    user: { id: ADMIN.id, aud: "authenticated", role: "authenticated", email: ADMIN.email },
  };
}

function authCookieValue(value: object) {
  return `base64-${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
}

function decodeAuthCookie(value: string) {
  return JSON.parse(Buffer.from(value.slice("base64-".length), "base64url").toString("utf8")) as { access_token: string; refresh_token: string };
}

type Call = { method: string; path: string; search: string; authorization: string | null };
let calls: Call[] = [];
let validAccessTokens = new Set<string>();
let refreshResult: (() => Response) | null = null;
let fetchSpy: ReturnType<typeof jest.spyOn>;

function installSupabaseStandIn() {
  fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== SUPABASE_ORIGIN) throw new Error(`Unexpected network request to ${url.origin}`);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const authorization = headers.get("authorization");
    calls.push({ method: init?.method ?? "GET", path: url.pathname, search: url.search, authorization });

    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      if (!refreshResult) return Response.json({ code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }, { status: 400 });
      return refreshResult();
    }
    if (url.pathname === "/auth/v1/user") {
      const token = authorization?.replace(/^Bearer /, "") ?? "";
      if (!validAccessTokens.has(token)) return Response.json({ code: 403, error_code: "bad_jwt", msg: "invalid JWT" }, { status: 403 });
      return Response.json({ id: ADMIN.id, aud: "authenticated", role: "authenticated", email: ADMIN.email });
    }
    if (url.pathname === "/rest/v1/profiles") {
      const token = authorization?.replace(/^Bearer /, "") ?? "";
      if (!validAccessTokens.has(token)) return Response.json({ message: "JWT expired" }, { status: 401 });
      const accept = headers.get("accept") ?? "";
      return Response.json(accept.includes("vnd.pgrst.object") ? PROFILE : [PROFILE]);
    }
    throw new Error(`Unexpected Supabase request ${url.pathname}`);
  });
}

function useRequestCookies(cookieHeader: string | null) {
  const headers = new Headers(cookieHeader ? { cookie: cookieHeader } : {});
  mockCookies.store = MutableRequestCookiesAdapter.wrap(new RequestCookies(headers));
}

/** Runs the route and returns its response with the Set-Cookie headers Next.js would add. */
async function upload() {
  const formData = new FormData();
  formData.set("file", new File(["%PDF-1.7\nsynthetic\n%%EOF\n"], "policy.pdf", { type: "application/pdf" }));
  const request = new NextRequest("https://example.com/api/policies/policy-1/documents/upload", {
    method: "POST",
    headers: { origin: "https://example.com", host: "example.com", "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 200) + 1}` },
    body: formData,
  });
  const response = await POST(request, { params: Promise.resolve({ policyId: "policy-1" }) });
  const headers = new Headers(response.headers);
  appendMutableCookies(headers, mockCookies.store as CookieStore);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, setCookies: headers.getSetCookie() };
}

function authSetCookies(setCookies: string[]) {
  return setCookies.filter((cookie) => cookie.startsWith(`${AUTH_COOKIE}=`) || cookie.startsWith(`${AUTH_COOKIE}.`));
}

beforeAll(async () => {
  ({ POST } = await import("./route"));
});

beforeEach(() => {
  calls = [];
  validAccessTokens = new Set();
  refreshResult = null;
  mockPolicyCompanyIds.allowed = "company-a";
  mockUpload.mockClear();
  mockInsert.mockClear();
  installSupabaseStandIn();
});

afterAll(() => {
  fetchSpy?.mockRestore();
});

describe("upload route session handling without middleware (E2.3.2.4 S2)", () => {
  it("rejects a request with no session with 401, without any Supabase call, Storage write or row", async () => {
    useRequestCookies(null);
    const result = await upload();

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "Unauthorized." });
    expect(calls).toEqual([]);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("lets an administrator with a valid session upload, without refreshing or rewriting cookies", async () => {
    const current = session("current", Math.floor(Date.now() / 1000) + 3600);
    validAccessTokens.add(current.access_token);
    useRequestCookies(`${AUTH_COOKIE}=${authCookieValue(current)}`);

    const result = await upload();

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ success: true, jobId: "job-session" });
    expect(calls.filter((call) => call.path === "/auth/v1/token")).toEqual([]);
    expect(authSetCookies(result.setCookies)).toEqual([]);
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });

  it("refreshes an expired access token once, uses the new token, and returns the refreshed cookie to the browser", async () => {
    const expired = session("expired", Math.floor(Date.now() / 1000) - 60);
    const refreshed = session("refreshed", Math.floor(Date.now() / 1000) + 3600);
    validAccessTokens.add(refreshed.access_token);
    refreshResult = () => Response.json(refreshed);
    useRequestCookies(`${AUTH_COOKIE}=${authCookieValue(expired)}`);

    const result = await upload();

    expect(result.status).toBe(201);
    // One refresh only: the second client inside getCurrentProfile reads the refreshed cookie.
    expect(calls.filter((call) => call.path === "/auth/v1/token")).toHaveLength(1);
    expect(calls.find((call) => call.path === "/rest/v1/profiles")?.authorization).toBe(`Bearer ${refreshed.access_token}`);
    expect(calls.some((call) => call.authorization === `Bearer ${expired.access_token}`)).toBe(false);

    const cookies = authSetCookies(result.setCookies);
    expect(cookies).toHaveLength(1);
    const value = decodeURIComponent(cookies[0].split(";")[0].slice(`${AUTH_COOKIE}=`.length));
    expect(decodeAuthCookie(value)).toMatchObject({ access_token: refreshed.access_token, refresh_token: refreshed.refresh_token });
    expect(cookies[0]).toMatch(/Path=\//i);
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });

  it("rejects an expired session whose refresh token is no longer valid with 401, and stores nothing", async () => {
    const expired = session("revoked", Math.floor(Date.now() / 1000) - 60);
    useRequestCookies(`${AUTH_COOKIE}=${authCookieValue(expired)}`);

    // supabase-js logs the refused refresh with console.warn; that is expected here.
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await upload();
    warn.mockRestore();

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "Unauthorized." });
    expect(calls.filter((call) => call.path === "/auth/v1/token").length).toBeGreaterThanOrEqual(1);
    expect(calls.some((call) => call.path === "/rest/v1/profiles")).toBe(false);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
    // The dead session cookie is cleared in the browser rather than kept.
    const cookies = authSetCookies(result.setCookies);
    expect(cookies.length).toBeGreaterThanOrEqual(1);
    for (const cookie of cookies) expect(cookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it("keeps company isolation after a refresh: another company's policy is not found", async () => {
    const expired = session("expired-b", Math.floor(Date.now() / 1000) - 60);
    const refreshed = session("refreshed-b", Math.floor(Date.now() / 1000) + 3600);
    validAccessTokens.add(refreshed.access_token);
    refreshResult = () => Response.json(refreshed);
    mockPolicyCompanyIds.allowed = "company-b";
    useRequestCookies(`${AUTH_COOKIE}=${authCookieValue(expired)}`);

    const result = await upload();

    expect(result.status).toBe(404);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });
});
