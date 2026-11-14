import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PolicyDetail } from "@/services/admin/policy-management.service";

/**
 * Recovery stage R1 on /admin/policies/[policyId]: the page takes one server-side request time and
 * the real document list shows stale queued/extracting documents as "Extraction interrupted".
 * Stand-ins as in page.test.tsx: the shell and upload panel need a browser router; only the read is faked.
 */

const mockDetail = jest.fn<(policyId: string) => Promise<PolicyDetail>>();

jest.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
jest.mock("@/features/admin/admin-shell", () => ({
  AdminShell: ({ children }: { children: unknown }) => <div>{children as React.ReactNode}</div>,
}));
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
  return { EmployeeAccessError, redirectForEmployeeAccessError: () => { throw new Error("NEXT_REDIRECT"); } };
});

import PolicyDetailPage from "./page";

const POLICY_ID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const detail: PolicyDetail = {
  policy: { id: POLICY_ID, title: "Fire Safety", description: null, status: "active", created_at: "2026-11-13T09:00:00.000Z" },
  documents: [
    { id: "d3", file_name: "fresh.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "extracting", created_at: "2026-11-13T11:55:00.000Z" },
    { id: "d2", file_name: "stuck.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "extracting", created_at: "2026-11-13T11:30:00.000Z" },
    { id: "d1", file_name: "done.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "ready", created_at: "2026-11-13T10:00:00.000Z" },
  ],
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  mockDetail.mockReset().mockResolvedValue(structuredClone(detail));
});
afterEach(() => {
  jest.useRealTimers();
});

describe("/admin/policies/[policyId] interrupted status", () => {
  it("judges every document against the server's request time", async () => {
    const html = renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId: POLICY_ID }) }));
    expect(html.match(/Extraction interrupted/g)).toHaveLength(1);
    expect(html).toContain("Extracting text");
    expect(html).toContain("Text extracted");
  });

  it("shows the same document as extracting before the threshold and interrupted after it", async () => {
    jest.setSystemTime(Date.parse("2026-11-13T11:40:00.000Z"));
    const before = renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId: POLICY_ID }) }));
    expect(before).not.toContain("Extraction interrupted");
    jest.setSystemTime(Date.parse("2026-11-13T11:40:00.001Z"));
    const after = renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId: POLICY_ID }) }));
    expect(after.match(/Extraction interrupted/g)).toHaveLength(1);
  });

  it("only reads the policy detail; the returned documents keep their stored status", async () => {
    const returned = structuredClone(detail);
    mockDetail.mockReset().mockResolvedValue(returned);
    renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId: POLICY_ID }) }));
    expect(mockDetail).toHaveBeenCalledTimes(1);
    expect(returned.documents.map((d) => d.processing_status)).toEqual(["extracting", "extracting", "ready"]);
  });
});
