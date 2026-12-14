import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { AiPackageReadResult, AiPackageView } from "@/services/ai/ai-package-read.service";
import type { PackageHistoryResult } from "@/services/ai/ai-package-history.service";

/**
 * /admin/content-studio/[jobId] "Use in a campaign" integration (R10.3-2D.3). The panel is replaced by
 * a stand-in that records its props, so the test sees exactly what the server hands to the browser.
 * readAiPackage and readAiPackageHistory are faked; the real readPackageMaterializationState reads a
 * fake administrator RLS client. The service-role client is a tripwire.
 */

const COMPANY = "c1000000-0000-4000-8000-0000000000a1";
const JOB = "c1000000-0000-4000-8000-000000000001";
const OTHER_JOB = "c1000000-0000-4000-8000-000000000002";
const POLICY = "c1000000-0000-4000-8000-00000000f001";
const OTHER_POLICY = "c1000000-0000-4000-8000-00000000f002";
const cid = (n: number) => `c1000000-0000-4000-8000-0000000c100${n}`;

type PanelProps = { jobId: string; materializedInto: unknown[]; campaigns: Array<{ id: string; name: string }> };
const panelProps: PanelProps[] = [];
const tables: { campaigns: unknown; campaign_ai_packages: unknown; fail?: boolean; reads: string[] } = { campaigns: [], campaign_ai_packages: [], reads: [] };

function rlsClient() {
  return {
    from(table: string) {
      tables.reads.push(table);
      if (tables.fail) throw new Error("RLS read failed");
      const result = { data: (tables as unknown as Record<string, unknown>)[table], error: null };
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        order() { return builder; },
        then(resolve: (value: unknown) => unknown) { return Promise.resolve(result).then(resolve); },
      };
      return builder;
    },
  };
}

const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockRead = jest.fn<(input: { jobId: string; verifiedCompanyId: string }) => Promise<AiPackageReadResult>>();
const mockHistory = jest.fn<(input: { jobId: unknown; verifiedCompanyId: string }) => Promise<PackageHistoryResult>>();
const adminUsed: string[] = [];

jest.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh() {}, push() {} }) }));
jest.mock("@/features/admin/admin-shell", () => ({ AdminShell: ({ children }: { children: unknown }) => <div>{children as React.ReactNode}</div> }));
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => { adminUsed.push(table); throw new Error("service role must not be used"); },
    rpc: (name: string) => { adminUsed.push(name); throw new Error("service role must not be used"); },
  },
}));
jest.mock("@/components/admin/content-review/package-materialization-panel", () => ({
  PackageMaterializationPanel: (props: PanelProps) => {
    panelProps.push(props);
    return <section data-testid="materialization-panel">Use in a campaign stand-in</section>;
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

const NONE = { approve: { available: false, code: "package_not_reviewable" }, reject: { available: false, code: "package_not_reviewable" } };

function view(jobStatus: string, patch: Partial<Record<keyof AiPackageView, unknown>> = {}): AiPackageView {
  return {
    package: {
      jobId: JOB, jobStatus, attemptCount: 1, createdAt: "2026-11-18T05:00:00+00:00", updatedAt: "2026-11-18T06:00:00+00:00", state: "generated", promptVersion: "1.3",
      policy: { id: POLICY, title: "Lockout Policy", status: "draft" },
      sourceDocument: { id: "c1000000-0000-4000-8000-00000000d001", fileName: "lockout.pdf", fileType: "application/pdf", fileSize: 10, pageCount: 3, processingStatus: "ready", extractionVersion: 2 },
    },
    source: { status: "unchanged", code: null },
    completeness: { complete: true, missingTypes: [], duplicateTypes: [], unexpectedTypes: [], excludedRowCount: 0 },
    eligibility: { classification: "DECIDED", eligible: false, reasons: [], approvalAvailable: false },
    grounding: { status: "evaluated", contentId: "c1000000-0000-4000-8000-0000000c0008", grounded: true, decision: null, warnings: [], errors: [], sourceReferences: [], notice: "n" },
    content: {},
    packageDigest: null,
    groundingAcknowledgement: { required: false, groundingContentSha256: null, warningCount: 0 },
    approvalConstraints: { policyAllowsApproval: true },
    actions: NONE,
    ...patch,
  } as AiPackageView;
}

async function render() {
  return renderToStaticMarkup(await PackageDetailPage({ params: Promise.resolve({ jobId: JOB }) }));
}

beforeEach(() => {
  jest.clearAllMocks();
  panelProps.length = 0;
  adminUsed.length = 0;
  tables.reads = [];
  tables.fail = false;
  tables.campaigns = [
    { id: cid(1), name: "Open draft", status: "draft", policy_id: null, official_deadline: null },
    { id: cid(2), name: "Other policy draft", status: "draft", policy_id: OTHER_POLICY, official_deadline: null },
    { id: cid(3), name: "Taken draft", status: "draft", policy_id: null, official_deadline: null },
    { id: cid(4), name: "Live campaign", status: "published", policy_id: null, official_deadline: null },
  ];
  tables.campaign_ai_packages = [{ campaign_id: cid(3), ai_generation_job_id: OTHER_JOB, materialized_at: "2026-11-20T00:00:00Z" }];
  mockAdmin.mockResolvedValue({ supabase: rlsClient(), profile: { id: "c1000000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin" } });
  mockRead.mockResolvedValue({ kind: "found", view: view("APPROVED") });
  mockHistory.mockResolvedValue({ kind: "found", history: { jobId: JOB, events: [], omittedEventCount: 0, truncated: false } });
});

describe("the Use in a campaign panel", () => {
  it("an APPROVED package: only eligible draft campaigns of the company are offered, read through RLS", async () => {
    const markup = await render();
    expect(markup).toContain("Use in a campaign stand-in");
    expect(panelProps).toHaveLength(1);
    expect(panelProps[0].jobId).toBe(JOB);
    expect(panelProps[0].campaigns.map((c) => c.name)).toEqual(["Open draft"]);
    expect(panelProps[0].materializedInto).toEqual([]);
    expect(tables.reads.sort()).toEqual(["campaign_ai_packages", "campaigns"]);
    expect(adminUsed).toEqual([]);
  });

  it("shows where this package was already materialised", async () => {
    tables.campaign_ai_packages = [{ campaign_id: cid(4), ai_generation_job_id: JOB, materialized_at: "2026-11-21T00:00:00Z" }];
    await render();
    expect(panelProps[0].materializedInto).toEqual([{ id: cid(4), name: "Live campaign", status: "published", materializedAt: "2026-11-21T00:00:00Z" }]);
  });

  it.each(["READY_FOR_REVIEW", "REJECTED", "PUBLISHED", "FAILED", "QUEUED"])("is not offered for a %s package, and nothing is read for it", async (status) => {
    mockRead.mockResolvedValue({ kind: "found", view: view(status) });
    const markup = await render();
    expect(markup).not.toContain("Use in a campaign stand-in");
    expect(markup).not.toContain("Campaign options could not be loaded");
    expect(tables.reads).toEqual([]);
  });

  it("is not offered for an approved job without content", async () => {
    mockRead.mockResolvedValue({ kind: "found", view: view("APPROVED", { content: null }) });
    await render();
    expect(panelProps).toHaveLength(0);
    expect(tables.reads).toEqual([]);
  });

  it("a failed read is contained: a section message, and the package still renders", async () => {
    tables.fail = true;
    const markup = await render();
    expect(markup).toContain("Campaign options could not be loaded");
    expect(markup).toContain("Lockout Policy");
    expect(panelProps).toHaveLength(0);
  });

  it("another company's package is still a 404 (nothing about campaigns is read)", async () => {
    mockRead.mockResolvedValue({ kind: "not_found" });
    await expect(render()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(tables.reads).toEqual([]);
  });
});
