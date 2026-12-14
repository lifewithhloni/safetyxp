import { describe, expect, it } from "@jest/globals";
import {
  PACKAGE_DECISION_EVENT_COLUMNS,
  decisionForJobStatus,
  selectLatestDecision,
  validatePackageDecisionEvent,
} from "@/services/ai/package-decision-events";

/**
 * Phase 10 Stage R10.3-2B.2: the shared strict reading of migration 038 package decision events.
 * Rows are shaped as PostgREST returns PACKAGE_DECISION_EVENT_COLUMNS (metadata->>key renders JSON
 * booleans and numbers as text, and missing keys / JSON null as null).
 */

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const OTHER_COMPANY = "c2000000-0000-4000-8000-0000000000b2";
const JOB = "c1000000-0000-4000-8000-000000000001";
const OTHER_JOB = "c1000000-0000-4000-8000-000000000002";
const REVIEWER = "c1000000-0000-4000-8000-0000000000e1";
const EXPECTED = { jobId: JOB, companyId: COMPANY };
type Row = Record<string, unknown>;

let n = 0;
function approval(patch: Row = {}): Row {
  n += 1;
  return {
    id: `c1000000-0000-4000-8000-${(0xaa0000 + n).toString(16).padStart(12, "0")}`, entity_type: "ai_generation_package", entity_id: JOB,
    company_id: COMPANY, user_id: REVIEWER, action: "AI Generation Package Approved", created_at: "2026-11-20T10:00:00.123456+00:00",
    decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", jobStatus: "APPROVED", contentCount: "9",
    rejectionReason: null, groundingAcknowledged: "false", groundingWarningCount: "0", ...patch,
  };
}
function rejection(patch: Row = {}): Row {
  return approval({
    action: "AI Generation Package Rejected", decision: "rejected", toStatus: "REJECTED", jobStatus: "REJECTED",
    rejectionReason: "The quiz contradicts section 2.", groundingAcknowledged: "false", groundingWarningCount: null, ...patch,
  });
}

describe("columns", () => {
  it("selects only allowlisted columns and metadata keys, never the raw metadata, hashes or ids from it", () => {
    const columns = PACKAGE_DECISION_EVENT_COLUMNS.split(", ");
    expect(columns).toEqual([
      "id", "entity_type", "entity_id", "company_id", "user_id", "action", "created_at",
      "decision:metadata->>decision", "fromStatus:metadata->>fromStatus", "toStatus:metadata->>toStatus", "jobStatus:metadata->>jobStatus",
      "contentCount:metadata->>contentCount", "rejectionReason:metadata->>rejectionReason",
      "groundingAcknowledged:metadata->>groundingAcknowledged", "groundingWarningCount:metadata->>groundingWarningCount",
    ]);
    expect(PACKAGE_DECISION_EVENT_COLUMNS).not.toMatch(/(^|, )metadata(, |$)|packageDigest|contentSha256|contentIds|sourceTextSha256|groundingSha256|requestId/);
  });
});

describe("validatePackageDecisionEvent: the migration 038 contract", () => {
  it("accepts a valid approval (no warnings, not acknowledged)", () => {
    expect(validatePackageDecisionEvent(approval(), EXPECTED)).toEqual({
      decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-20T10:00:00.123456+00:00",
      reviewerId: REVIEWER, rejectionReason: null, groundingAcknowledged: false, groundingWarningCount: 0,
    });
  });

  it("accepts a valid acknowledged approval (warnings, acknowledged)", () => {
    expect(validatePackageDecisionEvent(approval({ groundingWarningCount: "2", groundingAcknowledged: "true" }), EXPECTED))
      .toMatchObject({ groundingAcknowledged: true, groundingWarningCount: 2 });
  });

  it("accepts a valid rejection and trims its reason; a removed reviewer is null", () => {
    expect(validatePackageDecisionEvent(rejection({ rejectionReason: "  The quiz contradicts section 2.  ", user_id: null }), EXPECTED)).toEqual({
      decision: "rejected", fromStatus: "UNDER_REVIEW", toStatus: "REJECTED", decidedAt: "2026-11-20T10:00:00.123456+00:00",
      reviewerId: null, rejectionReason: "The quiz contradicts section 2.", groundingAcknowledged: false, groundingWarningCount: null,
    });
  });

  const INVALID: Array<[string, Row]> = [
    ["missing decision", approval({ decision: null })],
    ["invalid decision", approval({ decision: "rejected" })],
    ["decision in another case", approval({ decision: "Approved" })],
    ["invalid action", approval({ action: "AI Generation Package Published" })],
    ["legacy per-row action", approval({ action: "Content Approved" })],
    ["invalid from-status", approval({ fromStatus: "APPROVED" })],
    ["missing from-status", approval({ fromStatus: null })],
    ["invalid to-status", approval({ toStatus: "REJECTED" })],
    ["missing to-status", approval({ toStatus: null })],
    ["missing required metadata: jobStatus", approval({ jobStatus: null })],
    ["jobStatus disagrees with the action", approval({ jobStatus: "REJECTED" })],
    ["missing required metadata: contentCount", approval({ contentCount: null })],
    ["contentCount not 9", approval({ contentCount: "8" })],
    ["malformed grounding acknowledgement (yes)", approval({ groundingAcknowledged: "yes" })],
    ["malformed grounding acknowledgement (TRUE)", approval({ groundingAcknowledged: "TRUE", groundingWarningCount: "2" })],
    ["missing grounding acknowledgement", approval({ groundingAcknowledged: null })],
    ["acknowledged with no warnings", approval({ groundingAcknowledged: "true", groundingWarningCount: "0" })],
    ["warnings without acknowledgement", approval({ groundingAcknowledged: "false", groundingWarningCount: "2" })],
    ["malformed warning count (negative)", approval({ groundingWarningCount: "-1" })],
    ["malformed warning count (fraction)", approval({ groundingWarningCount: "1.5" })],
    ["malformed warning count (leading zero)", approval({ groundingWarningCount: "02" })],
    ["malformed warning count (text)", approval({ groundingWarningCount: "two" })],
    ["missing warning count on an approval", approval({ groundingWarningCount: null })],
    ["approval carrying a rejection reason", approval({ rejectionReason: "Not allowed on an approval." })],
    ["rejection with a warning count", rejection({ groundingWarningCount: "0" })],
    ["rejection acknowledged", rejection({ groundingAcknowledged: "true" })],
    ["rejection reason missing", rejection({ rejectionReason: null })],
    ["rejection reason too short", rejection({ rejectionReason: "  too short " })],
    ["rejection reason too long", rejection({ rejectionReason: "x".repeat(2001) })],
    ["wrong entity type (legacy per-row)", approval({ entity_type: "generated_content" })],
    ["wrong entity type (failure event)", approval({ entity_type: "ai_generation" })],
    ["wrong job id", approval({ entity_id: OTHER_JOB })],
    ["wrong company id", approval({ company_id: OTHER_COMPANY })],
    ["invalid timestamp", approval({ created_at: "2026-11-20 10:00:00" })],
    ["impossible timestamp", approval({ created_at: "2026-13-45T99:99:99+00:00" })],
    ["missing timestamp", approval({ created_at: null })],
    ["malformed event id", approval({ id: "not-a-uuid" })],
    ["malformed reviewer id", approval({ user_id: "someone" })],
  ];
  it.each(INVALID)("rejects: %s", (_name, row) => {
    expect(validatePackageDecisionEvent(row, EXPECTED)).toBeNull();
  });

  it("accepts a 2000-code-point reason with astral characters (code points, as char_length counts)", () => {
    const reason = "\u{1F6A7}".repeat(2000);
    expect(validatePackageDecisionEvent(rejection({ rejectionReason: reason }), EXPECTED)?.rejectionReason).toBe(reason);
  });

  it("rejects malformed expectations and non-objects", () => {
    expect(validatePackageDecisionEvent(approval(), { jobId: "x", companyId: COMPANY })).toBeNull();
    expect(validatePackageDecisionEvent(null as unknown as Row, EXPECTED)).toBeNull();
  });
});

describe("decisionForJobStatus: the only decision a status can carry", () => {
  it.each([
    ["APPROVED", "approved"], ["PUBLISHED", "approved"], ["REJECTED", "rejected"],
    ["READY_FOR_REVIEW", null], ["FAILED", null], ["CANCELLED", null], ["QUEUED", null], ["ANALYZING", null],
    ["GENERATING", null], ["VALIDATING", null], ["UNDER_REVIEW", null], ["approved", null], [null, null],
  ])("%s -> %s", (status, decision) => {
    expect(decisionForJobStatus(status)).toBe(decision);
  });
});

describe("selectLatestDecision: newest valid event, only if it agrees with the job status", () => {
  const job = (status: string) => ({ jobId: JOB, companyId: COMPANY, status });
  const t = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, "0")}:00+00:00`;

  it.each([
    ["APPROVED", [approval()], "approved"],
    ["PUBLISHED", [approval()], "approved"],
    ["REJECTED", [rejection()], "rejected"],
    ["REJECTED", [approval()], null],
    ["APPROVED", [rejection()], null],
    ["PUBLISHED", [rejection()], null],
    ["READY_FOR_REVIEW", [approval()], null],
    ["READY_FOR_REVIEW", [rejection()], null],
    ["FAILED", [approval()], null],
    ["CANCELLED", [rejection()], null],
    ["QUEUED", [approval()], null],
    ["ANALYZING", [approval()], null],
    ["GENERATING", [rejection()], null],
    ["VALIDATING", [approval()], null],
    ["APPROVED", [], null],
  ] as Array<[string, Row[], string | null]>)("%s with %j", (status, events, expected) => {
    expect(selectLatestDecision(events, job(status))?.decision ?? null).toBe(expected);
  });

  it("malformed newer events do not override an older valid compatible decision", () => {
    const events = [
      approval({ created_at: t(9), groundingAcknowledged: "yes" }),
      approval({ created_at: t(8), decision: "rejected" }),
      rejection({ created_at: t(7), groundingWarningCount: "0" }),
      approval({ created_at: t(6), entity_type: "generated_content" }),
      rejection({ created_at: t(5), company_id: OTHER_COMPANY }),
      rejection({ created_at: t(1) }),
    ];
    expect(selectLatestDecision(events, job("REJECTED"))).toMatchObject({ decision: "rejected", decidedAt: t(1) });
  });

  it("a REJECTED job with a newer malformed approval still shows its rejection; an APPROVED job with a newer malformed rejection its approval", () => {
    expect(selectLatestDecision([approval({ created_at: t(9), groundingAcknowledged: "yes" }), rejection({ created_at: t(1) })], job("REJECTED")))
      .toMatchObject({ decision: "rejected" });
    expect(selectLatestDecision([rejection({ created_at: t(9), rejectionReason: "short" }), approval({ created_at: t(1) })], job("APPROVED")))
      .toMatchObject({ decision: "approved" });
  });

  it("a newer VALID event that contradicts the status makes the trail inconsistent: no decision is shown", () => {
    expect(selectLatestDecision([approval({ created_at: t(9) }), rejection({ created_at: t(1) })], job("REJECTED"))).toBeNull();
  });

  it("only malformed events: no decision", () => {
    expect(selectLatestDecision([approval({ decision: null }), approval({ contentCount: "8" })], job("APPROVED"))).toBeNull();
  });
});
