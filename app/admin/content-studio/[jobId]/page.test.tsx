import { existsSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { AiPackageContentEntry, AiPackageReadResult, AiPackageView } from "@/services/ai/ai-package-read.service";
import type { PackageContentType } from "@/services/ai/package-review-eligibility";

/**
 * /admin/content-studio/[jobId] (R10.3-2C.2). The shell is a plain stand-in; the page and all its
 * content components render for real. Only the verified-admin lookup and readAiPackage are faked
 * (the real readAiPackage is used for the malformed-id case, which it refuses before any database
 * access). notFound is replaced so it can be observed.
 */

const COMPANY = "d3200000-0000-4000-8000-0000000000a1";
const JOB = "8d401d69-68cc-4f76-8840-5fbc84ba8494";
const DOC_ID = "d3200000-0000-4000-8000-00000000d001";
const POLICY_ID = "d3200000-0000-4000-8000-00000000f001";
const HASH = (c: string) => c.repeat(64);
const DIGEST = HASH("d");
const GROUNDING_HASH = HASH("9");

const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockRedirect = jest.fn<(error: unknown) => never>();
const mockRead = jest.fn<(input: { jobId: string; verifiedCompanyId: string }) => Promise<AiPackageReadResult>>();
const mockNotFound = jest.fn<() => never>();

jest.mock("next/navigation", () => ({ notFound: () => mockNotFound(), useRouter: () => ({ refresh() {}, push() {} }) }));

jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ title, breadcrumb, children }: { title: string; breadcrumb?: string[]; children: unknown }) => (
    <div data-shell-title={title} data-breadcrumb={(breadcrumb ?? []).join(" / ")}>{children as React.ReactNode}</div>
  ),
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
import { contentReviewPackageHref } from "@/components/admin/content-review/content-review-labels";

// ---------------------------------------------------------------------------
// Fixture: a complete, eligible package (the read service's response contract)
// ---------------------------------------------------------------------------

const REF = { sourceDocumentId: DOC_ID, sourceSection: "Section 4: Ladders", sourcePage: 7, sourceExcerpt: "Maintain three points of contact.", sourceReference: "4.2" };
const HOSTILE = '<script>alert("x")</script><img src=x onerror=alert(1)>';

const DATA: Record<PackageContentType, unknown> = {
  summary: { shortSummary: "Ladders must be inspected before use.", keyTakeaways: ["Inspect daily"], importantWarnings: ["Never stand on the top rung"] },
  analysis: { title: "Ladder Safety Policy", summary: "Covers portable ladders.", topics: ["Inspection"], learningObjectives: ["Inspect a ladder"], keyRules: ["Three points of contact"], riskAreas: ["Falls"], importantWarnings: [], sections: ["Section 4"], ambiguities: ["Height limit unclear"] },
  learning_objectives: ["Explain ladder inspection", "Apply three points of contact"],
  lessons: [{ id: "l1", title: "Inspecting a ladder", description: "Before each use", content: `Check the rails.\n${HOSTILE}`, estimatedMinutes: 8, learningObjectives: ["Spot defects"], order: 1, sourceReferences: [REF], status: "UNDER_REVIEW" }],
  quiz_questions: [
    { id: "q1", question: "How many points of contact?", options: ["One", "Three"], correctAnswer: "Three", explanation: "Section 4.2 requires three.", difficulty: "Easy", xpReward: 10, sourceReference: REF, status: "UNDER_REVIEW" },
    { id: "q2", question: "Mismatched answer?", options: ["Yes", "No"], correctAnswer: "Maybe", explanation: "x", difficulty: "Hard", xpReward: 10, sourceReference: REF, status: "UNDER_REVIEW" },
  ],
  scenarios: [{ id: "s1", title: "Wobbly ladder", situation: "A colleague's ladder wobbles.", options: ["Keep working", "Stop and secure it"], correctResponse: "Stop and secure it", explanation: "Stability first.", learningObjective: "Respond to hazards", sourceReference: REF, xpReward: 20, status: "UNDER_REVIEW" }],
  flashcards: [{ id: "f1", front: "Top rung?", back: "Never stand on it.", category: "Ladders", difficulty: "Easy", sourceReference: REF, status: "UNDER_REVIEW" }],
  key_rules: [{ id: "k1", rule: "Maintain three points of contact", category: "Climbing", sourceReference: REF, status: "UNDER_REVIEW" }],
  grounding: { grounded: true, confidence: 0.85, issues: [], sourceReferences: [REF] },
};

const AUDIENCE: Record<PackageContentType, "employee" | "internal"> = {
  summary: "internal", analysis: "internal", learning_objectives: "internal", lessons: "employee", quiz_questions: "employee",
  scenarios: "employee", flashcards: "employee", key_rules: "internal", grounding: "internal",
};

function present(type: PackageContentType, data: unknown = DATA[type]): AiPackageContentEntry {
  return {
    state: "present", contentId: `c0000000-0000-4000-8000-00000000000${Object.keys(DATA).indexOf(type)}`, contentType: type, status: "UNDER_REVIEW",
    contentSha256: type === "grounding" ? GROUNDING_HASH : HASH(String(Object.keys(DATA).indexOf(type))), createdAt: "2026-11-21T06:10:00+00:00",
    envelopeVersion: 1, generatedAt: "2026-11-21T06:09:30.5+00:00", promptVersion: "1.3", provenance: "matches_pin", audience: AUDIENCE[type], reviewable: true, data,
  };
}

function view(patch: Partial<Record<keyof AiPackageView, unknown>> = {}, contentPatch: Partial<Record<PackageContentType, AiPackageContentEntry>> = {}): AiPackageView {
  const content = Object.fromEntries((Object.keys(DATA) as PackageContentType[]).map((type) => [type, contentPatch[type] ?? present(type)]));
  return {
    package: {
      jobId: JOB, jobStatus: "READY_FOR_REVIEW", attemptCount: 1, createdAt: "2026-11-21T06:00:00+00:00", updatedAt: "2026-11-21T06:10:00+00:00",
      state: "generated", promptVersion: "1.3", policy: { id: POLICY_ID, title: "Ladder Safety Policy", status: "draft" },
      sourceDocument: { id: DOC_ID, fileName: "ladder-policy.pdf", fileType: "application/pdf", fileSize: 1024, pageCount: 12, processingStatus: "ready", extractionVersion: 2 },
    },
    source: { status: "unchanged", code: null },
    completeness: { complete: true, missingTypes: [], duplicateTypes: [], unexpectedTypes: [], excludedRowCount: 0 },
    eligibility: { classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false },
    grounding: {
      status: "evaluated", contentId: "c0000000-0000-4000-8000-000000000008", grounded: true,
      decision: { outcome: "eligible", reasons: [], confidence: 0.85, threshold: 0.7, errorIssueCount: 0, warningIssueCount: 0, referenceCount: 1, documentIdMismatchCount: 0 },
      warnings: [], errors: [],
      sourceReferences: [{ sourceDocumentId: DOC_ID, sourceSection: "Section 4: Ladders", sourcePage: 7, sourceExcerpt: "Maintain three points of contact.", sourceReference: "4.2" }],
      notice: "Grounding is an automated consistency check. It is not proof of factual accuracy and does not approve content.",
    },
    content: content as AiPackageView["content"],
    packageDigest: DIGEST,
    groundingAcknowledgement: { required: false, groundingContentSha256: null, warningCount: 0 },
    approvalConstraints: { policyAllowsApproval: true },
    actions: { approve: { available: true, code: "available" }, reject: { available: true, code: "available" } },
    ...patch,
  } as AiPackageView;
}

async function render(jobId = JOB) {
  return renderToStaticMarkup(await PackageDetailPage({ params: Promise.resolve({ jobId }) }));
}
const decode = (markup: string) => markup.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"");
/** The markup of one labelled section (by its heading id). */
function section(markup: string, id: string): string {
  const start = markup.indexOf(`aria-labelledby="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const open = markup.lastIndexOf("<section", start);
  let depth = 0;
  const tag = /<\/?section\b/g;
  tag.lastIndex = open;
  for (let match = tag.exec(markup); match; match = tag.exec(markup)) {
    depth += match[0] === "<section" ? 1 : -1;
    if (depth === 0) return markup.slice(open, match.index + "</section>".length);
  }
  throw new Error("unbalanced section");
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "d3200000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin" } });
  mockRedirect.mockImplementation(() => { throw new Error("NEXT_REDIRECT"); });
  mockNotFound.mockImplementation(() => { throw new Error("NEXT_NOT_FOUND"); });
  mockRead.mockResolvedValue({ kind: "found", view: view() });
});

// ---------------------------------------------------------------------------

describe("access and routing", () => {
  it("an administrator opens a package of their company", async () => {
    const markup = await render();
    expect(mockRead).toHaveBeenCalledWith({ jobId: JOB, verifiedCompanyId: COMPANY });
    expect(markup).toContain('data-shell-title="AI Content Review"');
    expect(markup).toContain('data-breadcrumb="Admin / AI Content Review / Ladder Safety Policy"');
    expect(markup).toContain('href="/admin/content-studio"');
    expect(markup).toContain("Back to AI Content Review");
  });

  it("a super administrator is still scoped to their own verified company", async () => {
    const other = "d3200000-0000-4000-8000-0000000000b2";
    mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "d3200000-0000-4000-8000-0000000000e2", company_id: other, role: "super_admin" } });
    await render();
    expect(mockRead).toHaveBeenCalledWith({ jobId: JOB, verifiedCompanyId: other });
  });

  it.each<["forbidden" | "unauthenticated"]>([["forbidden"], ["unauthenticated"]])("a %s caller is redirected before any package read", async (reason) => {
    mockAdmin.mockRejectedValue(new EmployeeAccessError(reason));
    await expect(render()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(expect.any(EmployeeAccessError));
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("a missing job and another company's job get the same 404 (the service answers not_found for both)", async () => {
    mockRead.mockResolvedValue({ kind: "not_found" });
    await expect(render()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(render("5fca2779-7985-4bf1-b1f4-ee1292171435")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockNotFound).toHaveBeenCalledTimes(2);
  });

  it.each([["not-a-uuid"], ["8d401d69-68cc-4f76-8840"], [`${JOB}0`], ["../../etc/passwd"]])("a malformed id %p is a 404 with no database access (real service)", async (jobId) => {
    const { readAiPackage } = jest.requireActual("@/services/ai/ai-package-read.service") as { readAiPackage: typeof mockRead };
    mockRead.mockImplementation((input) => readAiPackage(input));
    await expect(render(jobId)).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a read failure shows a fixed error, never the underlying error", async () => {
    mockRead.mockRejectedValue(new Error("AI package read failed (content). relation generated_content SECRET"));
    const markup = await render();
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("The package could not be loaded");
    expect(markup).not.toMatch(/SECRET|generated_content|read failed/);
    expect(mockNotFound).not.toHaveBeenCalled();
  });

  it("a profile verification failure shows the same fixed error and reads nothing", async () => {
    mockAdmin.mockRejectedValue(new Error("Could not verify Company Admin access."));
    const markup = await render();
    expect(markup).toContain("The package could not be loaded");
    expect(markup).not.toContain("Could not verify");
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("the list's Review package links resolve to this route", () => {
    expect(contentReviewPackageHref(JOB)).toBe(`/admin/content-studio/${JOB}`);
    expect(existsSync(path.join(__dirname, "page.tsx"))).toBe(true);
    expect(path.basename(__dirname)).toBe("[jobId]");
  });
});

describe("header and overview", () => {
  it("shows the policy, document, status, dates and an eligible complete package", async () => {
    const markup = decode(await render());
    expect(markup).toContain("Ladder Safety Policy");
    expect(markup).toContain("ladder-policy.pdf");
    expect(markup).toContain(">Ready for review<");
    expect(markup).toContain('Created <time dateTime="2026-11-21T06:00:00+00:00">21 Nov 2026</time>');
    expect(markup).toContain("21 Nov 2026, 06:09 UTC");
    expect(markup).toContain("An administrative review of AI-generated training material");
    const overview = section(markup, "package-overview");
    expect(overview).toContain("Training content has been generated.");
    expect(overview).toContain("Text extracted");
    expect(overview).toContain("(12 pages)");
    expect(overview).toContain("Unchanged since generation");
    expect(overview).toContain("9/9 content types present");
    expect(overview).toContain(">Complete<");
    expect(overview).toContain(">Passed<");
    expect(overview).toContain("Eligible for review");
    expect(overview).toContain("decided by the server");
  });

  it("explains an ineligible package with the server's classification and reasons, offering no override", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      source: { status: "changed", code: null },
      eligibility: { classification: "SOURCE_CHANGED", eligible: false, reasons: ["SOURCE_PIN_HASH_MISMATCH", "GROUNDING_BLOCKED"], approvalAvailable: false },
      approvalConstraints: { policyAllowsApproval: false },
    }) });
    const overview = section(decode(await render()), "package-overview");
    expect(overview).toContain("Changed since generation");
    expect(overview).toContain("Not eligible: Source document changed");
    expect(overview).toContain("The source document's text changed after the package was generated.");
    expect(overview).toContain("The automated grounding check blocked this package.");
    expect(overview).toContain("The policy is archived or unavailable, so this package cannot be approved.");
    expect(overview).toContain("It cannot be overridden here.");
  });

  it("shows the source readiness reason and a missing source document", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      package: { ...view().package, sourceDocument: null },
      source: { status: "unavailable", code: "source_text_missing" },
    }) });
    const markup = decode(await render());
    expect(markup).toContain("Source document unavailable");
    const overview = section(markup, "package-overview");
    expect(overview).toContain("The source document could not be found.");
    expect(overview).toContain(">Unavailable<");
    expect(overview).toContain("The document has no extracted text.");
  });

  it("a decided package says so instead of listing review reasons", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      package: { ...view().package, jobStatus: "APPROVED" },
      eligibility: { classification: "NOT_REVIEWABLE", eligible: false, reasons: ["JOB_NOT_READY_FOR_REVIEW", "ROW_NOT_UNDER_REVIEW"], approvalAvailable: false },
    }) });
    const overview = section(decode(await render()), "package-overview");
    expect(overview).toContain("This package has already been decided.");
    expect(overview).not.toContain("Not eligible");
  });

  it("an incomplete package lists missing, duplicate and excluded content", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      completeness: { complete: false, missingTypes: ["flashcards"], duplicateTypes: ["lessons"], unexpectedTypes: ["bonus_type"], excludedRowCount: 1 },
      eligibility: { classification: "INCOMPLETE", eligible: false, reasons: ["MISSING_CONTENT_TYPE", "DUPLICATE_CONTENT_TYPE", "UNEXPECTED_CONTENT_TYPE"], approvalAvailable: false },
    }, {
      flashcards: { state: "missing", contentType: "flashcards", audience: "employee" },
      lessons: { state: "ambiguous", contentType: "lessons", audience: "employee", copies: [
        { contentId: "c1", status: "UNDER_REVIEW", contentSha256: HASH("a"), createdAt: null },
        { contentId: "c2", status: "UNDER_REVIEW", contentSha256: HASH("b"), createdAt: null },
      ] },
    }) });
    const markup = decode(await render());
    const overview = section(markup, "package-overview");
    expect(overview).toContain("7/9 content types present");
    expect(overview).toContain(">Incomplete<");
    expect(overview).toContain("Missing: Flashcards");
    expect(overview).toContain("Appears more than once: Lessons");
    expect(overview).toContain("1 unexpected content type found.");
    expect(overview).not.toContain("bonus_type");
    expect(overview).toContain("1 content row is not shown");
    const employee = section(markup, "employee-training-content");
    expect(employee).toContain("This content type is missing from the package.");
    expect(employee).toContain("This content type appears 2 times in the package, so none of the copies is shown.");
    expect(employee).not.toContain("Inspecting a ladder");
  });

  it("a job without generated content shows its status and no content sections", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      package: { ...view().package, jobStatus: "FAILED", state: "not_generated", attemptCount: 3 },
      content: null, packageDigest: null,
      grounding: { ...view().grounding, status: "not_evaluated", contentId: null, decision: null, grounded: null, sourceReferences: [] },
      eligibility: { classification: "NOT_REVIEWABLE", eligible: false, reasons: ["JOB_NOT_READY_FOR_REVIEW"], approvalAvailable: false },
    }) });
    const markup = decode(await render());
    expect(markup).toContain(">Failed<");
    expect(markup).toContain("No training content has been generated for this job.");
    expect(markup).toContain("(3 attempts)");
    expect(markup).toContain("No training content to review");
    expect(markup).not.toContain("Employee Training Content");
    expect(markup).not.toContain("Internal Review Only");
  });
});

describe("employee training content", () => {
  it("renders lessons with body, objectives and the backend's source references", async () => {
    const employee = section(decode(await render()), "employee-training-content");
    expect(employee).toContain("Employee Training Content");
    expect(employee).toContain("1. Inspecting a ladder");
    expect(employee).toContain("8 min");
    expect(employee).toContain("Before each use");
    expect(employee).toContain("Spot defects");
    expect(employee).toContain("Section 4: Ladders · Page 7");
    expect(employee).toContain("Maintain three points of contact.");
    expect(employee).toContain("(1 lesson)");
    expect(employee).toMatch(/<details/);
    expect(employee).not.toMatch(/<details[^>]*open/);
  });

  it("shows quiz questions with the correct answer marked, and flags an answer that matches no option", async () => {
    const employee = section(decode(await render()), "employee-training-content");
    expect(employee).toContain("(2 questions)");
    expect(employee).toMatch(/<li class="[^"]*emerald[^"]*">.*?Three<\/span><span[^>]*>Correct answer<\/span><\/li>/);
    expect(employee).not.toMatch(/emerald[^"]*">.*?One<\/span><span[^>]*>Correct answer/);
    expect(employee).toContain("Section 4.2 requires three.");
    expect(employee).toContain("Correct answer does not match any option:");
    expect(employee).toContain("Maybe");
    expect(employee).not.toMatch(/<input|<button|<form/);
  });

  it("renders scenarios with the expected response and flashcards front and back", async () => {
    const employee = section(decode(await render()), "employee-training-content");
    expect(employee).toContain("1. Wobbly ladder");
    expect(employee).toContain("A colleague's ladder wobbles.");
    expect(employee).toMatch(/Stop and secure it<\/span><span[^>]*>Expected response<\/span>/);
    expect(employee).toContain("Respond to hazards");
    expect(employee).toContain("1. Top rung?");
    expect(employee).toContain("Never stand on it.");
    expect(employee).toContain("Ladders · Easy");
  });

  it("renders hostile AI text as inert, escaped text", async () => {
    const markup = await render();
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img src=x");
    expect(markup).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
  });

  it("shows empty lists and unrecognised shapes without dropping them", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({}, {
      lessons: present("lessons", []),
      quiz_questions: present("quiz_questions", { questions: "not a list" }),
      scenarios: present("scenarios", [DATA.scenarios && (DATA.scenarios as unknown[])[0], { situation: 42 }]),
    }) });
    const employee = section(decode(await render()), "employee-training-content");
    expect(employee).toContain("This content contains no lessons.");
    expect(employee).toContain("This content could not be displayed");
    expect(employee).toContain("Its structure was not recognised, so it is not shown and must not be treated as valid training material.");
    expect(employee).not.toContain("not a list");
    expect(employee).toContain("(2 scenarios)");
    expect(employee).toContain("1. Wobbly ladder");
    expect(employee).toContain("This item could not be displayed");
    expect(employee).not.toMatch(/"situation"|situation":|"questions"/);
  });

  it("never presents internal content types as employee training content", async () => {
    const employee = section(decode(await render()), "employee-training-content");
    for (const internal of ["AI Summary", "AI Analysis", "Learning Objectives", "Key Rules", "Grounding Information", "Ladders must be inspected before use.", "Explain ladder inspection"]) {
      expect(employee).not.toContain(internal);
    }
  });
});

describe("internal review panel", () => {
  it("is labelled internal and holds the summary, analysis, objectives and key rules", async () => {
    const markup = decode(await render());
    const internal = section(markup, "internal-review");
    expect(internal).toContain("Internal Review Only — Never Shown to Employees");
    expect(internal).toContain("not verified facts");
    expect(internal).toContain("Ladders must be inspected before use.");
    expect(internal).toContain("Inspect daily");
    expect(internal).toContain("Never stand on the top rung");
    expect(internal).toContain("Covers portable ladders.");
    expect(internal).toContain("Height limit unclear");
    expect(internal).toContain("(2 objectives)");
    expect(internal).toContain("Apply three points of contact");
    expect(internal).toContain("1. Maintain three points of contact");
    expect(internal).toContain("Climbing");
    expect(markup.indexOf('aria-labelledby="internal-review"')).toBeGreaterThan(markup.indexOf('aria-labelledby="employee-training-content"'));
  });

  it("shows unavailable internal content safely", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({}, {
      summary: { state: "missing", contentType: "summary", audience: "internal" },
      analysis: present("analysis", "free text"),
    }) });
    const internal = section(decode(await render()), "internal-review");
    expect(internal).toContain("This content type is missing from the package.");
    expect(internal).toContain("This content could not be displayed");
    expect(internal).not.toContain("free text");
  });
});

describe("grounding presentation", () => {
  const grounding = (patch: Partial<AiPackageView["grounding"]>, decision: Partial<NonNullable<AiPackageView["grounding"]["decision"]>> = {}) => ({
    ...view().grounding,
    ...patch,
    decision: { ...view().grounding.decision!, ...decision },
  });

  it("a grounded package shows the outcome, counts, model confidence and references", async () => {
    const internal = section(decode(await render()), "internal-review");
    expect(internal).toContain("Passed the automated grounding check");
    expect(internal).toContain("No warnings were reported.");
    expect(internal).toContain("85%");
    expect(internal).toContain("Required: 70%");
    expect(internal).toContain("own estimate. It is not evidence that the content is accurate.");
    expect(internal).toContain("The model judged the content to be grounded in the policy.");
    expect(internal).toMatch(/References<\/dt><dd[^>]*>1<\/dd>/);
    expect(internal).toContain("Grounding source references");
    expect(internal).toContain("Grounding is an automated consistency check.");
  });

  it("warnings are listed as warnings, with the acknowledgement requirement stated but no control", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      grounding: grounding({ warnings: [{ severity: "warning", message: "Lesson 1 paraphrases section 4." }, { severity: "warning", message: "Quiz 2 has no exact excerpt." }] }, { warningIssueCount: 2 }),
      groundingAcknowledgement: { required: true, groundingContentSha256: GROUNDING_HASH, warningCount: 2 },
    }) });
    const markup = decode(await render());
    const internal = section(markup, "internal-review");
    expect(internal).toContain("2 warnings were reported.");
    expect(internal).toContain("The reviewer must acknowledge the warnings when approving the package.");
    expect(internal).toContain("Warnings (2)");
    expect(internal).toContain("Lesson 1 paraphrases section 4.");
    expect(internal).not.toContain("Errors (");
    expect(section(markup, "package-overview")).toContain("Passed with 2 warnings");
    expect(internal).not.toMatch(/<input|<button|<form|type="checkbox"/);
  });

  it("a blocked package stays visibly blocking, with its reason codes and error issues", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      grounding: grounding(
        { grounded: false, errors: [{ severity: "error", message: "Claim not in policy." }], warnings: [{ severity: "warning", message: "Weak excerpt." }] },
        { outcome: "blocked", reasons: ["NOT_GROUNDED", "CONFIDENCE_BELOW_THRESHOLD", "ERROR_ISSUES_PRESENT"], confidence: 0.4, errorIssueCount: 1, warningIssueCount: 1 },
      ),
      eligibility: { classification: "GROUNDING_BLOCKED", eligible: false, reasons: ["GROUNDING_BLOCKED"], approvalAvailable: false },
      actions: { approve: { available: false, code: "grounding_blocked" }, reject: { available: true, code: "available" } },
    }) });
    const markup = decode(await render());
    const internal = section(markup, "internal-review");
    expect(internal).toContain("Blocked by the automated grounding check");
    expect(internal).toContain("cannot be overridden");
    for (const code of ["NOT_GROUNDED", "CONFIDENCE_BELOW_THRESHOLD", "ERROR_ISSUES_PRESENT"]) expect(internal).toContain(`<code class="rounded bg-white/70 px-1 text-xs">${code}</code>`);
    expect(internal).toContain("Confidence below the required level");
    expect(internal).toContain("40%");
    expect(internal).toContain("The model judged the content not to be grounded in the policy.");
    expect(internal).toMatch(/Errors \(1\)<\/p><ul[^>]*><li class="[^"]*rose[^"]*">.*?Error:.*?Claim not in policy\./);
    expect(internal).toMatch(/Warnings \(1\)<\/p><ul[^>]*><li class="[^"]*amber[^"]*">.*?Warning:.*?Weak excerpt\./);
    expect(internal).not.toContain("Passed the automated grounding check");
    const overview = section(markup, "package-overview");
    expect(overview).toContain(">Blocked<");
    expect(overview).toContain("Not eligible: Blocked by the grounding check");
  });

  it("missing or unevaluated grounding is reported as unavailable, never as passed", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      grounding: { ...view().grounding, status: "not_evaluated", contentId: null, decision: null, grounded: null, warnings: [], errors: [], sourceReferences: [] },
      eligibility: { classification: "GROUNDING_BLOCKED", eligible: false, reasons: ["GROUNDING_BLOCKED"], approvalAvailable: false },
    }, { grounding: present("grounding", { grounded: "yes" }) }) });
    const markup = decode(await render());
    expect(section(markup, "internal-review")).toContain("Grounding information is unavailable for this package");
    expect(markup).not.toContain("Passed the automated grounding check");
    expect(section(markup, "package-overview")).toContain(">Not evaluated<");
  });
});

describe("malformed content leaks nothing (R10.3-2C.2.1)", () => {
  const LEAKS = {
    sourceDocumentId: "d3200000-0000-4000-8000-0000000000d9",
    policyId: "d3200000-0000-4000-8000-0000000000f9",
    jobId: "1b2c3d4e-0000-4000-8000-0000000000a9",
    contentId: "c9999999-0000-4000-8000-000000000099",
    id: "model-item-id-LEAK-7f3a",
    storage_path: "d3200000-0000-4000-8000-0000000000a1/f001/LEAK-secret-policy.pdf",
    text_sha256: HASH("f"),
    contentSha256: HASH("7"),
  };
  const NESTED = "nested-internal-flag-LEAK";
  const SCRIPT = "<script>window.LEAK=1</script>";
  const IMG = "<img src=x onerror=LEAK()>";
  const malformedObject = { ...LEAKS, metadata: { deep: { deeper: [NESTED, { flag: NESTED }] } }, html: SCRIPT, note: IMG };
  /** Recognisable-looking entries with a wrongly typed required field. */
  const malformedEntry = { ...malformedObject, title: 42, content: { x: 1 }, question: ["?"], situation: 7, front: false, rule: 0, shortSummary: 1, summary: 1 };
  const withExtras = (item: unknown) => ({ ...(item as object), ...malformedObject });

  const LIST_TYPES = ["lessons", "quiz_questions", "scenarios", "flashcards", "key_rules"] as const;
  // The valid fixture lesson deliberately holds escaped hostile text of its own (see "renders hostile AI
  // text as inert"), so this checks for this test's LEAK markers rather than for "script" in general.
  const leakValues = [...Object.values(LEAKS), NESTED, "LEAK-secret", "window.LEAK", "onerror=LEAK", "LEAK()"];

  function expectNoLeak(markup: string) {
    const decoded = decode(markup);
    for (const value of leakValues) {
      expect(markup.includes(value) ? value : null).toBeNull();
      expect(decoded.includes(value) ? value : null).toBeNull();
    }
    expect(markup).not.toMatch(/<script|<img/);
    expect(decoded).not.toMatch(/"metadata"|"storage_path"|"sourceDocumentId"|"contentSha256"|"deeper"/);
  }

  it("malformed list entries and extra fields on valid items are never rendered", async () => {
    const patch: Partial<Record<PackageContentType, AiPackageContentEntry>> = {
      learning_objectives: present("learning_objectives", ["Valid objective", malformedObject, [SCRIPT, LEAKS.storage_path]]),
      summary: present("summary", malformedObject),
      analysis: present("analysis", malformedEntry),
    };
    for (const type of LIST_TYPES) {
      patch[type] = present(type, [withExtras((DATA[type] as unknown[])[0]), malformedEntry, `${SCRIPT}${IMG}`]);
    }
    mockRead.mockResolvedValue({ kind: "found", view: view({}, patch) });

    const markup = await render();

    expectNoLeak(markup);
    const decoded = decode(markup);
    // Each list type: its valid first item still renders; both malformed entries are reported.
    expect(decoded.match(/This item could not be displayed/g)).toHaveLength(LIST_TYPES.length * 2 + 2);
    expect(decoded.match(/This content could not be displayed/g)).toHaveLength(2);
    for (const visible of ["1. Inspecting a ladder", "1. How many points of contact?", "1. Wobbly ladder", "1. Top rung?", "1. Maintain three points of contact", "Valid objective"]) {
      expect(decoded).toContain(visible);
    }
    expect(decoded).toContain("(3 lessons)");
  });

  it("malformed whole objects for every content type are never rendered", async () => {
    const patch: Partial<Record<PackageContentType, AiPackageContentEntry>> = {};
    for (const type of [...LIST_TYPES, "learning_objectives", "summary", "analysis", "grounding"] as const) patch[type] = present(type, malformedObject);
    mockRead.mockResolvedValue({ kind: "found", view: view({}, patch) });

    const markup = await render();

    expectNoLeak(markup);
    const decoded = decode(markup);
    expect(decoded.match(/This content could not be displayed/g)).toHaveLength(8);
    expect(decoded).not.toContain("This item could not be displayed");
    expect(section(decoded, "employee-training-content").match(/This content could not be displayed/g)).toHaveLength(4);
    expect(section(decoded, "internal-review").match(/This content could not be displayed/g)).toHaveLength(4);
  });

  it("a hostile string that is itself well-formed content (an objective is a string) is shown only as inert, escaped text", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({}, { learning_objectives: present("learning_objectives", [SCRIPT]) }) });
    const markup = await render();
    expect(markup).not.toContain("<script>window.LEAK");
    expect(section(markup, "internal-review")).toContain("&lt;script&gt;window.LEAK=1&lt;/script&gt;");
  });

  it("a hostile string or bare value in place of a list is reported, not shown", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({}, {
      lessons: present("lessons", `${SCRIPT}${IMG}`),
      quiz_questions: present("quiz_questions", 12345),
      scenarios: present("scenarios", true),
      flashcards: present("flashcards", null),
    }) });
    const markup = await render();
    expectNoLeak(markup);
    expect(markup).not.toContain("12345");
    expect(section(decode(markup), "employee-training-content").match(/This content could not be displayed/g)).toHaveLength(4);
  });
});

describe("nothing sensitive is rendered", () => {
  it("contains no digest, content hash, content id, job id, document id or policy id", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({
      groundingAcknowledgement: { required: true, groundingContentSha256: GROUNDING_HASH, warningCount: 1 },
    }) });
    const markup = await render();
    expect(markup).not.toContain(DIGEST);
    expect(markup).not.toContain(GROUNDING_HASH);
    for (let i = 0; i < 9; i += 1) {
      expect(markup).not.toContain(HASH(String(i)));
      expect(markup).not.toContain(`c0000000-0000-4000-8000-00000000000${i}`);
    }
    expect(markup).not.toContain(JOB);
    expect(markup).not.toContain(DOC_ID);
    expect(markup).not.toContain(POLICY_ID);
    expect(markup).not.toMatch(/packageDigest|contentSha256|sourceDocumentId|promptVersion/);
  });
});

describe("route structure (genuine HTTP 404)", () => {
  // A loading.tsx that wraps this segment makes Next.js stream the response, so notFound() can
  // only produce a soft 404 (HTTP 200 + noindex). The list skeleton lives in the (list) route group.
  it("has no loading boundary wrapping the detail segment", () => {
    expect(existsSync(path.join(__dirname, "loading.tsx"))).toBe(false);
    expect(existsSync(path.join(__dirname, "..", "loading.tsx"))).toBe(false);
    expect(existsSync(path.join(__dirname, "..", "(list)", "loading.tsx"))).toBe(true);
  });
});
