import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PackageListItem, PackageListPage } from "@/services/ai/ai-package-list.service";
import type { FailedJobView, FailedJobsPage } from "@/services/ai/ai-failed-jobs.service";

/**
 * /admin/content-studio (R10.3-2C.1). The shell is a plain stand-in (it needs a browser router); the
 * page and its list components render for real. Only the verified-admin lookup and the two list
 * services are faked; the services' error classes are the real ones.
 */

const COMPANY = "d3200000-0000-4000-8000-0000000000a1";
const OTHER_COMPANY = "d3200000-0000-4000-8000-0000000000b2";

const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockRedirect = jest.fn<(error: unknown) => never>();
const mockList = jest.fn<(input: { verifiedCompanyId: string; view?: string; limit?: number; cursor?: string | null }) => Promise<PackageListPage>>();
const mockFailed = jest.fn<(input: { verifiedCompanyId: string; limit?: number; cursor?: string | null }) => Promise<FailedJobsPage>>();

jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ title, children }: { title: string; children: unknown }) => (
    <div data-shell-title={title}>{children as React.ReactNode}</div>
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

jest.mock("@/services/ai/ai-package-list.service", () => ({
  ...(jest.requireActual("@/services/ai/ai-package-list.service") as object),
  readAiPackageList: (input: Parameters<typeof mockList>[0]) => mockList(input),
}));

jest.mock("@/services/ai/ai-failed-jobs.service", () => ({
  ...(jest.requireActual("@/services/ai/ai-failed-jobs.service") as object),
  readFailedAiJobs: (input: Parameters<typeof mockFailed>[0]) => mockFailed(input),
}));

import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import { PackageListInputError, PackageListReadError } from "@/services/ai/ai-package-list.service";
import { FailedJobsInputError, FailedJobsReadError } from "@/services/ai/ai-failed-jobs.service";
import ContentReviewPage from "./page";
import ContentReviewLoading from "./loading";

async function render(searchParams: Record<string, string | string[] | undefined> = {}) {
  return renderToStaticMarkup(await ContentReviewPage({ searchParams: Promise.resolve(searchParams) }));
}

const decode = (markup: string) => markup.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"");

function item(patch: Partial<PackageListItem> & { jobId: string }): PackageListItem {
  return {
    status: "READY_FOR_REVIEW",
    queueState: null,
    policyId: "d3200000-0000-4000-8000-00000000f001",
    policyTitle: "Forklift Safety Policy",
    documentId: "d3200000-0000-4000-8000-00000000d001",
    documentFileName: "forklift-policy.pdf",
    createdAt: "2026-11-21T06:00:04.123456+00:00",
    updatedAt: "2026-11-21T06:10:00+00:00",
    content: { rowCount: 9, canonicalTypeCount: 9, complete: true },
    latestDecision: null,
    ...patch,
  };
}

function failedJob(patch: Partial<FailedJobView> & { id: string }): FailedJobView {
  return {
    status: "FAILED",
    policyId: "d3200000-0000-4000-8000-00000000f001",
    policyTitle: "Lockout Policy",
    documentId: "d3200000-0000-4000-8000-00000000d002",
    documentFileName: "lockout.docx",
    createdAt: "2026-11-20T08:00:00+00:00",
    updatedAt: "2026-11-20T08:30:00+00:00",
    attemptCount: 3,
    lastMessage: "Generation failed. Please retry.",
    diagnostics: { recorded: true, failureStage: "generation", failureCode: "invalid_json", reason: null, sourceCheck: null, groundingDecision: null },
    ...patch,
  };
}

const JOB_A = "8d401d69-68cc-4f76-8840-5fbc84ba8494";
const JOB_B = "5fca2779-7985-4bf1-b1f4-ee1292171435";
const JOB_C = "23b4d98f-4345-41de-8e1d-5a5d9656c5b9";

function packagesPage(view: "review" | "in_progress" | "decided", packages: PackageListItem[], nextCursor: string | null = null): PackageListPage {
  return { view, packages, pagination: { limit: 20, nextCursor } };
}

const activeTab = (markup: string) => markup.match(/<a[^>]*aria-current="page"[^>]*>(?:<svg.*?<\/svg>)?([^<]*)<\/a>/)?.[1] ?? null;

beforeEach(() => {
  jest.clearAllMocks();
  mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "d3200000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin" } });
  mockRedirect.mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
});

describe("/admin/content-studio views", () => {
  it("defaults to Needs Review and lists packages with a Review package link per job", async () => {
    mockList.mockResolvedValue(packagesPage("review", [item({ jobId: JOB_A }), item({ jobId: JOB_B, policyTitle: null, documentFileName: null, content: { rowCount: 7, canonicalTypeCount: 7, complete: false } })]));

    const markup = await render();

    expect(mockList).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, view: "review", cursor: null });
    expect(mockFailed).not.toHaveBeenCalled();
    expect(activeTab(markup)).toBe("Needs Review");
    expect(markup).toContain('data-shell-title="AI Content Review"');
    expect(markup).toContain("Forklift Safety Policy");
    expect(markup).toContain("forklift-policy.pdf");
    expect(markup).toContain("Ready for review");
    expect(markup).toContain('<time dateTime="2026-11-21T06:00:04.123456+00:00">21 Nov 2026</time>');
    expect(markup).toContain("9/9 content types");
    expect(markup).toContain("7/9 content types");
    expect(markup).toContain(">Incomplete<");
    expect(markup).toContain("Policy unavailable");
    expect(markup).toContain("Document unavailable");
    expect(markup).toContain(`href="/admin/content-studio/${JOB_A}"`);
    expect(markup).toContain(`href="/admin/content-studio/${JOB_B}"`);
    expect(markup.match(/>Review package</g)).toHaveLength(2);
  });

  it("In Progress shows held vs requested and offers no action for jobs still generating", async () => {
    mockList.mockResolvedValue(packagesPage("in_progress", [
      item({ jobId: JOB_A, status: "QUEUED", queueState: "held", content: { rowCount: 0, canonicalTypeCount: 0, complete: false } }),
      item({ jobId: JOB_B, status: "QUEUED", queueState: "requested", content: { rowCount: 0, canonicalTypeCount: 0, complete: false } }),
      item({ jobId: JOB_C, status: "GENERATING", content: { rowCount: 0, canonicalTypeCount: 0, complete: false } }),
    ]));

    const markup = await render({ view: "in_progress" });

    expect(mockList).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, view: "in_progress", cursor: null });
    expect(activeTab(markup)).toBe("In Progress");
    expect(markup).toContain("Awaiting a generation request");
    expect(markup).toContain("Generation requested");
    expect(markup).toContain(">Queued<");
    expect(markup).toContain(">Generating<");
    expect(markup).not.toContain("content types");
    expect(markup).not.toContain("Review package");
    expect(markup).not.toContain("/admin/content-studio/");
  });

  it("Decided shows the latest decision and reviewer, and an unknown reviewer neutrally", async () => {
    mockList.mockResolvedValue(packagesPage("decided", [
      item({ jobId: JOB_A, status: "APPROVED", latestDecision: { decision: "approved", fromStatus: "UNDER_REVIEW", toStatus: "APPROVED", decidedAt: "2026-11-21T21:12:36.120164+00:00", reviewerName: "Pat Admin" } }),
      item({ jobId: JOB_B, status: "REJECTED", latestDecision: { decision: "rejected", fromStatus: "UNDER_REVIEW", toStatus: "REJECTED", decidedAt: "2026-11-21T21:13:00+00:00", reviewerName: null } }),
      item({ jobId: JOB_C, status: "PUBLISHED", latestDecision: null }),
    ]));

    const markup = decode(await render({ view: "decided" }));

    expect(mockList).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, view: "decided", cursor: null });
    expect(activeTab(markup)).toBe("Decided");
    expect(markup).toContain("Approved by Pat Admin on");
    expect(markup).toContain("21 Nov 2026, 21:12 UTC");
    expect(markup).toContain("Rejected by an unknown reviewer on");
    expect(markup).toContain(">Published<");
    expect(markup.match(/>Decision</g)).toHaveLength(2);
    for (const id of [JOB_A, JOB_B, JOB_C]) expect(markup).toContain(`href="/admin/content-studio/${id}"`);
  });

  it("Failed lists safe diagnostics from the failed-jobs service, with no actions", async () => {
    mockFailed.mockResolvedValue({
      jobs: [
        failedJob({ id: JOB_A }),
        failedJob({ id: JOB_B, lastMessage: null, attemptCount: null, diagnostics: { recorded: false, failureStage: null, failureCode: null, reason: null, sourceCheck: null, groundingDecision: null } }),
        failedJob({
          id: JOB_C,
          diagnostics: {
            recorded: true, failureStage: "validation", failureCode: null, reason: null, sourceCheck: null,
            groundingDecision: { outcome: "blocked", reasons: ["CONFIDENCE_BELOW_THRESHOLD"], confidence: 0.4, threshold: 0.7, errorIssueCount: 0, warningIssueCount: 1, referenceCount: 2, documentIdMismatchCount: 0 },
          },
        }),
      ],
      pagination: { limit: 20, nextCursor: null },
    });

    const markup = decode(await render({ view: "failed" }));

    expect(mockFailed).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, cursor: null });
    expect(mockList).not.toHaveBeenCalled();
    expect(activeTab(markup)).toBe("Failed");
    expect(markup).toContain("Lockout Policy");
    expect(markup).toContain("Generation failed. Please retry.");
    expect(markup).toContain("The AI response was not in the expected format.");
    expect(markup).toContain("The job stopped while generating training content.");
    expect(markup).toContain("No failure details were recorded for this job.");
    expect(markup).toContain("The grounding check blocked the package: confidence below the required level.");
    expect(markup).toContain(">Attempts<");
    expect(markup).not.toContain("0.4");
    expect(markup).not.toMatch(/Review package|Retry|Regenerate|Generate/);
    expect(markup).not.toContain("/admin/content-studio/");
  });

  it("Failed never renders values outside the service allowlists", async () => {
    const leak = "Error: provider 500 sk-proj-SECRET request body {\"input\":\"policy text\"}";
    mockFailed.mockResolvedValue({
      jobs: [failedJob({ id: JOB_A, lastMessage: null, diagnostics: { recorded: true, failureStage: leak, failureCode: leak, reason: leak, sourceCheck: leak, groundingDecision: null } })],
      pagination: { limit: 20, nextCursor: null },
    });

    const markup = decode(await render({ view: "failed" }));

    expect(markup).toContain("The failure details could not be shown.");
    expect(markup).not.toContain("sk-proj-SECRET");
    expect(markup).not.toContain("provider 500");
  });

  it.each<["review" | "in_progress" | "decided", string]>([
    ["review", "No packages need review"],
    ["in_progress", "No packages in progress"],
    ["decided", "No decided packages"],
  ])("shows the %s empty state", async (view, title) => {
    mockList.mockResolvedValue(packagesPage(view, []));
    const markup = await render({ view });
    expect(markup).toContain(title);
    expect(markup).not.toContain('aria-label="Pagination"');
  });

  it("shows the failed-jobs empty state", async () => {
    mockFailed.mockResolvedValue({ jobs: [], pagination: { limit: 20, nextCursor: null } });
    expect(await render({ view: "failed" })).toContain("No failed generation jobs");
  });

  it("renders no hashes, digests, source text or raw content from a list item", async () => {
    const extra = { packageDigest: "a".repeat(64), contentSha256: "b".repeat(64), extracted_text: "SOURCE TEXT", sourceExcerpt: "EXCERPT" };
    mockList.mockResolvedValue(packagesPage("review", [{ ...item({ jobId: JOB_A }), ...extra } as PackageListItem]));

    const markup = await render();

    for (const value of Object.values(extra)) expect(markup).not.toContain(value);
    expect(markup).not.toMatch(/packageDigest|contentSha256|metadata/);
  });
});

describe("/admin/content-studio pagination", () => {
  it("links to the next page with the view kept and the cursor encoded", async () => {
    mockList.mockResolvedValue(packagesPage("decided", [item({ jobId: JOB_A, status: "APPROVED" })], "eyJ2IjoxLCJjIjoiMjAyNiJ9"));

    const markup = decode(await render({ view: "decided" }));

    expect(markup).toContain('href="/admin/content-studio?view=decided&cursor=eyJ2IjoxLCJjIjoiMjAyNiJ9"');
    expect(markup).toContain(">Next page<");
    expect(markup).not.toContain("Back to first page");
  });

  it("passes a cursor to the service and offers Back to first page of the same view", async () => {
    mockList.mockResolvedValue(packagesPage("review", [item({ jobId: JOB_A })], null));

    const markup = decode(await render({ cursor: "eyJ2IjoxfQ" }));

    expect(mockList).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, view: "review", cursor: "eyJ2IjoxfQ" });
    expect(markup).toContain('href="/admin/content-studio"');
    expect(markup).toContain("Back to first page");
    expect(markup).not.toContain(">Next page<");
  });

  it("paginates failed jobs the same way", async () => {
    mockFailed.mockResolvedValue({ jobs: [failedJob({ id: JOB_A })], pagination: { limit: 20, nextCursor: "next_cursor-1" } });

    const markup = decode(await render({ view: "failed", cursor: "this_cursor" }));

    expect(mockFailed).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, cursor: "this_cursor" });
    expect(markup).toContain('href="/admin/content-studio?view=failed&cursor=next_cursor-1"');
    expect(markup).toContain('href="/admin/content-studio?view=failed"');
  });

  it("an invalid package cursor (the real decoder) shows a safe notice with a link back", async () => {
    const { readAiPackageList } = jest.requireActual("@/services/ai/ai-package-list.service") as { readAiPackageList: (input: unknown) => Promise<PackageListPage> };
    mockList.mockImplementation((input) => readAiPackageList(input));

    const markup = decode(await render({ view: "decided", cursor: "not-a-valid-cursor" }));

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("This page link is no longer valid");
    expect(markup).toContain('href="/admin/content-studio?view=decided"');
    expect(markup).not.toContain("not-a-valid-cursor");
  });

  it("an invalid failed-jobs cursor shows the same notice", async () => {
    mockFailed.mockRejectedValue(new FailedJobsInputError("invalid_cursor"));
    const markup = decode(await render({ view: "failed", cursor: "bad" }));
    expect(markup).toContain("This page link is no longer valid");
    expect(markup).toContain('href="/admin/content-studio?view=failed"');
  });

  it("a repeated cursor parameter is refused before any read", async () => {
    const markup = await render({ view: "review", cursor: ["a", "b"] });
    expect(markup).toContain("This page link is no longer valid");
    expect(mockList).not.toHaveBeenCalled();
  });
});

describe("/admin/content-studio access and errors", () => {
  it("redirects a caller who is not a company administrator before any read", async () => {
    mockAdmin.mockRejectedValue(new EmployeeAccessError("forbidden"));
    await expect(render({ view: "decided" })).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(expect.any(EmployeeAccessError));
    expect(mockList).not.toHaveBeenCalled();
    expect(mockFailed).not.toHaveBeenCalled();
  });

  it("redirects an unauthenticated caller", async () => {
    mockAdmin.mockRejectedValue(new EmployeeAccessError("unauthenticated"));
    await expect(render()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockList).not.toHaveBeenCalled();
  });

  it("a profile verification failure shows a fixed error and reads nothing", async () => {
    mockAdmin.mockRejectedValue(new Error("Could not verify Company Admin access."));
    const markup = await render();
    expect(markup).toContain("Packages could not be loaded");
    expect(markup).not.toContain("Could not verify");
    expect(mockList).not.toHaveBeenCalled();
  });

  it("uses only the verified company; a company id in the URL is ignored", async () => {
    mockList.mockResolvedValue(packagesPage("review", []));
    await render({ company_id: OTHER_COMPANY, companyId: OTHER_COMPANY, limit: "50" });
    expect(mockList).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, view: "review", cursor: null });
    expect(JSON.stringify(mockList.mock.calls)).not.toContain(OTHER_COMPANY);
  });

  it.each([["unknown"], ["FAILED"], [["review", "decided"]]])("an invalid view %p shows a notice, highlights no tab and reads nothing", async (view) => {
    const markup = await render({ view });
    expect(markup).toContain("This view does not exist");
    expect(markup).toContain('href="/admin/content-studio"');
    expect(activeTab(markup)).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
    expect(mockFailed).not.toHaveBeenCalled();
  });

  it.each([
    ["a package read failure", () => mockList.mockRejectedValue(new PackageListReadError("audit")), {}],
    ["an unexpected package error", () => mockList.mockRejectedValue(new Error("relation audit_logs does not exist SECRET")), {}],
    ["a non-cursor input error", () => mockList.mockRejectedValue(new PackageListInputError("invalid_limit")), {}],
    ["a failed-jobs read failure", () => mockFailed.mockRejectedValue(new FailedJobsReadError("jobs")), { view: "failed" }],
  ])("%s shows a fixed error with no backend text", async (_name, arrange, params) => {
    arrange();
    const markup = await render(params);
    expect(markup).toContain("Packages could not be loaded");
    expect(markup).toContain("No packages have been changed.");
    expect(markup).not.toMatch(/SECRET|audit_logs|read failed|Invalid limit/);
  });
});

describe("/admin/content-studio loading state", () => {
  it("renders an accessible placeholder inside the admin shell", () => {
    const markup = renderToStaticMarkup(<ContentReviewLoading />);
    expect(markup).toContain('data-shell-title="AI Content Review"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Loading packages");
  });
});
