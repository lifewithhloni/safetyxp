import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PolicyDetail } from "@/services/admin/policy-management.service";

/**
 * Recovery stage R4c on /admin/policies/[policyId]: the server-read processing_started_at decides
 * "Extraction interrupted" against the page's one request time, and the list gets the policy id so
 * failed or interrupted rows offer Retry. Stand-ins as in page.interrupted.test.tsx.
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
const base = { file_type: "application/pdf", file_size: 2048, created_at: "2026-11-12T09:00:00.000Z" };
const detail = (documents: PolicyDetail["documents"]): PolicyDetail => ({
  policy: { id: POLICY_ID, title: "Fire Safety", description: null, status: "active", created_at: "2026-11-12T09:00:00.000Z" },
  documents,
});
const render = async () => renderToStaticMarkup(await PolicyDetailPage({ params: Promise.resolve({ policyId: POLICY_ID }) }));
const rowOf = (html: string, fileName: string) => html.slice(html.indexOf(`${fileName}</p>`), html.indexOf("</li>", html.indexOf(`${fileName}</p>`)));

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("policy detail page: retry timestamp and action", () => {
  it("shows a freshly retried document (old upload) as extracting, without Retry", async () => {
    mockDetail.mockResolvedValue(detail([
      { id: "d1", file_name: "retrying.pdf", ...base, processing_status: "extracting", processing_started_at: "2026-11-13T11:58:00.000+00:00" },
    ]));
    const row = rowOf(await render(), "retrying.pdf");
    expect(row).toContain("Extracting text");
    expect(row).not.toContain("Extraction interrupted");
    expect(row).not.toContain("Retry");
  });

  it("shows a stale retry attempt as interrupted, with Retry", async () => {
    mockDetail.mockResolvedValue(detail([
      { id: "d1", file_name: "stalled.pdf", ...base, processing_status: "extracting", processing_started_at: "2026-11-13 11:30:00.123456+00" },
    ]));
    const row = rowOf(await render(), "stalled.pdf");
    expect(row).toContain("Extraction interrupted");
    expect(row).toContain('aria-label="Retry text extraction for stalled.pdf"');
  });

  it("offers Retry for failed documents and not for ready ones", async () => {
    mockDetail.mockResolvedValue(detail([
      { id: "d2", file_name: "failed.pdf", ...base, processing_status: "failed", processing_started_at: null },
      { id: "d1", file_name: "ready.pdf", ...base, processing_status: "ready", processing_started_at: "2026-11-13T11:00:00.000Z" },
    ]));
    const html = await render();
    expect(rowOf(html, "failed.pdf")).toContain("Retry");
    expect(rowOf(html, "ready.pdf")).not.toContain("Retry");
    expect(html.match(/<button/g)).toHaveLength(1);
  });
});
