import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { AiPackageContentEntry, AiPackageReadResult, AiPackageView } from "@/services/ai/ai-package-read.service";
import type { PackageContentType } from "@/services/ai/package-review-eligibility";
import { createPackageListDb, RAW_DB_ERROR, RAW_NETWORK_ERROR, type Fault, type PackageListDb, type Row } from "@/test/mocks/package-list-db-fake";

/**
 * /admin/content-studio/[jobId] Package Review History (R10.3-2C.3).
 *
 * The REAL readAiPackageHistory and its shared migration 038 validator run against the in-memory
 * company-scoped Supabase fake (seeded with full 038 audit rows, sensitive metadata included), so
 * filtering, ordering, omission, truncation and reviewer lookup are the service's own. Faked: the
 * verified-admin lookup, readAiPackage (a fixed view), the shell, and notFound. The service role is a
 * tripwire: the history read must never use it.
 */

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const COMPANY_B = "c2000000-0000-4000-8000-0000000000b2";
const ADMIN = { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin", first_name: "Pat", last_name: "Admin" };
const SUPER = { id: "c1000000-0000-4000-8000-0000000000e2", company_id: COMPANY, role: "super_admin", first_name: "Sky", last_name: "Super" };
const ADMIN_B = { id: "c2000000-0000-4000-8000-0000000000e9", company_id: COMPANY_B, role: "admin", first_name: "Bob", last_name: "Bee" };
const GONE_REVIEWER = "c1000000-0000-4000-8000-0000000000ee";

const JOB = "c1000000-0000-4000-8000-000000000001";
const JOB_EMPTY = "c1000000-0000-4000-8000-000000000002";
const JOB_MANY = "c1000000-0000-4000-8000-000000000003";
const JOB_BAD_ONLY = "c1000000-0000-4000-8000-000000000004";
const JOB_HOSTILE = "c1000000-0000-4000-8000-000000000005";
const JOB_B = "c2000000-0000-4000-8000-000000000040";

const DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";
const PIN_HASH = "cd".repeat(32);
const CONTENT_HASH = "ab".repeat(32);
const GROUNDING_HASH = "ef".repeat(32);
const REQUEST_ID = "c1000000-0000-4000-8000-0000000aaaaa";
const CONTENT_ID = "c1000000-0000-4000-8000-000000000c01";
const DOC = "c1000000-0000-4000-8000-00000000d001";
const POLICY = "c1000000-0000-4000-8000-00000000f001";
const APPROVED = "AI Generation Package Approved";
const REJECTED = "AI Generation Package Rejected";

const mockState: { db: PackageListDb | null; adminUsed: string[] } = { db: null, adminUsed: [] };
const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockRedirect = jest.fn<(error: unknown) => never>();
const mockRead = jest.fn<(input: { jobId: string; verifiedCompanyId: string }) => Promise<AiPackageReadResult>>();
const mockNotFound = jest.fn<() => never>();
let mockCompany = COMPANY;

jest.mock("next/navigation", () => ({ notFound: () => mockNotFound(), useRouter: () => ({ refresh() {}, push() {} }) }));
jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ children }: { children: unknown }) => <div>{children as React.ReactNode}</div>,
}));
jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(async () => mockState.db!.client("rls", mockCompany)),
}));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => { mockState.adminUsed.push(table); throw new Error("service role must not be used"); },
    rpc: (name: string) => { mockState.adminUsed.push(`rpc:${name}`); throw new Error("service role must not be used"); },
  },
}));
jest.mock("@/services/admin/employee-management.service", () => {
  class EmployeeAccessError extends Error {
    constructor(readonly reason: "unauthenticated" | "forbidden") {
      super(reason);
    }
  }
  return {
    EmployeeAccessError,
    getCompanyAdminSupabase: () => mockAdmin(),
    redirectForEmployeeAccessError: (error: unknown) => mockRedirect(error),
  };
});
jest.mock("@/services/ai/ai-package-read.service", () => ({
  ...(jest.requireActual("@/services/ai/ai-package-read.service") as object),
  readAiPackage: (input: { jobId: string; verifiedCompanyId: string }) => mockRead(input),
}));

import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import PackageDetailPage from "./page";

// ---------------------------------------------------------------------------
// Audit rows exactly as migration 038 writes them (sensitive keys included on purpose)
// ---------------------------------------------------------------------------

let eventCounter = 0;
function event(entity: string, company: string, user: string | null, action: string, at: string, patch: Row = {}, row: Row = {}): Row {
  const approved = action === APPROVED;
  eventCounter += 1;
  return {
    id: `c1000000-0000-4000-8000-${(0xee0000 + eventCounter).toString(16).padStart(12, "0")}`, company_id: company, user_id: user, action,
    entity_type: "ai_generation_package", entity_id: entity, created_at: at,
    metadata: {
      requestId: REQUEST_ID, request: { packageDigest: DIGEST, rejectionReason: null }, decision: approved ? "approved" : "rejected",
      fromStatus: "UNDER_REVIEW", toStatus: approved ? "APPROVED" : "REJECTED", jobStatus: approved ? "APPROVED" : "REJECTED",
      packageDigest: DIGEST, contentCount: 9, contentSha256: { summary: CONTENT_HASH }, contentIds: { summary: CONTENT_ID },
      policyId: POLICY, policyStatus: "draft", sourceDocumentId: DOC, sourceTextSha256: PIN_HASH, sourceExtractionVersion: 2,
      groundingSha256: GROUNDING_HASH, groundingWarningCount: approved ? 2 : null, groundingAcknowledged: approved,
      rejectionReason: approved ? null : "  The quiz contradicts section 2 of the policy.  ", ...patch,
    },
    ...row,
  };
}

const HOSTILE = "<script>alert('history')</script>";

function seed(): Record<string, Row[]> {
  const many: Row[] = [];
  for (let i = 0; i < 53; i += 1) {
    many.push(event(JOB_MANY, COMPANY, ADMIN.id, i % 2 ? REJECTED : APPROVED, `2026-11-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i).padStart(2, "0")}:00+00:00`));
  }
  // Two malformed events among the first 50 of JOB_MANY.
  many.push(event(JOB_MANY, COMPANY, ADMIN.id, APPROVED, "2026-11-09T00:00:01+00:00", { groundingAcknowledged: "yes" }));
  many.push(event(JOB_MANY, COMPANY, ADMIN.id, REJECTED, "2026-11-09T00:00:02+00:00", { rejectionReason: "short" }));
  return {
    ai_generation_jobs: [
      { id: JOB, company_id: COMPANY, status: "REJECTED", source_text_sha256: PIN_HASH },
      { id: JOB_EMPTY, company_id: COMPANY, status: "READY_FOR_REVIEW" },
      { id: JOB_MANY, company_id: COMPANY, status: "REJECTED" },
      { id: JOB_BAD_ONLY, company_id: COMPANY, status: "APPROVED" },
      { id: JOB_HOSTILE, company_id: COMPANY, status: "REJECTED" },
      { id: JOB_B, company_id: COMPANY_B, status: "APPROVED" },
    ],
    profiles: [
      { ...ADMIN, email: "pat@example.test" },
      { ...SUPER, email: "sky@example.test" },
      { ...ADMIN_B, email: "bob@example.test" },
    ],
    audit_logs: [
      // Inserted out of order: the service returns oldest first.
      event(JOB, COMPANY, SUPER.id, REJECTED, "2026-11-19T09:30:00.25+00:00"),
      event(JOB, COMPANY, ADMIN.id, APPROVED, "2026-11-18T08:05:00+00:00"),
      event(JOB, COMPANY, GONE_REVIEWER, APPROVED, "2026-11-18T07:00:00+00:00", { groundingWarningCount: 0, groundingAcknowledged: false }),
      // Not package decisions of this job: never shown.
      { id: "c1000000-0000-4000-8000-0000000ef001", company_id: COMPANY, user_id: ADMIN.id, action: "Content Approved", entity_type: "generated_content",
        entity_id: JOB, created_at: "2026-11-17T10:00:00+00:00", metadata: { decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED" } },
      { ...event(JOB, COMPANY, ADMIN.id, APPROVED, "2026-11-17T11:00:00+00:00"), entity_type: "ai_generation" },
      event(JOB, COMPANY, ADMIN.id, "AI Generation Package Viewed", "2026-11-17T12:00:00+00:00"),
      event(JOB, COMPANY_B, ADMIN_B.id, APPROVED, "2026-11-17T13:00:00+00:00"),
      // Malformed package decisions of this job: omitted and counted, never shown.
      // (A rejection can never be acknowledged, so this hostile-reason event is malformed.)
      event(JOB, COMPANY, ADMIN.id, REJECTED, "2026-11-18T09:00:00+00:00", { rejectionReason: HOSTILE, groundingAcknowledged: true }),
      event(JOB, COMPANY, ADMIN.id, APPROVED, "2026-11-18T09:01:00+00:00", { toStatus: "PUBLISHED", note: "INTERNAL-NOTE-MARKER" }),
      event(JOB, COMPANY, ADMIN.id, APPROVED, "2026-11-18T09:02:00+00:00", { groundingWarningCount: -1 }),
      ...many,
      event(JOB_BAD_ONLY, COMPANY, ADMIN.id, APPROVED, "2026-11-18T09:03:00+00:00", { decision: "rejected" }),
      // A well-formed rejection whose reviewer-typed reason contains markup.
      event(JOB_HOSTILE, COMPANY, ADMIN.id, REJECTED, "2026-11-18T09:05:00+00:00", { rejectionReason: `  ${HOSTILE}  ` }),
      event(JOB_B, COMPANY_B, ADMIN_B.id, APPROVED, "2026-11-18T09:04:00+00:00"),
    ],
  };
}

// ---------------------------------------------------------------------------
// A compact package view (the read service's contract)
// ---------------------------------------------------------------------------

const TYPES: PackageContentType[] = ["summary", "analysis", "learning_objectives", "lessons", "quiz_questions", "scenarios", "flashcards", "key_rules", "grounding"];
const DATA: Record<PackageContentType, unknown> = {
  summary: { shortSummary: "SUMMARY-MARKER", keyTakeaways: ["K"], importantWarnings: [] },
  analysis: { title: "ANALYSIS-MARKER", summary: "S", topics: ["T"], learningObjectives: ["O"], keyRules: ["R"] },
  learning_objectives: ["OBJECTIVE-MARKER"],
  lessons: [{ title: "LESSON-MARKER", content: "Body" }],
  quiz_questions: [{ question: "QUIZ-MARKER", options: ["A", "B"], correctAnswer: "B" }],
  scenarios: [{ title: "SCENARIO-MARKER", situation: "S", options: ["x", "y"], correctResponse: "y" }],
  flashcards: [{ front: "FLASHCARD-MARKER", back: "B" }],
  key_rules: [{ rule: "RULE-MARKER" }],
  grounding: { grounded: true, confidence: 0.9, issues: [], sourceReferences: [] },
};
const AUDIENCE: Record<PackageContentType, "employee" | "internal"> = {
  summary: "internal", analysis: "internal", learning_objectives: "internal", lessons: "employee", quiz_questions: "employee",
  scenarios: "employee", flashcards: "employee", key_rules: "internal", grounding: "internal",
};

function packageView(jobId: string, jobStatus = "REJECTED"): AiPackageView {
  const content = Object.fromEntries(TYPES.map((type, index): [PackageContentType, AiPackageContentEntry] => [type, {
    state: "present", contentId: `c1000000-0000-4000-8000-0000000c000${index}`, contentType: type, status: jobStatus === "READY_FOR_REVIEW" ? "UNDER_REVIEW" : jobStatus,
    contentSha256: type === "grounding" ? GROUNDING_HASH : CONTENT_HASH, createdAt: "2026-11-18T06:00:00+00:00", envelopeVersion: 1,
    generatedAt: "2026-11-18T06:00:00+00:00", promptVersion: "1.3", provenance: "matches_pin", audience: AUDIENCE[type], reviewable: false, data: DATA[type],
  }]));
  return {
    package: {
      jobId, jobStatus, attemptCount: 1, createdAt: "2026-11-18T05:00:00+00:00", updatedAt: "2026-11-19T09:30:00+00:00", state: "generated", promptVersion: "1.3",
      policy: { id: POLICY, title: "Lockout Policy", status: "draft" },
      sourceDocument: { id: DOC, fileName: "lockout.pdf", fileType: "application/pdf", fileSize: 10, pageCount: 3, processingStatus: "ready", extractionVersion: 2 },
    },
    source: { status: "unchanged", code: null },
    completeness: { complete: true, missingTypes: [], duplicateTypes: [], unexpectedTypes: [], excludedRowCount: 0 },
    eligibility: { classification: "NOT_REVIEWABLE", eligible: false, reasons: ["JOB_NOT_READY_FOR_REVIEW", "ROW_NOT_UNDER_REVIEW"], approvalAvailable: false },
    grounding: {
      status: "evaluated", contentId: "c1000000-0000-4000-8000-0000000c0008", grounded: true,
      decision: { outcome: "eligible", reasons: [], confidence: 0.9, threshold: 0.7, errorIssueCount: 0, warningIssueCount: 0, referenceCount: 0, documentIdMismatchCount: 0 },
      warnings: [], errors: [], sourceReferences: [], notice: "Grounding is an automated consistency check.",
    },
    content: content as AiPackageView["content"],
    packageDigest: DIGEST,
    groundingAcknowledgement: { required: false, groundingContentSha256: null, warningCount: 0 },
    approvalConstraints: { policyAllowsApproval: true },
    actions: { approve: { available: false, code: "package_not_reviewable" }, reject: { available: false, code: "package_not_reviewable" } },
  } as AiPackageView;
}

// ---------------------------------------------------------------------------

async function render(jobId: string, faults: Fault[] = []) {
  mockState.db = createPackageListDb(seed(), { faults });
  return renderToStaticMarkup(await PackageDetailPage({ params: Promise.resolve({ jobId }) }));
}
const decode = (markup: string) => markup.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"");
function historySection(markup: string): string {
  const start = markup.indexOf('aria-labelledby="package-review-history"');
  expect(start).toBeGreaterThan(-1);
  const open = markup.lastIndexOf("<section", start);
  return markup.slice(open, markup.indexOf("</section>", start) + "</section>".length);
}
const items = (section: string) => section.match(/<li class="rounded-2xl[^"]*">.*?<\/li>/g) ?? [];

beforeEach(() => {
  jest.clearAllMocks();
  mockState.adminUsed = [];
  mockCompany = COMPANY;
  eventCounter = 0;
  mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: ADMIN.id, company_id: COMPANY, role: "admin" } });
  mockRedirect.mockImplementation(() => { throw new Error("NEXT_REDIRECT"); });
  mockNotFound.mockImplementation(() => { throw new Error("NEXT_NOT_FOUND"); });
  mockRead.mockImplementation(async ({ jobId }) => ({ kind: "found", view: packageView(jobId) }));
});

describe("Package Review History contents", () => {
  it("shows the requested package's decisions, oldest first, as the service returns them", async () => {
    const section = decode(historySection(await render(JOB)));
    expect(mockRead).toHaveBeenCalledWith({ jobId: JOB, verifiedCompanyId: COMPANY });
    expect(section).toContain("Package Review History");
    const events = items(section);
    expect(events).toHaveLength(3);
    expect(events[0]).toContain('dateTime="2026-11-18T07:00:00+00:00"');
    expect(events[1]).toContain('dateTime="2026-11-18T08:05:00+00:00"');
    expect(events[2]).toContain('dateTime="2026-11-19T09:30:00.25+00:00"');
    expect(mockState.adminUsed).toEqual([]);
    expect(mockState.db!.writes).toEqual([]);
  });

  it("shows an approval with its reviewer, time, status change and acknowledged grounding warnings", async () => {
    const approval = items(decode(historySection(await render(JOB))))[1];
    expect(approval).toMatch(/emerald[^"]*">.*?Approved<\/span>/);
    expect(approval).toContain("18 Nov 2026, 08:05 UTC");
    expect(approval).toContain(">Pat Admin<");
    expect(approval).toContain("Under review → Approved");
    expect(approval).toContain("Grounding warnings acknowledged (2 warnings).");
    expect(approval).not.toContain("Rejection reason");
  });

  it("an approval with no warnings says so, and an unknown reviewer is shown neutrally", async () => {
    const first = items(decode(historySection(await render(JOB))))[0];
    expect(first).toContain(">Approved<");
    expect(first).toContain("Reviewer not available");
    expect(first).toContain("No grounding warnings needed acknowledging.");
    expect(first).not.toContain(GONE_REVIEWER);
  });

  it("shows a rejection with its trimmed reason and no acknowledgement line", async () => {
    const rejection = items(decode(historySection(await render(JOB))))[2];
    expect(rejection).toMatch(/rose[^"]*">.*?Rejected<\/span>/);
    expect(rejection).toContain(">Sky Super<");
    expect(rejection).toContain("19 Nov 2026, 09:30 UTC");
    expect(rejection).toContain("Under review → Rejected");
    expect(rejection).toContain('Rejection reason</p><p class="mt-0.5 whitespace-pre-line break-words text-sm text-slate-800">The quiz contradicts section 2 of the policy.</p>');
    expect(rejection).not.toContain("Grounding");
  });

  it("counts malformed events without showing them, and excludes legacy, other-company and non-decision events", async () => {
    const markup = await render(JOB);
    const section = decode(historySection(markup));
    expect(section).toContain("3 recorded events are not shown because they do not match the expected decision record format.");
    expect(section).not.toContain("PUBLISHED");
    expect(section).not.toContain("Published");
    expect(markup).not.toContain("INTERNAL-NOTE-MARKER");
    expect(markup).not.toContain("<script>alert");
    expect(decode(markup)).not.toContain("alert('history')");
    expect(section).not.toContain("Bob Bee");
    expect(section).not.toContain("truncated");
  });

  it("a well-formed rejection reason containing markup is shown only as inert, escaped text", async () => {
    const section = historySection(await render(JOB_HOSTILE));
    expect(section).not.toContain("<script>");
    expect(section).toContain("&lt;script&gt;alert(&#x27;history&#x27;)&lt;/script&gt;");
  });

  it("says when no decisions have been recorded", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: packageView(JOB_EMPTY, "READY_FOR_REVIEW") });
    const section = decode(historySection(await render(JOB_EMPTY)));
    expect(section).toContain("No review decisions have been recorded for this package.");
    expect(items(section)).toHaveLength(0);
    expect(section).not.toContain("not shown because");
  });

  it("a history of only malformed events shows none of them and says so", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: packageView(JOB_BAD_ONLY, "APPROVED") });
    const section = decode(historySection(await render(JOB_BAD_ONLY)));
    expect(section).toContain("No review decisions can be shown for this package.");
    expect(section).toContain("1 recorded event is not shown because it does not match the expected decision record format.");
    expect(items(section)).toHaveLength(0);
  });

  it("a truncated history says so, using the service's own metadata", async () => {
    const section = decode(historySection(await render(JOB_MANY)));
    expect(items(section)).toHaveLength(48);
    expect(section).toContain("2 recorded events are not shown because they do not match the expected decision record format.");
    expect(section).toContain("This package has more recorded events than can be shown here. Only the earliest 50 are included above.");
  });
});

describe("Package Review History failure isolation", () => {
  it.each<[string, Fault]>([
    ["a database error on the audit read", { table: "audit_logs", kind: "error" }],
    ["a thrown network error on the audit read", { table: "audit_logs", kind: "throw" }],
    ["a failure of the history's job read", { table: "ai_generation_jobs", kind: "error" }],
    ["a failure of the reviewer lookup", { table: "profiles", kind: "throw" }],
  ])("%s shows a fixed section message while the whole package still renders", async (_name, fault) => {
    const markup = decode(await render(JOB, [fault]));
    const section = historySection(markup);
    expect(section).toContain('role="alert"');
    expect(section).toContain("The review history could not be loaded.");
    expect(markup).not.toContain(RAW_DB_ERROR);
    expect(markup).not.toContain(RAW_NETWORK_ERROR);
    expect(markup).not.toMatch(/42P01|ECONNREFUSED|read failed|audit_logs/);
    for (const visible of ["Lockout Policy", "Package overview", "Employee Training Content", "LESSON-MARKER", "QUIZ-MARKER", "SCENARIO-MARKER", "FLASHCARD-MARKER",
      "Internal Review Only", "SUMMARY-MARKER", "ANALYSIS-MARKER", "OBJECTIVE-MARKER", "RULE-MARKER", "Passed the automated grounding check"]) {
      expect(markup).toContain(visible);
    }
    expect(mockNotFound).not.toHaveBeenCalled();
    expect(markup).not.toContain("The package could not be loaded");
  });

  it("a job the history read no longer finds is a section message, not a page 404", async () => {
    // The package read found it (fixed view), but the history's own company-scoped job read does not.
    mockRead.mockResolvedValue({ kind: "found", view: packageView("c1000000-0000-4000-8000-0000000000ff") });
    const markup = await render("c1000000-0000-4000-8000-0000000000ff");
    expect(historySection(markup)).toContain("The review history could not be loaded.");
    expect(mockNotFound).not.toHaveBeenCalled();
  });

  it("a package read failure keeps its full-page error, whatever the history does", async () => {
    mockRead.mockRejectedValue(new Error("AI package read failed (content)."));
    const markup = await render(JOB);
    expect(markup).toContain("The package could not be loaded");
    expect(markup).not.toContain("Package Review History");
  });
});

describe("access, company scope and data exposure", () => {
  it("missing and cross-company packages are still the same 404, with no history section", async () => {
    mockRead.mockResolvedValue({ kind: "not_found" });
    await expect(render("c1000000-0000-4000-8000-00000000dead")).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render(JOB_B)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockNotFound).toHaveBeenCalledTimes(2);
  });

  it("the history is read for the verified company only: another company's admin never sees this job's events", async () => {
    mockCompany = COMPANY_B;
    mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: ADMIN_B.id, company_id: COMPANY_B, role: "admin" } });
    // Even if a package view were returned, the history read (company B's RLS session) cannot find JOB.
    const section = historySection(await render(JOB));
    expect(mockRead).toHaveBeenCalledWith({ jobId: JOB, verifiedCompanyId: COMPANY_B });
    expect(section).toContain("The review history could not be loaded.");
    expect(section).not.toMatch(/Pat Admin|Sky Super|quiz contradicts/);
  });

  it("a non-admin is redirected before any package or history read", async () => {
    mockAdmin.mockRejectedValue(new EmployeeAccessError("forbidden"));
    await expect(render(JOB)).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRead).not.toHaveBeenCalled();
    expect(mockState.db!.calls).toEqual([]);
  });

  it("renders no ids, hashes, emails, request ids or raw audit metadata", async () => {
    const markup = decode(await render(JOB_MANY)) + decode(await render(JOB));
    for (const value of [DIGEST, PIN_HASH, CONTENT_HASH, GROUNDING_HASH, REQUEST_ID, CONTENT_ID, DOC, POLICY, JOB, JOB_MANY, ADMIN.id, SUPER.id, GONE_REVIEWER,
      "pat@example.test", "sky@example.test", "c1000000-0000-4000-8000-0000"]) {
      expect(markup.includes(value) ? value : null).toBeNull();
    }
    expect(markup).not.toMatch(/requestId|packageDigest|contentSha256|contentIds|sourceTextSha256|groundingSha256|jobStatus|contentCount|policyStatus|"metadata"/);
  });

  it("the history section has no controls", async () => {
    const section = historySection(await render(JOB));
    expect(section).not.toMatch(/<button|<input|<form|<select|<textarea|<a\b|role="button"/);
  });
});
