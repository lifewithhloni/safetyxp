import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { reportServerError } from "@/lib/security/sentry-server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";
import {
  AiReviewError,
  approveGeneratedContent,
  publishGeneratedContent,
  regenerateGeneratedContent,
  rejectGeneratedContent,
  type AiReviewErrorCode,
} from "@/services/ai/ai-review.service";
import { POST } from "./route";

jest.mock("@/lib/security/api-security", () => {
  const actual = jest.requireActual("@/lib/security/api-security") as Record<string, unknown>;
  return {
    ...actual,
    enforceRateLimit: jest.fn(() => null),
    enforceSameOriginForMutations: jest.fn(() => null),
    requireAuthenticatedRole: jest.fn(),
  };
});

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(),
  getCurrentProfile: jest.fn(),
}));

jest.mock("@/services/ai/ai-review.service", () => {
  const actual = jest.requireActual("@/services/ai/ai-review.service") as Record<string, unknown>;
  return {
    ...actual,
    approveGeneratedContent: jest.fn(),
    rejectGeneratedContent: jest.fn(),
    publishGeneratedContent: jest.fn(),
    regenerateGeneratedContent: jest.fn(),
  };
});

const CONTENT_ID = "a3a20000-0000-4000-8000-000000000101";
const COMPANY_ID = "a3a20000-0000-4000-8000-00000000c0a1";
const ADMIN_PROFILE = { id: "a3a20000-0000-4000-8000-0000000000a1", company_id: COMPANY_ID, role: "admin" };
const TRUSTED_HASH = "0123456789abcdef".repeat(4);
const CLIENT_HASH = "f".repeat(64);
const REVIEW_ID = "a3a20000-0000-4000-8000-00000000beef";

const approveMock = approveGeneratedContent as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const rejectMock = rejectGeneratedContent as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const publishMock = publishGeneratedContent as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const regenerateMock = regenerateGeneratedContent as unknown as jest.Mock;
const authMock = requireAuthenticatedRole as unknown as jest.Mock<() => Promise<unknown>>;
const sameOriginMock = enforceSameOriginForMutations as unknown as jest.Mock<() => Response | null>;
const rateLimitMock = enforceRateLimit as unknown as jest.Mock<(...args: unknown[]) => Response | null>;
const userClientMock = createServerSupabaseClient as unknown as jest.Mock<() => Promise<unknown>>;
const sentryMock = reportServerError as unknown as jest.Mock;

type Lookup = { table?: string; columns?: string; filters: Array<[string, unknown]>; writes: string[] };
let lookup: Lookup;
let storedRow: Record<string, unknown> | null;
let lookupFault: "error" | "throw" | undefined;

function userClient() {
  return {
    from: (table: string) => {
      lookup.table = table;
      const builder = {
        select: (columns: string) => {
          lookup.columns = columns;
          return builder;
        },
        eq: (column: string, value: unknown) => {
          lookup.filters.push([column, value]);
          return builder;
        },
        update: () => {
          lookup.writes.push("update");
          return builder;
        },
        insert: () => {
          lookup.writes.push("insert");
          return builder;
        },
        maybeSingle: async () => {
          if (lookupFault === "throw") throw new Error("network reset");
          if (lookupFault === "error") return { data: null, error: { code: "57014", message: "relation generated_content timeout" } };
          const matches = storedRow
            && lookup.filters.every(([column, value]) => storedRow?.[column] === value);
          return { data: matches ? storedRow : null, error: null };
        },
      };
      return builder;
    },
  };
}

function makeRequest(body: unknown, raw = false) {
  return new NextRequest(`https://example.com/api/ai/content/${CONTENT_ID}/review`, {
    method: "POST",
    headers: {
      origin: "https://example.com",
      host: "example.com",
      "x-forwarded-for": "203.0.113.15",
      "content-type": "application/json",
    },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function call(body: unknown, contentId = CONTENT_ID, raw = false) {
  return POST(makeRequest(body, raw), { params: Promise.resolve({ contentId }) });
}

function outcome(status: string, confirmedBy = "transaction") {
  return {
    contentId: CONTENT_ID,
    status,
    reviewId: status === "PUBLISHED" ? null : REVIEW_ID,
    contentSha256: TRUSTED_HASH,
    requestId: "a3a20000-0000-4000-8000-00000000aa01",
    confirmedBy,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  lookup = { filters: [], writes: [] };
  lookupFault = undefined;
  storedRow = { id: CONTENT_ID, company_id: COMPANY_ID, content_sha256: TRUSTED_HASH };
  authMock.mockResolvedValue({ profile: ADMIN_PROFILE, response: null });
  sameOriginMock.mockReturnValue(null);
  rateLimitMock.mockReturnValue(null);
  userClientMock.mockImplementation(async () => userClient());
  approveMock.mockResolvedValue(outcome("APPROVED"));
  rejectMock.mockResolvedValue(outcome("REJECTED"));
  publishMock.mockResolvedValue(outcome("PUBLISHED"));
});

describe("successful review actions", () => {
  it("approves with the trusted database hash and optional notes", async () => {
    const response = await call({ action: "approve", notes: "Looks good" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      result: { id: CONTENT_ID, status: "APPROVED", reviewId: REVIEW_ID, confirmedBy: "transaction" },
    });
    expect(approveMock.mock.calls).toEqual([[CONTENT_ID, { expectedContentSha256: TRUSTED_HASH, notes: "Looks good" }]]);
  });

  it("approves without notes, passing NULL notes", async () => {
    await call({ action: "approve" });
    await call({ action: "approve", notes: null });

    expect(approveMock.mock.calls.map(([, input]) => (input as { notes: unknown }).notes)).toEqual([null, null]);
  });

  it("rejects with the trusted hash and the required notes", async () => {
    const response = await call({ action: "reject", notes: "Needs rework" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      result: { id: CONTENT_ID, status: "REJECTED", reviewId: REVIEW_ID, confirmedBy: "transaction" },
    });
    expect(rejectMock.mock.calls).toEqual([[CONTENT_ID, { expectedContentSha256: TRUSTED_HASH, notes: "Needs rework" }]]);
  });

  it("publishes through the transactional service only, with no hash lookup and no notes", async () => {
    const response = await call({ action: "publish" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      result: { id: CONTENT_ID, status: "PUBLISHED", reviewId: null, confirmedBy: "transaction" },
    });
    expect(publishMock.mock.calls).toEqual([[CONTENT_ID]]);
    expect(userClientMock).not.toHaveBeenCalled();
  });

  it("never returns the content hash, request ID or content payload", async () => {
    const response = await call({ action: "approve" });

    const text = await response.text();
    expect(text).not.toContain(TRUSTED_HASH);
    expect(text).not.toContain("aa01");
  });
});

describe("trusted content hash", () => {
  it("reads only the stored hash, scoped by content ID and the admin's company", async () => {
    await call({ action: "approve" });

    expect(lookup.table).toBe("generated_content");
    expect(lookup.columns).toBe("id, company_id, content_sha256");
    expect(lookup.filters).toEqual([["id", CONTENT_ID], ["company_id", COMPANY_ID]]);
    expect(lookup.writes).toEqual([]);
  });

  it("ignores a client-supplied hash and uses the database value", async () => {
    await call({ action: "approve", expectedContentSha256: CLIENT_HASH });
    await call({ action: "reject", notes: "No", expectedContentSha256: CLIENT_HASH });

    expect((approveMock.mock.calls[0][1] as { expectedContentSha256: string }).expectedContentSha256).toBe(TRUSTED_HASH);
    expect((rejectMock.mock.calls[0][1] as { expectedContentSha256: string }).expectedContentSha256).toBe(TRUSTED_HASH);
  });

  it("returns not_found for another company's content without calling the service", async () => {
    storedRow = { id: CONTENT_ID, company_id: "a3a20000-0000-4000-8000-00000000c0b1", content_sha256: TRUSTED_HASH };

    const response = await call({ action: "approve" });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ success: false, outcome: "not_found", error: "Generated content not found." });
    expect(approveMock).not.toHaveBeenCalled();
  });

  it("returns not_found for missing content without calling the service", async () => {
    storedRow = null;

    const response = await call({ action: "reject", notes: "No" });

    expect(response.status).toBe(404);
    expect(rejectMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a NULL stored hash", null],
    ["a malformed stored hash", "not-a-hash"],
    ["an upper-case stored hash", TRUSTED_HASH.toUpperCase()],
  ])("fails safely on %s without calculating a replacement", async (_label, hash) => {
    storedRow = { id: CONTENT_ID, company_id: COMPANY_ID, content_sha256: hash };

    const response = await call({ action: "approve" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      success: false,
      outcome: "content_version_unavailable",
      error: "The content version could not be verified.",
    });
    expect(approveMock).not.toHaveBeenCalled();
    expect(sentryMock).toHaveBeenCalledTimes(1);
  });

  it.each([["error"], ["throw"]] as Array<["error" | "throw"]>)("returns lookup_failed without details when the lookup reports %s", async (fault) => {
    lookupFault = fault;

    const response = await call({ action: "approve" });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ success: false, outcome: "lookup_failed", error: "Generated content could not be loaded." });
    expect(text).not.toContain("relation");
    expect(approveMock).not.toHaveBeenCalled();
  });
});

describe("request validation", () => {
  it.each([["not-a-uuid"], [""], [`${CONTENT_ID}x`]])("returns the existing not-found contract for content ID %s before reading the body", async (id) => {
    const response = await call({ action: "approve" }, id);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(userClientMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed JSON", "{not json", true, "Request body must be valid JSON."],
    ["an empty body", "", true, "Request body must be valid JSON."],
    ["an array body", [{ action: "approve" }], false, "Request body must be a JSON object."],
    ["a JSON null body", null, false, "Request body must be a JSON object."],
    ["a missing action", {}, false, "A valid review action is required."],
    ["an unknown action", { action: "delete" }, false, "A valid review action is required."],
    ["an upper-case action", { action: "APPROVE" }, false, "A valid review action is required."],
    ["a non-string action", { action: 1 }, false, "A valid review action is required."],
    ["non-string notes", { action: "approve", notes: 42 }, false, "Review notes must be text."],
    ["object notes", { action: "reject", notes: { text: "x" } }, false, "Review notes must be text."],
    ["notes over 2,000 characters", { action: "approve", notes: "x".repeat(2001) }, false, "Review notes must be 2,000 characters or fewer."],
    ["notes over 2,000 astral characters", { action: "reject", notes: "😀".repeat(2001) }, false, "Review notes must be 2,000 characters or fewer."],
    ["rejection without notes", { action: "reject" }, false, "Rejection notes are required."],
    ["rejection with NULL notes", { action: "reject", notes: null }, false, "Rejection notes are required."],
    ["rejection with blank notes", { action: "reject", notes: "   " }, false, "Rejection notes are required."],
    ["publication with notes", { action: "publish", notes: "Ship it" }, false, "Publishing does not accept review notes."],
    ["publication with empty notes", { action: "publish", notes: "" }, false, "Publishing does not accept review notes."],
    ["publication with NULL notes", { action: "publish", notes: null }, false, "Publishing does not accept review notes."],
    ["a client actor ID", { action: "approve", actorId: "attacker" }, false, "Only action and notes may be supplied."],
    ["a client admin actor ID", { action: "approve", adminActorId: "attacker" }, false, "Only action and notes may be supplied."],
    ["a client company ID", { action: "approve", companyId: "other" }, false, "Only action and notes may be supplied."],
    ["a client request ID", { action: "publish", requestId: "a3a20000-0000-4000-8000-00000000dead" }, false, "Only action and notes may be supplied."],
    ["a client status", { action: "approve", status: "PUBLISHED" }, false, "Only action and notes may be supplied."],
  ])("rejects %s with 400 before any lookup or service call", async (_label, body, raw, message) => {
    const response = await call(body, CONTENT_ID, raw);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ success: false, outcome: "invalid_request", error: message });
    expect(userClientMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
    expect(rejectMock).not.toHaveBeenCalled();
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("accepts notes of exactly 2,000 characters", async () => {
    const response = await call({ action: "approve", notes: "x".repeat(2000) });

    expect(response.status).toBe(200);
  });
});

describe("authentication and request guards", () => {
  it.each([
    ["an unauthenticated request", 401, "Unauthorized."],
    ["an employee", 403, "Forbidden."],
    ["an admin without a company", 403, "Forbidden."],
  ])("returns the auth guard response for %s", async (_label, status, message) => {
    authMock.mockResolvedValueOnce({ profile: null, response: Response.json({ error: message }, { status }) });

    const response = await call({ action: "approve" });

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: message });
    expect(authMock).toHaveBeenCalledWith(["admin", "super_admin"]);
    expect(userClientMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
  });

  it("returns 401 when the guard yields neither a profile nor a response", async () => {
    authMock.mockResolvedValueOnce({ profile: null, response: null });

    const response = await call({ action: "publish" });

    expect(response.status).toBe(401);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("returns the same-origin rejection before authenticating", async () => {
    sameOriginMock.mockReturnValueOnce(Response.json({ error: "Forbidden." }, { status: 403 }));

    const response = await call({ action: "approve" });

    expect(response.status).toBe(403);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("keeps the existing review rate limit", async () => {
    rateLimitMock.mockReturnValueOnce(Response.json({ error: "Too many requests." }, { status: 429 }));

    const response = await call({ action: "approve" });

    expect(response.status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ key: "ai-content-review", maxRequests: 30, windowMs: 60_000 }));
    expect(authMock).not.toHaveBeenCalled();
  });
});

describe("service error mapping", () => {
  // Typed as a complete record so a new service error code fails type-checking until mapped here.
  const expectedStatus: Record<AiReviewErrorCode, number> = {
    invalid_request: 400,
    notes_required: 400,
    notes_too_long: 400,
    notes_not_allowed: 400,
    forbidden: 403,
    not_found: 404,
    invalid_transition: 409,
    content_changed: 409,
    approval_hash_missing: 409,
    invalid_content_hash: 500,
    lookup_failed: 500,
    request_id_conflict: 500,
    review_failed: 500,
    state_unknown: 500,
  };

  it.each(Object.entries(expectedStatus))("maps %s to HTTP %i with its fixed message", async (code, status) => {
    const serviceError = new AiReviewError(code as AiReviewErrorCode, {}, new Error("relation generated_content 0xDEADBEEF"));
    approveMock.mockRejectedValueOnce(serviceError);

    const response = await call({ action: "approve" });

    expect(response.status).toBe(status);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      success: false,
      outcome: code,
      error: code === "forbidden" ? "Forbidden." : serviceError.message,
    });
    expect(text).not.toContain("DEADBEEF");
    expect(sentryMock).not.toHaveBeenCalled();
  });

  it("includes the current status for invalid_transition", async () => {
    publishMock.mockRejectedValueOnce(new AiReviewError("invalid_transition", { currentStatus: "REJECTED" }));

    const response = await call({ action: "publish" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      success: false,
      outcome: "invalid_transition",
      error: "This review action is not allowed for the content's current status.",
      currentStatus: "REJECTED",
    });
  });

  it("never presents an unknown outcome as success", async () => {
    rejectMock.mockRejectedValueOnce(new AiReviewError("state_unknown"));

    const response = await call({ action: "reject", notes: "No" });

    expect(response.status).toBe(500);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.success).toBe(false);
    expect(body.outcome).toBe("state_unknown");
    expect(body).not.toHaveProperty("result");
  });

  it("returns a generic 500 for an unexpected error and reports it with identifier-free tags", async () => {
    const unexpected = new Error(`permission denied ${CONTENT_ID} token=secret`);
    approveMock.mockRejectedValueOnce(unexpected);

    const response = await call({ action: "approve" });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "Review action failed." });
    expect(text).not.toContain("token=secret");
    expect(sentryMock).toHaveBeenCalledWith(unexpected, { component: "api", operation: "ai_content_review", runtime: "nodejs" });
  });
});

describe("replayed and audit-confirmed outcomes", () => {
  it.each([["replay"], ["audit_lookup"]])("labels a %s outcome as such instead of presenting it as a fresh transition", async (confirmedBy) => {
    approveMock.mockResolvedValueOnce(outcome("APPROVED", confirmedBy));

    const response = await call({ action: "approve" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      result: { id: CONTENT_ID, status: "APPROVED", reviewId: REVIEW_ID, confirmedBy },
    });
  });
});

describe("no side effects outside the transactional service", () => {
  it.each([
    ["approve", { action: "approve" }],
    ["reject", { action: "reject", notes: "No" }],
    ["publish", { action: "publish" }],
  ])("%s calls exactly one service function and writes nothing itself", async (_label, body) => {
    await call(body);

    expect(approveMock.mock.calls.length + rejectMock.mock.calls.length + publishMock.mock.calls.length).toBe(1);
    expect(lookup.writes).toEqual([]);
    expect(regenerateMock).not.toHaveBeenCalled();
  });
});
