import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PolicyDetail } from "@/services/admin/policy-management.service";

/**
 * /admin/policies/[policyId]. The shell and upload panel are replaced with plain stand-ins (they need
 * a browser router); the header and document list render for real. Only the read is faked.
 */

const mockDetail = jest.fn<(policyId: string) => Promise<PolicyDetail>>();
const mockRedirect = jest.fn<(error: unknown) => never>();
const mockNotFound = jest.fn<() => never>();
const mockUploadProps = jest.fn();

jest.mock("next/navigation", () => ({
  notFound: () => mockNotFound(),
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));

jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ title, children }: { title: string; children: unknown }) => (
    <div data-shell-title={title}>{children as React.ReactNode}</div>
  ),
}));

jest.mock("@/components/admin/policy-document-upload", () => ({
  PolicyDocumentUpload: (props: { policyId: string; existingFileNames: string[] }) => {
    mockUploadProps(props);
    return <div data-upload-panel={props.policyId} />;
  },
}));

jest.mock("@/services/admin/policy-management.service", () => {
  class PolicyManagementError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return {
    PolicyManagementError,
    getCompanyPolicyDetail: (policyId: string) => mockDetail(policyId),
  };
});

jest.mock("@/services/admin/employee-management.service", () => {
  class EmployeeAccessError extends Error {
    constructor(readonly reason: "unauthenticated" | "forbidden") {
      super(reason);
    }
  }
  return {
    EmployeeAccessError,
    redirectForEmployeeAccessError: (error: unknown) => mockRedirect(error),
  };
});

import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import { PolicyManagementError } from "@/services/admin/policy-management.service";
import PolicyDetailPage from "./page";

const POLICY_ID = "11111111-1111-4111-8111-111111111111";
const detail: PolicyDetail = {
  policy: { id: POLICY_ID, title: "Fire Safety", description: "Alarms and exits.", status: "active", created_at: "2026-11-06T09:00:00.000Z" },
  documents: [
    { id: "d2", file_name: "fire-v2.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "ready", created_at: "2026-11-06T10:00:00.000Z" },
    { id: "d1", file_name: "fire.docx", file_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", file_size: 1024, processing_status: "failed", created_at: "2026-11-05T10:00:00.000Z" },
  ],
};

async function renderPage(policyId = POLICY_ID) {
  return renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId }) }));
}

beforeEach(() => {
  mockDetail.mockReset();
  mockUploadProps.mockReset();
  mockRedirect.mockReset().mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
  mockNotFound.mockReset().mockImplementation(() => {
    throw new Error("NEXT_NOT_FOUND");
  });
});

describe("/admin/policies/[policyId]", () => {
  it("shows the policy's title, description, status, creation date and a link back", async () => {
    mockDetail.mockResolvedValue(detail);
    const markup = await renderPage();

    expect(mockDetail).toHaveBeenCalledWith(POLICY_ID);
    expect(markup).toContain('data-shell-title="Fire Safety"');
    expect(markup).toContain(">Fire Safety</h2>");
    expect(markup).toContain("Alarms and exits.");
    expect(markup).toContain(">Active<");
    expect(markup).toContain("6 Nov 2026");
    expect(markup).toContain('href="/admin/policies"');
    expect(markup).toContain("Back to policies");
  });

  it("lists the policy's documents with their extraction status", async () => {
    mockDetail.mockResolvedValue(detail);
    const markup = await renderPage();

    expect(markup).toContain("fire-v2.pdf");
    expect(markup).toContain("fire.docx");
    expect(markup).toContain("Text extracted");
    expect(markup).toContain("Extraction failed");
  });

  it("gives the upload panel the policy id and existing file names for the duplicate warning", async () => {
    mockDetail.mockResolvedValue(detail);
    const markup = await renderPage();

    expect(markup).toContain(`data-upload-panel="${POLICY_ID}"`);
    expect(mockUploadProps).toHaveBeenCalledWith({ policyId: POLICY_ID, existingFileNames: ["fire-v2.pdf", "fire.docx"] });
  });

  it("shows the empty state when the policy has no documents", async () => {
    mockDetail.mockResolvedValue({ ...detail, documents: [] });
    const markup = await renderPage();

    expect(markup).toContain("No documents yet");
    expect(markup).toContain("data-upload-panel");
  });

  it("omits the description when there is none", async () => {
    mockDetail.mockResolvedValue({ ...detail, policy: { ...detail.policy, description: null } });
    const markup = await renderPage();

    expect(markup).not.toMatch(/Alarms|null/);
  });

  it.each([
    ["a malformed id", "not-a-uuid"],
    ["another company's policy", POLICY_ID],
  ])("calls notFound for %s", async (_label, policyId) => {
    mockDetail.mockRejectedValue(new PolicyManagementError("not_found", "Policy not found."));

    await expect(renderPage(policyId)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockNotFound).toHaveBeenCalledTimes(1);
  });

  it("shows a safe error state for an unexpected failure", async () => {
    mockDetail.mockRejectedValue(new PolicyManagementError("database", "Could not load the policy."));
    const markup = await renderPage();

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Policy details could not be loaded");
    expect(markup).toContain("Back to policies");
    expect(markup).not.toContain("data-upload-panel");
    expect(mockNotFound).not.toHaveBeenCalled();
  });

  it("does not leak a raw error message", async () => {
    mockDetail.mockRejectedValue(new Error('relation "policy_documents" on db.internal'));
    const markup = await renderPage();

    expect(markup).not.toMatch(/relation|db\.internal/);
  });

  it.each(["unauthenticated", "forbidden"] as const)("hands a %s access error to the existing redirect handler", async (reason) => {
    const error = new EmployeeAccessError(reason);
    mockDetail.mockRejectedValue(error);

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(error);
    expect(mockNotFound).not.toHaveBeenCalled();
  });
});
