import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { AiPackageReadResult, AiPackageView } from "@/services/ai/ai-package-read.service";
import type { PackageHistoryResult } from "@/services/ai/ai-package-history.service";
import type { PackageReviewActions } from "@/services/ai/package-review-actions";
import type { DecisionTarget } from "@/components/admin/content-review/package-decision";

/**
 * /admin/content-studio/[jobId] Review Decision integration (R10.3-2C.4). The panel is replaced by a
 * stand-in that records its props, so the test sees exactly what the server hands to the browser for
 * each package state. readAiPackage and readAiPackageHistory are faked; everything else is real.
 */

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const JOB = "c1000000-0000-4000-8000-000000000001";
const DIGEST = "8e7bfc3341ab5ccb18156c3027b718d15820c6f98d76302d65aebdd2def2ec2a";
const GROUNDING_HASH = "ef".repeat(32);

const panelProps: Array<{ target: DecisionTarget; actions: PackageReviewActions }> = [];
const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockRead = jest.fn<(input: { jobId: string; verifiedCompanyId: string }) => Promise<AiPackageReadResult>>();
const mockHistory = jest.fn<(input: { jobId: unknown; verifiedCompanyId: string }) => Promise<PackageHistoryResult>>();

jest.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh() {}, push() {} }) }));
jest.mock("@/features/admin/admin-shell", () => ({ AdminShell: ({ children }: { children: unknown }) => <div>{children as React.ReactNode}</div> }));
jest.mock("@/components/admin/content-review/package-decision-panel", () => ({
  PackageDecisionPanel: (props: { target: DecisionTarget; actions: PackageReviewActions }) => {
    panelProps.push(props);
    return <section data-testid="decision-panel">Review Decision stand-in</section>;
  },
}));
jest.mock("@/services/admin/employee-management.service", () => ({
  EmployeeAccessError: class extends Error {},
  getCompanyAdminSupabase: () => mockAdmin(),
  redirectForEmployeeAccessError: () => { throw new Error("NEXT_REDIRECT"); },
}));
jest.mock("@/services/ai/ai-package-read.service", () => ({
  ...(jest.requireActual("@/services/ai/ai-package-read.service") as object),
  readAiPackage: (input: { jobId: string; verifiedCompanyId: string }) => mockRead(input),
}));
jest.mock("@/services/ai/ai-package-history.service", () => ({
  readAiPackageHistory: (input: { jobId: unknown; verifiedCompanyId: string }) => mockHistory(input),
}));

import PackageDetailPage from "./page";

const AVAILABLE: PackageReviewActions = { approve: { available: true, code: "available" }, reject: { available: true, code: "available" } };
const NONE: PackageReviewActions = { approve: { available: false, code: "package_not_reviewable" }, reject: { available: false, code: "package_not_reviewable" } };

function view(patch: Partial<Record<keyof AiPackageView, unknown>> = {}, jobStatus = "READY_FOR_REVIEW"): AiPackageView {
  return {
    package: {
      jobId: JOB, jobStatus, attemptCount: 1, createdAt: "2026-11-18T05:00:00+00:00", updatedAt: "2026-11-18T06:00:00+00:00", state: "generated", promptVersion: "1.3",
      policy: { id: "c1000000-0000-4000-8000-00000000f001", title: "Lockout Policy", status: "draft" },
      sourceDocument: { id: "c1000000-0000-4000-8000-00000000d001", fileName: "lockout.pdf", fileType: "application/pdf", fileSize: 10, pageCount: 3, processingStatus: "ready", extractionVersion: 2 },
    },
    source: { status: "unchanged", code: null },
    completeness: { complete: true, missingTypes: [], duplicateTypes: [], unexpectedTypes: [], excludedRowCount: 0 },
    eligibility: { classification: "READY_FOR_REVIEW", eligible: true, reasons: [], approvalAvailable: false },
    grounding: {
      status: "evaluated", contentId: "c1000000-0000-4000-8000-0000000c0008", grounded: true,
      decision: { outcome: "eligible", reasons: [], confidence: 0.9, threshold: 0.7, errorIssueCount: 0, warningIssueCount: 2, referenceCount: 1, documentIdMismatchCount: 0 },
      warnings: [{ severity: "warning", message: "Lesson 1 paraphrases section 4." }, { severity: "warning", message: "Quiz 2 has no exact excerpt." }], errors: [], sourceReferences: [],
      notice: "Grounding is an automated consistency check.",
    },
    content: {},
    packageDigest: DIGEST,
    groundingAcknowledgement: { required: true, groundingContentSha256: GROUNDING_HASH, warningCount: 2 },
    approvalConstraints: { policyAllowsApproval: true },
    actions: AVAILABLE,
    ...patch,
  } as AiPackageView;
}

async function render() {
  return renderToStaticMarkup(await PackageDetailPage({ params: Promise.resolve({ jobId: JOB }) }));
}

beforeEach(() => {
  jest.clearAllMocks();
  panelProps.length = 0;
  mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin" } });
  mockRead.mockResolvedValue({ kind: "found", view: view() });
  mockHistory.mockResolvedValue({ kind: "found", history: { jobId: JOB, events: [], omittedEventCount: 0, truncated: false } });
});

describe("what the server hands to the Review Decision panel", () => {
  it("an eligible package with warnings: the server's own digest and acknowledgement values, unchanged", async () => {
    const markup = await render();
    expect(markup).toContain("Review Decision stand-in");
    expect(panelProps).toHaveLength(1);
    expect(panelProps[0]).toEqual({
      target: { jobId: JOB, packageDigest: DIGEST, acknowledgement: { required: true, groundingContentSha256: GROUNDING_HASH, warningCount: 2 } },
      actions: AVAILABLE,
    });
  });

  it("approval blocked but rejection available: the digest, but no acknowledgement hash", async () => {
    const actions: PackageReviewActions = { approve: { available: false, code: "grounding_blocked" }, reject: { available: true, code: "available" } };
    mockRead.mockResolvedValue({ kind: "found", view: view({ actions }) });
    await render();
    expect(panelProps[0].target).toEqual({ jobId: JOB, packageDigest: DIGEST, acknowledgement: { required: false, groundingContentSha256: null, warningCount: 2 } });
    expect(panelProps[0].actions).toBe(actions);
  });

  it("no decision available: neither the digest nor the hash leaves the server", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({ actions: NONE }, "APPROVED") });
    await render();
    expect(panelProps[0].target.packageDigest).toBeNull();
    expect(panelProps[0].target.acknowledgement.groundingContentSha256).toBeNull();
  });

  it("a job without generated content has no Review Decision panel", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view({ content: null, packageDigest: null, actions: NONE }, "FAILED") });
    await render();
    expect(panelProps).toHaveLength(0);
  });

  it("the panel sits between the overview and the history, and nothing renders the digest", async () => {
    const markup = await render();
    const overview = markup.indexOf('aria-labelledby="package-overview"');
    const panel = markup.indexOf("Review Decision stand-in");
    const history = markup.indexOf('aria-labelledby="package-review-history"');
    expect(overview).toBeGreaterThan(-1);
    expect(panel).toBeGreaterThan(overview);
    expect(history).toBeGreaterThan(panel);
    expect(markup).not.toContain(DIGEST);
    expect(markup).not.toContain(GROUNDING_HASH);
  });
});

describe("a server-confirmed decision refreshes the package and its history", () => {
  it("the refreshed render re-reads both, so the decided state and its history event come from the server", async () => {
    await render();
    expect(mockRead).toHaveBeenCalledTimes(1);
    expect(mockHistory).toHaveBeenCalledTimes(1);

    // What router.refresh() re-renders after the approve route confirmed the decision.
    mockRead.mockResolvedValue({ kind: "found", view: view({ actions: NONE, eligibility: { classification: "NOT_REVIEWABLE", eligible: false, reasons: ["JOB_NOT_READY_FOR_REVIEW", "ROW_NOT_UNDER_REVIEW"], approvalAvailable: false } }, "APPROVED") });
    mockHistory.mockResolvedValue({ kind: "found", history: { jobId: JOB, omittedEventCount: 0, truncated: false, events: [{
      decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-22T10:00:00+00:00",
      reviewerName: "Pat Admin", rejectionReason: null, groundingAcknowledged: true, groundingWarningCount: 2,
    }] } });
    const refreshed = (await render()).replace(/&#x27;/g, "'");

    expect(mockRead).toHaveBeenCalledTimes(2);
    expect(mockHistory).toHaveBeenCalledTimes(2);
    expect(mockRead).toHaveBeenLastCalledWith({ jobId: JOB, verifiedCompanyId: COMPANY });
    expect(mockHistory).toHaveBeenLastCalledWith({ jobId: JOB, verifiedCompanyId: COMPANY });
    expect(refreshed).toContain(">Approved<");
    expect(refreshed).toContain("This package has already been decided.");
    expect(refreshed).toContain("Pat Admin");
    expect(refreshed).toContain("Grounding warnings acknowledged (2 warnings).");
    expect(panelProps.at(-1)).toEqual({
      target: { jobId: JOB, packageDigest: null, acknowledgement: { required: false, groundingContentSha256: null, warningCount: 2 } },
      actions: NONE,
    });
  });
});
