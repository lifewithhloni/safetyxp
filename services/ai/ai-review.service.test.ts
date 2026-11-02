// AI content review state transitions. Uses a small in-memory database that applies the same
// eq filters as PostgREST and lets a test inject per-call faults or interleave a concurrent
// write between the service's read and its conditional update.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const getCurrentProfile = jest.fn<() => Promise<unknown>>();
const createServerSupabaseClient = jest.fn<() => Promise<unknown>>();
const supabaseAdminFrom = jest.fn<(table: string) => unknown>();

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient,
  getCurrentProfile,
}));

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: supabaseAdminFrom,
  },
}));

import {
  AiReviewError,
  approveGeneratedContent,
  publishGeneratedContent,
  rejectGeneratedContent,
  type AiReviewErrorCode,
} from "./ai-review.service";

type Row = Record<string, unknown>;
type Call = {
  client: "user" | "admin";
  table: string;
  op: "select" | "insert" | "update";
  payload?: Row;
  filters: Array<[string, unknown]>;
  terminal: "await" | "single" | "maybeSingle";
};
// "error": fails without writing. "commit_then_error": writes, then reports an error.
// "noop": reports success with zero rows and writes nothing. "throw": the call rejects.
type Fault = "error" | "commit_then_error" | "noop" | "throw";

const COMPANY_ID = "company-a";
const OTHER_COMPANY_ID = "company-b";
const CONTENT_ID = "content-123";
const ADMIN_PROFILE = { id: "admin-1", company_id: COMPANY_ID, role: "admin" };

let db: Record<string, Row[]>;
let calls: Call[];
let faultHook: (call: Call) => Fault | undefined;
let beforeUpdate: (() => void) | undefined;

function result(call: Call, rows: Row[], error?: { code: string; message: string }) {
  if (error) return { data: null, error };
  if (call.terminal === "await") return { data: rows, error: null };
  if (rows.length === 1) return { data: rows[0], error: null };
  if (rows.length === 0 && call.terminal === "maybeSingle") return { data: null, error: null };
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

function execute(call: Call) {
  calls.push(call);
  if (call.op === "update") {
    beforeUpdate?.();
    beforeUpdate = undefined;
  }
  const fault = faultHook(call);
  if (fault === "throw") throw new Error("network reset");
  const dbError = { code: "57014", message: "canceling statement due to statement timeout" };
  if (fault === "error") return result(call, [], dbError);
  if (fault === "noop") return result(call, []);

  const table = (db[call.table] ??= []);
  const matches = (row: Row) => call.filters.every(([column, value]) => row[column] === value);
  let rows: Row[];
  if (call.op === "insert") {
    table.push({ ...(call.payload as Row) });
    rows = [{ ...(call.payload as Row) }];
  } else if (call.op === "update") {
    rows = [];
    for (const row of table) {
      if (matches(row)) {
        Object.assign(row, call.payload);
        rows.push({ id: row.id, status: row.status });
      }
    }
  } else {
    rows = table.filter(matches).map((row) => ({ ...row }));
  }
  if (fault === "commit_then_error") return result(call, [], dbError);
  return result(call, rows);
}

function createBuilder(client: Call["client"], table: string) {
  const call: Call = { client, table, op: "select", filters: [], terminal: "await" };
  const settle = () => {
    try {
      return Promise.resolve(execute(call));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const builder = {
    select: () => builder,
    insert: (payload: Row) => {
      call.op = "insert";
      call.payload = payload;
      return settle();
    },
    update: (payload: Row) => {
      call.op = "update";
      call.payload = payload;
      return builder;
    },
    eq: (column: string, value: unknown) => {
      call.filters.push([column, value]);
      return builder;
    },
    single: () => {
      call.terminal = "single";
      return settle();
    },
    maybeSingle: () => {
      call.terminal = "maybeSingle";
      return settle();
    },
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      settle().then(onFulfilled, onRejected),
  };
  return builder;
}

function contentRow(overrides: Row = {}): Row {
  return {
    id: CONTENT_ID,
    company_id: COMPANY_ID,
    policy_id: "policy-1",
    campaign_id: "campaign-1",
    content_type: "lessons",
    content: { version: 1 },
    status: "UNDER_REVIEW",
    source_document_id: "doc-1",
    created_by: "admin-0",
    updated_at: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function stored() {
  return db.generated_content.find((row) => row.id === CONTENT_ID) as Row;
}

function contentUpdates() {
  return calls.filter((call) => call.table === "generated_content" && call.op === "update");
}

function isContentUpdate(call: Call) {
  return call.table === "generated_content" && call.op === "update";
}

function isReadBack(call: Call) {
  return call.table === "generated_content" && call.op === "select" && calls.some(isContentUpdate);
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

const actions = {
  approve: () => approveGeneratedContent(CONTENT_ID, "Looks good"),
  reject: () => rejectGeneratedContent(CONTENT_ID, "Needs rewrite"),
  publish: () => publishGeneratedContent(CONTENT_ID),
};

beforeEach(() => {
  jest.clearAllMocks();
  calls = [];
  faultHook = () => undefined;
  beforeUpdate = undefined;
  db = { generated_content: [contentRow()], content_reviews: [] };

  getCurrentProfile.mockResolvedValue(ADMIN_PROFILE);
  createServerSupabaseClient.mockImplementation(async () => ({ from: (table: string) => createBuilder("user", table) }));
  supabaseAdminFrom.mockImplementation((table: string) => createBuilder("admin", table));
});

describe("approval", () => {
  it("approves UNDER_REVIEW content and records the review exactly as before", async () => {
    await expect(approveGeneratedContent(CONTENT_ID, "Looks good")).resolves.toEqual({ id: CONTENT_ID, status: "APPROVED" });

    expect(stored().status).toBe("APPROVED");
    const [update] = contentUpdates();
    expect(update.client).toBe("user");
    expect(update.payload).toEqual({ status: "APPROVED", updated_at: expect.any(String) });
    expect(db.content_reviews).toEqual([{
      generated_content_id: CONTENT_ID,
      reviewer_id: ADMIN_PROFILE.id,
      status: "approved",
      notes: "Looks good",
      reviewed_at: expect.any(String),
    }]);
  });

  it.each([["REJECTED"], ["APPROVED"], ["PUBLISHED"], ["AI_GENERATED"], ["READY_FOR_REVIEW"], ["FAILED"]])(
    "refuses to approve %s content without updating or recording a review",
    async (status) => {
      db.generated_content = [contentRow({ status })];

      const error = await expectReviewError(actions.approve(), "invalid_transition");

      expect(error.currentStatus).toBe(status);
      expect(contentUpdates()).toEqual([]);
      expect(db.content_reviews).toEqual([]);
      expect(stored().status).toBe(status);
    }
  );
});

describe("rejection", () => {
  it("rejects UNDER_REVIEW content and records the review", async () => {
    await expect(rejectGeneratedContent(CONTENT_ID, "Needs rewrite")).resolves.toEqual({ id: CONTENT_ID, status: "REJECTED" });

    expect(stored().status).toBe("REJECTED");
    expect(db.content_reviews).toEqual([expect.objectContaining({
      generated_content_id: CONTENT_ID,
      reviewer_id: ADMIN_PROFILE.id,
      status: "rejected",
      notes: "Needs rewrite",
    })]);
  });

  it.each([["REJECTED"], ["APPROVED"], ["PUBLISHED"], ["AI_GENERATED"]])(
    "refuses to reject %s content without updating or recording a review",
    async (status) => {
      db.generated_content = [contentRow({ status })];

      const error = await expectReviewError(actions.reject(), "invalid_transition");

      expect(error.currentStatus).toBe(status);
      expect(contentUpdates()).toEqual([]);
      expect(db.content_reviews).toEqual([]);
      expect(stored().status).toBe(status);
    }
  );
});

describe("publishing", () => {
  it("publishes APPROVED content without recording a review", async () => {
    db.generated_content = [contentRow({ status: "APPROVED" })];

    await expect(publishGeneratedContent(CONTENT_ID)).resolves.toEqual({ id: CONTENT_ID, status: "PUBLISHED" });

    expect(stored().status).toBe("PUBLISHED");
    expect(db.content_reviews).toEqual([]);
  });

  it.each([["UNDER_REVIEW"], ["REJECTED"], ["PUBLISHED"], ["AI_GENERATED"], ["FAILED"]])(
    "refuses to publish %s content without updating",
    async (status) => {
      db.generated_content = [contentRow({ status })];

      const error = await expectReviewError(actions.publish(), "invalid_transition");

      expect(error.currentStatus).toBe(status);
      expect(contentUpdates()).toEqual([]);
      expect(stored().status).toBe(status);
    }
  );

  it("refuses to publish rejected content even after a second approval attempt", async () => {
    db.generated_content = [contentRow({ status: "REJECTED" })];

    await expectReviewError(actions.approve(), "invalid_transition");
    await expectReviewError(actions.publish(), "invalid_transition");

    expect(stored().status).toBe("REJECTED");
  });
});

describe("conditional updates and concurrency", () => {
  const conditionalCases: Array<[keyof typeof actions, string]> = [
    ["approve", "UNDER_REVIEW"],
    ["reject", "UNDER_REVIEW"],
    ["publish", "APPROVED"],
  ];

  it.each(conditionalCases)("%s updates conditionally on ID, company and the expected status", async (action, from) => {
    db.generated_content = [contentRow({ status: from })];

    await actions[action]();

    const [update] = contentUpdates();
    expect(update.filters).toEqual([
      ["id", CONTENT_ID],
      ["company_id", COMPANY_ID],
      ["status", from],
    ]);
  });

  it("never publishes after a concurrent rejection between the read and the update", async () => {
    db.generated_content = [contentRow({ status: "APPROVED" })];
    beforeUpdate = () => {
      stored().status = "REJECTED";
    };

    const error = await expectReviewError(actions.publish(), "conflict");

    expect(error.currentStatus).toBe("REJECTED");
    expect(stored().status).toBe("REJECTED");
  });

  it("returns conflict when a concurrent approval wins, without recording a second review", async () => {
    beforeUpdate = () => {
      stored().status = "APPROVED";
    };

    const error = await expectReviewError(actions.approve(), "conflict");

    expect(error.currentStatus).toBe("APPROVED");
    expect(db.content_reviews).toEqual([]);
  });

  it("returns conflict when a concurrent rejection wins an approval", async () => {
    beforeUpdate = () => {
      stored().status = "REJECTED";
    };

    await expectReviewError(actions.approve(), "conflict");

    expect(stored().status).toBe("REJECTED");
    expect(db.content_reviews).toEqual([]);
  });

  it("does not report success when the conditional update affects no row", async () => {
    faultHook = (call) => (isContentUpdate(call) ? "noop" : undefined);

    const error = await expectReviewError(actions.approve(), "update_failed");

    expect(error.currentStatus).toBe("UNDER_REVIEW");
    expect(stored().status).toBe("UNDER_REVIEW");
    expect(db.content_reviews).toEqual([]);
  });

  it.each([["commit_then_error"], ["throw-after-commit"]])(
    "confirms the transition by read-back when the update reports %s but committed",
    async (mode) => {
      db.generated_content = [contentRow({ status: "APPROVED" })];
      faultHook = (call) => {
        if (!isContentUpdate(call)) return undefined;
        if (mode === "commit_then_error") return "commit_then_error";
        stored().status = "PUBLISHED";
        return "throw";
      };

      await expect(actions.publish()).resolves.toEqual({ id: CONTENT_ID, status: "PUBLISHED" });
    }
  );

  it("records the review when an approval is confirmed by read-back", async () => {
    faultHook = (call) => (isContentUpdate(call) ? "commit_then_error" : undefined);

    await expect(actions.approve()).resolves.toEqual({ id: CONTENT_ID, status: "APPROVED" });

    expect(db.content_reviews).toHaveLength(1);
  });

  it.each([["error"], ["throw"]])(
    "returns update_failed, not invalid_transition, for a genuine database %s that left the status unchanged",
    async (fault) => {
      db.generated_content = [contentRow({ status: "APPROVED" })];
      faultHook = (call) => (isContentUpdate(call) ? (fault as Fault) : undefined);

      const error = await expectReviewError(actions.publish(), "update_failed");

      expect(error.message).not.toContain("statement timeout");
      expect(stored().status).toBe("APPROVED");
    }
  );

  it("returns conflict when the read-back after an ambiguous update shows a different status", async () => {
    db.generated_content = [contentRow({ status: "APPROVED" })];
    faultHook = (call) => {
      if (!isContentUpdate(call)) return undefined;
      stored().status = "REJECTED";
      return "error";
    };

    const error = await expectReviewError(actions.publish(), "conflict");

    expect(error.currentStatus).toBe("REJECTED");
  });

  it.each([["error"], ["throw"]])("returns state_unknown when an ambiguous update cannot be read back (%s)", async (fault) => {
    db.generated_content = [contentRow({ status: "APPROVED" })];
    faultHook = (call) => {
      if (isContentUpdate(call)) return "commit_then_error";
      if (isReadBack(call)) return fault as Fault;
      return undefined;
    };

    await expectReviewError(actions.publish(), "state_unknown");
  });

  it("returns update_failed when an unapplied update cannot be read back", async () => {
    faultHook = (call) => {
      if (isContentUpdate(call)) return "noop";
      if (isReadBack(call)) return "error";
      return undefined;
    };

    await expectReviewError(actions.approve(), "update_failed");
  });

  it("returns not_found when the content disappears before the update", async () => {
    beforeUpdate = () => {
      db.generated_content = [];
    };

    await expectReviewError(actions.approve(), "not_found");

    expect(db.content_reviews).toEqual([]);
  });

  it.each([["error"], ["throw"]])("returns lookup_failed, not not_found, when the initial read reports %s", async (fault) => {
    faultHook = (call) => (call.table === "generated_content" && call.op === "select" ? (fault as Fault) : undefined);

    const error = await expectReviewError(actions.approve(), "lookup_failed");

    expect(error.message).not.toContain("statement timeout");
    expect(contentUpdates()).toEqual([]);
  });
});

describe("authorisation and company scope", () => {
  it.each([
    ["an employee", { id: "employee-1", company_id: COMPANY_ID, role: "employee" }],
    ["an admin without a company", { id: "admin-1", company_id: null, role: "admin" }],
    ["no signed-in profile", null],
  ])("forbids %s from every review action before any database call", async (_label, profile) => {
    getCurrentProfile.mockResolvedValue(profile);

    for (const action of Object.values(actions)) {
      const error = await expectReviewError(action(), "forbidden");
      expect(error.message).toBe("Forbidden");
    }

    expect(createServerSupabaseClient).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(stored().status).toBe("UNDER_REVIEW");
  });

  it("accepts a super_admin", async () => {
    getCurrentProfile.mockResolvedValue({ id: "super-1", company_id: COMPANY_ID, role: "super_admin" });

    await expect(actions.approve()).resolves.toEqual({ id: CONTENT_ID, status: "APPROVED" });
  });

  it.each(Object.keys(actions))("returns not_found for another company's content on %s and never updates it", async (action) => {
    db.generated_content = [contentRow({ company_id: OTHER_COMPANY_ID, status: action === "publish" ? "APPROVED" : "UNDER_REVIEW" })];

    await expectReviewError(actions[action as keyof typeof actions](), "not_found");

    expect(calls[0].filters).toEqual([["id", CONTENT_ID], ["company_id", COMPANY_ID]]);
    expect(contentUpdates()).toEqual([]);
    expect(db.content_reviews).toEqual([]);
  });

  it("scopes every content read and write to the signed-in admin's company", async () => {
    await actions.approve();

    for (const call of calls.filter((entry) => entry.table === "generated_content")) {
      expect(call.filters).toContainEqual(["company_id", COMPANY_ID]);
    }
  });
});

describe("review records", () => {
  it("records only the required identifiers and state, without leaking content payload details", async () => {
    db.generated_content = [contentRow({ content: { version: 2, sourceText: "secret source text", stuff: "do not leak" } })];

    await approveGeneratedContent(CONTENT_ID, "Audit clean");

    const [payload] = db.content_reviews;
    expect(Object.keys(payload)).toEqual(["generated_content_id", "reviewer_id", "status", "notes", "reviewed_at"]);
    expect(payload.reviewer_id).toBe(ADMIN_PROFILE.id);
    expect(JSON.stringify(payload)).not.toContain("sourceText");
    expect(JSON.stringify(payload)).not.toContain(COMPANY_ID);
    expect(JSON.stringify(payload)).not.toContain("secret source text");
  });

  it("gives every error code a fixed message that never contains a raw database error", () => {
    const codes: AiReviewErrorCode[] = [
      "forbidden",
      "not_found",
      "lookup_failed",
      "invalid_transition",
      "conflict",
      "update_failed",
      "state_unknown",
    ];
    for (const code of codes) {
      const error = new AiReviewError(code, {}, new Error("relation generated_content 0xDEADBEEF"));
      expect(error.message).toBe(new AiReviewError(code).message);
      expect(error.message).not.toContain("DEADBEEF");
    }
  });
});
