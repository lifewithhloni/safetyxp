// AI content review through the transactional database function. Approval, rejection and
// publication must go only through supabaseAdmin.rpc("review_generated_content"); the audit
// lookup is the only other database access, and only when no database response was received.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const getCurrentProfile = jest.fn<() => Promise<unknown>>();
const createServerSupabaseClient = jest.fn<() => Promise<unknown>>();
const rpc = jest.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>();
const supabaseAdminFrom = jest.fn<(table: string) => unknown>();
const reportServerError = jest.fn();

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient,
  getCurrentProfile,
}));

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc,
    from: supabaseAdminFrom,
  },
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError,
}));

import {
  AiReviewError,
  approveGeneratedContent,
  publishGeneratedContent,
  rejectGeneratedContent,
  type AiReviewErrorCode,
} from "./ai-review.service";

const CONTENT_ID = "a3a20000-0000-4000-8000-000000000101";
const COMPANY_ID = "a3a20000-0000-4000-8000-00000000c0a1";
const ADMIN_PROFILE = { id: "a3a20000-0000-4000-8000-0000000000a1", company_id: COMPANY_ID, role: "admin" };
const HASH = "0123456789abcdef".repeat(4);
const REVIEW_ID = "a3a20000-0000-4000-8000-00000000beef";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALLOWED_SENTRY_KEYS = new Set(["component", "operation", "failure_scope", "outcome", "error_code"]);

type AuditEvent = { user_id: string | null; entity_id: string; action: string; metadata: Record<string, unknown> };
let auditEvents: AuditEvent[];
let auditFault: "error" | "throw" | undefined;
let auditFilters: Array<[string, unknown]>;

function auditBuilder() {
  const filters: Array<[string, unknown]> = [];
  const builder = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      filters.push([column, value]);
      return builder;
    },
    maybeSingle: async () => {
      auditFilters = filters;
      if (auditFault === "throw") throw new Error("network reset");
      if (auditFault === "error") return { data: null, error: { code: "57014", message: "timeout" } };
      const requestId = filters.find(([column]) => column === "metadata->>requestId")?.[1];
      const matches = auditEvents.filter((event) => event.metadata.requestId === requestId);
      return { data: matches[0] ?? null, error: null };
    },
  };
  return builder;
}

function rpcArgs(call = 0) {
  return rpc.mock.calls[call]?.[1] as Record<string, unknown>;
}

function success(status: string, overrides: Record<string, unknown> = {}) {
  return async (_name: string, args: Record<string, unknown>) => ({
    data: { status, reviewId: status === "PUBLISHED" ? null : REVIEW_ID, contentSha256: HASH, requestId: args.p_request_id, replayed: false, ...overrides },
    error: null,
  });
}

function rpcError(code: string, message: string, details: string | null = null) {
  return async () => ({ data: null, error: { code, message, details, hint: null } });
}

async function expectReviewError(promise: Promise<unknown>, code: AiReviewErrorCode) {
  const error = await promise.then(
    () => {
      throw new Error("Expected the review action to fail.");
    },
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(AiReviewError);
  expect((error as AiReviewError).code).toBe(code);
  return error as AiReviewError;
}

const approve = (input: unknown = { expectedContentSha256: HASH }) => approveGeneratedContent(CONTENT_ID, input as never);
const reject = (input: unknown = { expectedContentSha256: HASH, notes: "Needs rework" }) => rejectGeneratedContent(CONTENT_ID, input as never);
const publish = () => publishGeneratedContent(CONTENT_ID);

beforeEach(() => {
  jest.clearAllMocks();
  auditEvents = [];
  auditFault = undefined;
  auditFilters = [];
  getCurrentProfile.mockResolvedValue(ADMIN_PROFILE);
  supabaseAdminFrom.mockImplementation(() => auditBuilder());
  rpc.mockImplementation(success("APPROVED"));
});

describe("transactional RPC arguments", () => {
  it("approves through review_generated_content with the verified actor, lowercase hash and trimmed notes", async () => {
    const outcome = await approve({ expectedContentSha256: HASH.toUpperCase(), notes: "  Looks good  " });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][0]).toBe("review_generated_content");
    expect(rpcArgs()).toEqual({
      p_content_id: CONTENT_ID,
      p_actor_id: ADMIN_PROFILE.id,
      p_action: "approve",
      p_expected_sha256: HASH,
      p_notes: "Looks good",
      p_request_id: expect.stringMatching(UUID_V4),
    });
    expect(outcome).toEqual({
      contentId: CONTENT_ID,
      status: "APPROVED",
      reviewId: REVIEW_ID,
      contentSha256: HASH,
      requestId: rpcArgs().p_request_id,
      confirmedBy: "transaction",
    });
  });

  it("sends NULL approval notes when none, or only spaces, are supplied", async () => {
    await approve({ expectedContentSha256: HASH });
    await approve({ expectedContentSha256: HASH, notes: null });
    await approve({ expectedContentSha256: HASH, notes: "    " });

    expect(rpc.mock.calls.map(([, args]) => args.p_notes)).toEqual([null, null, null]);
  });

  it("rejects through the function with required notes", async () => {
    rpc.mockImplementation(success("REJECTED"));

    const outcome = await reject({ expectedContentSha256: HASH, notes: " Needs rework " });

    expect(rpcArgs()).toEqual({
      p_content_id: CONTENT_ID,
      p_actor_id: ADMIN_PROFILE.id,
      p_action: "reject",
      p_expected_sha256: HASH,
      p_notes: "Needs rework",
      p_request_id: expect.stringMatching(UUID_V4),
    });
    expect(outcome.status).toBe("REJECTED");
  });

  it("publishes with NULL expected hash and NULL notes", async () => {
    rpc.mockImplementation(success("PUBLISHED"));

    const outcome = await publish();

    expect(rpcArgs()).toEqual({
      p_content_id: CONTENT_ID,
      p_actor_id: ADMIN_PROFILE.id,
      p_action: "publish",
      p_expected_sha256: null,
      p_notes: null,
      p_request_id: expect.stringMatching(UUID_V4),
    });
    expect(outcome).toEqual(expect.objectContaining({ status: "PUBLISHED", reviewId: null, confirmedBy: "transaction" }));
  });

  it("generates a fresh random request ID for every operation", async () => {
    await approve();
    await approve();
    rpc.mockImplementation(success("PUBLISHED"));
    await publish();

    const ids = rpc.mock.calls.map(([, args]) => args.p_request_id);
    expect(ids.every((id) => UUID_V4.test(String(id)))).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it("ignores client-supplied actor, company and request fields", async () => {
    await approve({
      expectedContentSha256: HASH,
      actorId: "attacker",
      p_actor_id: "attacker",
      companyId: "other-company",
      requestId: "a3a20000-0000-4000-8000-00000000dead",
    });

    expect(rpcArgs().p_actor_id).toBe(ADMIN_PROFILE.id);
    expect(rpcArgs().p_request_id).not.toBe("a3a20000-0000-4000-8000-00000000dead");
    expect(Object.keys(rpcArgs()).sort()).toEqual(
      ["p_action", "p_actor_id", "p_content_id", "p_expected_sha256", "p_notes", "p_request_id"]
    );
  });
});

describe("no direct writes", () => {
  it.each([
    ["approve", () => approve(), "APPROVED"],
    ["reject", () => reject(), "REJECTED"],
    ["publish", () => publish(), "PUBLISHED"],
  ] as Array<[string, () => Promise<unknown>, string]>)(
    "%s never updates content, inserts reviews or writes audit events itself",
    async (_label, action, status) => {
      rpc.mockImplementation(success(status));

      await action();

      expect(rpc).toHaveBeenCalledTimes(1);
      expect(supabaseAdminFrom).not.toHaveBeenCalled();
      expect(createServerSupabaseClient).not.toHaveBeenCalled();
    }
  );
});

describe("input validation before the database", () => {
  it.each([
    ["a missing input object", undefined],
    ["the old string-notes call", "Looks good"],
    ["a missing hash", {}],
    ["a non-string hash", { expectedContentSha256: 42 }],
    ["a short hash", { expectedContentSha256: "abc123" }],
    ["a 65-character hash", { expectedContentSha256: `${HASH}a` }],
    ["a non-hex hash", { expectedContentSha256: "g".repeat(64) }],
    ["a hash with surrounding spaces", { expectedContentSha256: ` ${HASH} ` }],
  ])("refuses approval and rejection with %s as invalid_content_hash", async (_label, input) => {
    await expectReviewError(approveGeneratedContent(CONTENT_ID, input as never), "invalid_content_hash");
    await expectReviewError(rejectGeneratedContent(CONTENT_ID, input as never), "invalid_content_hash");

    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", { expectedContentSha256: HASH }],
    ["null", { expectedContentSha256: HASH, notes: null }],
    ["empty", { expectedContentSha256: HASH, notes: "" }],
    ["spaces only", { expectedContentSha256: HASH, notes: "     " }],
  ])("requires rejection notes (%s)", async (_label, input) => {
    await expectReviewError(reject(input), "notes_required");

    expect(rpc).not.toHaveBeenCalled();
  });

  it("trims only spaces, like btrim in the database function", async () => {
    rpc.mockImplementation(success("REJECTED"));

    await reject({ expectedContentSha256: HASH, notes: "\tNeeds rework\n" });

    expect(rpcArgs().p_notes).toBe("\tNeeds rework\n");
  });

  it("accepts exactly 2,000 characters, counted as code points like char_length", async () => {
    await approve({ expectedContentSha256: HASH, notes: "x".repeat(2000) });
    await approve({ expectedContentSha256: HASH, notes: "😀".repeat(2000) });

    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["2,001 characters", "x".repeat(2001)],
    ["2,001 astral characters", "😀".repeat(2001)],
    ["2,001 characters that trim to fewer", ` ${"x".repeat(1999)} `.padEnd(2001, " ")],
  ])("refuses notes of %s as notes_too_long", async (_label, notes) => {
    await expectReviewError(approve({ expectedContentSha256: HASH, notes }), "notes_too_long");
    await expectReviewError(reject({ expectedContentSha256: HASH, notes }), "notes_too_long");

    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses non-string notes as invalid_request", async () => {
    await expectReviewError(approve({ expectedContentSha256: HASH, notes: 7 }), "invalid_request");

    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([["not-a-uuid"], [""], [`${CONTENT_ID}x`]])("returns not_found for a malformed content ID %s without calling the database", async (id) => {
    await expectReviewError(approveGeneratedContent(id, { expectedContentSha256: HASH }), "not_found");
    await expectReviewError(publishGeneratedContent(id), "not_found");

    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("authorisation and company scope", () => {
  it.each([
    ["no signed-in profile", null],
    ["an employee", { id: "employee-1", company_id: COMPANY_ID, role: "employee" }],
    ["an admin without a company", { id: "admin-1", company_id: null, role: "admin" }],
  ])("forbids %s from every review action before any database call", async (_label, profile) => {
    getCurrentProfile.mockResolvedValue(profile);

    for (const action of [() => approve(), () => reject(), () => publish()]) {
      const error = await expectReviewError(action(), "forbidden");
      expect(error.message).toBe("Forbidden");
    }

    expect(rpc).not.toHaveBeenCalled();
    expect(supabaseAdminFrom).not.toHaveBeenCalled();
  });

  it("accepts a super_admin and passes their own ID", async () => {
    getCurrentProfile.mockResolvedValue({ id: "a3a20000-0000-4000-8000-00000000005a", company_id: COMPANY_ID, role: "super_admin" });

    await approve();

    expect(rpcArgs().p_actor_id).toBe("a3a20000-0000-4000-8000-00000000005a");
  });

  it("returns not_found when the function finds no content in the actor's company", async () => {
    rpc.mockImplementation(rpcError("P0001", "not_found"));

    await expectReviewError(approve(), "not_found");

    expect(reportServerError).not.toHaveBeenCalled();
  });

  it("returns forbidden when the function's in-transaction actor check fails", async () => {
    rpc.mockImplementation(rpcError("P0001", "forbidden"));

    const error = await expectReviewError(publish(), "forbidden");

    expect(error.message).toBe("Forbidden");
  });
});

describe("RPC error mapping", () => {
  const mapping: Array<[string, AiReviewErrorCode, boolean]> = [
    ["invalid_request", "invalid_request", true],
    ["invalid_action", "invalid_request", true],
    ["forbidden", "forbidden", false],
    ["not_found", "not_found", false],
    ["invalid_transition", "invalid_transition", false],
    ["invalid_content_hash", "invalid_content_hash", true],
    ["content_changed", "content_changed", false],
    ["approval_hash_missing", "approval_hash_missing", false],
    ["notes_required", "notes_required", false],
    ["notes_too_long", "notes_too_long", false],
    ["notes_not_allowed", "notes_not_allowed", true],
    ["request_id_conflict", "request_id_conflict", true],
    ["transition_failed", "review_failed", true],
  ];

  it.each(mapping)("maps %s to %s with a fixed message and no audit lookup", async (dbCode, code, reported) => {
    rpc.mockImplementation(rpcError("P0001", dbCode));

    const error = await expectReviewError(approve(), code);

    expect(error.message).not.toContain(dbCode === code ? "P0001" : dbCode);
    expect(supabaseAdminFrom).not.toHaveBeenCalled();
    expect(reportServerError).toHaveBeenCalledTimes(reported ? 1 : 0);
  });

  it("carries the current status from invalid_transition details", async () => {
    rpc.mockImplementation(rpcError("P0001", "invalid_transition", "REJECTED"));

    const error = await expectReviewError(publish(), "invalid_transition");

    expect(error.currentStatus).toBe("REJECTED");
  });

  it.each([
    ["an unrecognised P0001 message", "P0001", "generated_content_immutable"],
    ["a prototype key as the message", "P0001", "constructor"],
    ["permission denied", "42501", "permission denied for function review_generated_content"],
    ["a missing function", "PGRST202", "Could not find the function public.review_generated_content"],
    ["a statement timeout", "57014", "canceling statement due to statement timeout"],
  ])("maps %s to review_failed without exposing it, reporting it, or claiming success", async (_label, code, message) => {
    rpc.mockImplementation(rpcError(code, message));

    const error = await expectReviewError(approve(), "review_failed");

    expect(error.message).toBe("The review action could not be completed. Nothing was changed.");
    expect(error.message).not.toContain(message);
    expect(supabaseAdminFrom).not.toHaveBeenCalled();
    expect(reportServerError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "review_failed" }));
  });
});

describe("replayed and unanswered operations", () => {
  it("reports a replayed response as the original outcome without querying current status", async () => {
    rpc.mockImplementation(success("APPROVED", { replayed: true }));

    const outcome = await approve();

    expect(outcome.confirmedBy).toBe("replay");
    expect(outcome.status).toBe("APPROVED");
    expect(supabaseAdminFrom).not.toHaveBeenCalled();
  });

  it("does not accept a response whose status does not match the requested action", async () => {
    rpc.mockImplementation(success("PUBLISHED"));

    await expectReviewError(approve(), "state_unknown");
  });

  function committedEvent(args: Record<string, unknown>, overrides: Partial<AuditEvent> = {}): AuditEvent {
    return {
      user_id: ADMIN_PROFILE.id,
      entity_id: CONTENT_ID,
      action: "Generated Content Approved",
      metadata: { requestId: args.p_request_id, toStatus: "APPROVED", contentSha256: HASH, reviewId: REVIEW_ID },
      ...overrides,
    };
  }

  it.each([
    ["a response with no database error code", async (_name: string, args: Record<string, unknown>) => {
      auditEvents.push(committedEvent(args));
      return { data: null, error: { code: "", message: "TypeError: fetch failed", details: null, hint: null } };
    }],
    ["a thrown call after the transaction committed", async (_name: string, args: Record<string, unknown>) => {
      auditEvents.push(committedEvent(args));
      throw new Error("socket hang up");
    }],
    ["a malformed success response", async (_name: string, args: Record<string, unknown>) => {
      auditEvents.push(committedEvent(args));
      return { data: "unexpected", error: null };
    }],
  ])("confirms %s only through this request's audit event", async (_label, implementation) => {
    rpc.mockImplementation(implementation as never);

    const outcome = await approve();

    expect(outcome).toEqual({
      contentId: CONTENT_ID,
      status: "APPROVED",
      reviewId: REVIEW_ID,
      contentSha256: HASH,
      requestId: rpcArgs().p_request_id,
      confirmedBy: "audit_lookup",
    });
    expect(supabaseAdminFrom).toHaveBeenCalledWith("audit_logs");
    expect(auditFilters).toEqual([
      ["entity_type", "generated_content"],
      ["metadata->>requestId", rpcArgs().p_request_id],
    ]);
    expect(reportServerError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "ambiguous_confirmed_by_audit" }));
  });

  it("returns state_unknown, never success, when no audit event exists for the request", async () => {
    rpc.mockImplementation(async () => ({ data: null, error: { message: "fetch failed", details: null, hint: null } }));

    const error = await expectReviewError(approve(), "state_unknown");

    expect(error.message).toBe("The outcome of the review action could not be confirmed.");
    expect(reportServerError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "state_unknown" }));
  });

  it.each([
    ["another actor", { user_id: "a3a20000-0000-4000-8000-0000000000a2" }],
    ["other content", { entity_id: "a3a20000-0000-4000-8000-000000000999" }],
    ["another action", { action: "Generated Content Rejected" }],
  ])("does not treat an audit event for %s as proof", async (_label, overrides) => {
    rpc.mockImplementation(async (_name: string, args: Record<string, unknown>) => {
      auditEvents.push(committedEvent(args, overrides));
      throw new Error("socket hang up");
    });

    await expectReviewError(approve(), "state_unknown");
  });

  it.each([["error"], ["throw"]] as Array<["error" | "throw"]>)("returns state_unknown when the audit lookup itself fails (%s)", async (fault) => {
    auditFault = fault;
    rpc.mockImplementation(async () => {
      throw new Error("socket hang up");
    });

    await expectReviewError(approve(), "state_unknown");
  });
});

describe("error safety", () => {
  it("keeps Sentry tags free of identifiers, hashes and notes", async () => {
    const scenarios = [
      rpcError("P0001", "request_id_conflict"),
      rpcError("42501", `permission denied ${CONTENT_ID}`),
      async () => {
        throw new Error(`socket hang up ${CONTENT_ID}`);
      },
    ];
    for (const scenario of scenarios) {
      rpc.mockImplementation(scenario as never);
      await approve({ expectedContentSha256: HASH, notes: "Confidential reviewer note" }).catch(() => undefined);
    }

    expect(reportServerError).toHaveBeenCalledTimes(3);
    for (const [, tags] of reportServerError.mock.calls) {
      for (const [key, value] of Object.entries(tags as Record<string, unknown>)) {
        expect(ALLOWED_SENTRY_KEYS.has(key)).toBe(true);
        for (const secret of [CONTENT_ID, ADMIN_PROFILE.id, COMPANY_ID, HASH, "Confidential"]) {
          expect(String(value)).not.toContain(secret);
        }
      }
    }
  });

  it("gives every error code a fixed message that never contains a raw database error", () => {
    const codes: AiReviewErrorCode[] = [
      "forbidden",
      "not_found",
      "lookup_failed",
      "invalid_request",
      "invalid_content_hash",
      "notes_required",
      "notes_too_long",
      "notes_not_allowed",
      "invalid_transition",
      "content_changed",
      "approval_hash_missing",
      "request_id_conflict",
      "review_failed",
      "state_unknown",
    ];
    for (const code of codes) {
      const error = new AiReviewError(code, {}, new Error("relation generated_content 0xDEADBEEF"));
      expect(error.message).toBe(new AiReviewError(code).message);
      expect(error.message).not.toContain("DEADBEEF");
    }
  });
});
