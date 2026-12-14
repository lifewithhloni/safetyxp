import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PolicyDetail } from "@/services/admin/policy-management.service";
import type { PolicyGenerationStatesResult } from "@/services/ai/policy-generation-state.service";

/**
 * /admin/policies/[policyId] AI Training Content section (R10.3-2C.5). The page and the panel render
 * for real; the policy detail read, the verified-admin lookup and the generation-state service are
 * faked so each state and failure can be shown.
 */

const COMPANY = "a1000000-0000-4000-8000-0000000000a1";
const POLICY = "a1000000-0000-4000-8000-00000000f001";
const DOC_READY = "a1000000-0000-4000-8000-0000000d0001";
const DOC_APPROVED = "a1000000-0000-4000-8000-0000000d0002";
const DOC_EXTRACTING = "a1000000-0000-4000-8000-0000000d0003";
const JOB = "a1000000-0000-4000-8000-0000000e0001";

const mockDetail = jest.fn<(policyId: string) => Promise<PolicyDetail>>();
const mockAdmin = jest.fn<() => Promise<{ supabase: unknown; profile: { id: string; company_id: string; role: string } }>>();
const mockStates = jest.fn<(input: { verifiedCompanyId: string; policyId: string; documentIds: readonly string[] }) => Promise<PolicyGenerationStatesResult>>();

jest.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh() {}, push() {} }) }));
jest.mock("@/features/admin/admin-shell", () => ({ AdminShell: ({ children }: { children: unknown }) => <div>{children as React.ReactNode}</div> }));
jest.mock("@/components/admin/policy-document-upload", () => ({ PolicyDocumentUpload: () => <div data-upload-panel="" /> }));
jest.mock("@/services/admin/policy-management.service", () => {
  class PolicyManagementError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { PolicyManagementError, getCompanyPolicyDetail: (policyId: string) => mockDetail(policyId) };
});
jest.mock("@/services/admin/employee-management.service", () => {
  class EmployeeAccessError extends Error {}
  return {
    EmployeeAccessError,
    getCompanyAdminSupabase: () => mockAdmin(),
    redirectForEmployeeAccessError: () => { throw new Error("NEXT_REDIRECT"); },
  };
});
jest.mock("@/services/ai/policy-generation-state.service", () => ({
  readPolicyGenerationStates: (input: { verifiedCompanyId: string; policyId: string; documentIds: readonly string[] }) => mockStates(input),
}));

import PolicyDetailPage from "./page";

const detail: PolicyDetail = {
  policy: { id: POLICY, title: "Ladder Safety Policy", description: null, status: "draft", created_at: "2026-11-10T08:00:00.000Z" },
  documents: [
    { id: DOC_READY, file_name: "ladder.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "ready", created_at: "2026-11-11T08:00:00.000Z" },
    { id: DOC_APPROVED, file_name: "ladder-v1.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "ready", created_at: "2026-11-10T08:00:00.000Z" },
    { id: DOC_EXTRACTING, file_name: "ladder-v2.docx", file_type: null, file_size: 10, processing_status: "extracting", created_at: "2026-11-12T08:00:00.000Z" },
  ],
};

async function render(policyId = POLICY) {
  return renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId }) })).replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
}
function section(markup: string) {
  const start = markup.indexOf('aria-labelledby="policy-ai-training-content"');
  expect(start).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf("<section", start));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDetail.mockResolvedValue(detail);
  mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "a1000000-0000-4000-8000-0000000000e1", company_id: COMPANY, role: "admin" } });
  mockStates.mockResolvedValue({ kind: "found", documents: [
    { documentId: DOC_READY, state: "REJECTED", jobId: JOB },
    { documentId: DOC_APPROVED, state: "APPROVED_OR_PUBLISHED", jobId: "a1000000-0000-4000-8000-0000000e0002" },
    { documentId: DOC_EXTRACTING, state: "NO_JOB", jobId: null },
  ] });
});

describe("AI Training Content on the policy page", () => {
  it("reads the states for this policy's documents with the verified company only", async () => {
    await render();
    expect(mockStates).toHaveBeenCalledWith({ verifiedCompanyId: COMPANY, policyId: POLICY, documentIds: [DOC_READY, DOC_APPROVED, DOC_EXTRACTING] });
  });

  it("shows each document with its state and the approved action mapping", async () => {
    const panel = section(await render());
    expect(panel).toContain("AI Training Content");
    expect(panel).toContain("nothing is published or assigned automatically");
    // Rejected, no approved package: a new package may be generated.
    expect(panel).toContain('aria-label="Generate new package for ladder.pdf"');
    // An approved package exists: no generation, ever.
    expect(panel).toContain("An approved package already exists for this document, so no new package can be generated.");
    expect(panel).not.toContain("for ladder-v1.pdf");
    // Not extracted yet: no action.
    expect(panel).toContain("Text extraction must finish successfully before training content can be generated.");
    expect(panel).not.toContain("for ladder-v2.docx");
    expect((panel.match(/<button/g) ?? []).length).toBe(1);
  });

  it("a state read failure offers no generation action and leaves the rest of the page intact", async () => {
    mockStates.mockRejectedValue(new Error("Policy generation state read failed (active). relation SECRET"));
    const markup = await render();
    const panel = section(markup);
    expect(panel).toContain("The AI generation status could not be loaded, so no generation action is available.");
    expect(panel).not.toContain("<button");
    expect(markup).not.toContain("SECRET");
    expect(markup).toContain("Ladder Safety Policy");
    expect(markup).toContain('aria-labelledby="policy-documents-heading"');
  });

  it("a verified-admin failure or a not_found state result also fails closed", async () => {
    mockAdmin.mockRejectedValue(new Error("Could not verify Company Admin access."));
    expect(section(await render())).toContain("could not be loaded");
    mockAdmin.mockResolvedValue({ supabase: {}, profile: { id: "x", company_id: COMPANY, role: "admin" } });
    mockStates.mockResolvedValue({ kind: "not_found" });
    expect(section(await render())).toContain("could not be loaded");
  });

  it("a document without a returned state offers no action", async () => {
    mockStates.mockResolvedValue({ kind: "found", documents: [] });
    const panel = section(await render());
    expect(panel.match(/The generation status of this document is not available, so no action is offered\./g)).toHaveLength(3);
    expect(panel).not.toContain("<button");
  });

  it("renders no internal job data", async () => {
    const markup = await render();
    expect(markup).not.toContain(COMPANY);
    expect(markup).not.toMatch(/generation_requested_at|worker_token|source_text_sha256|service_role/);
  });
});
