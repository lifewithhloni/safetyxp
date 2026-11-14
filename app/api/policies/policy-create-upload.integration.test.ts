import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";

/**
 * C3 upload compatibility: a policy created with POST /api/policies is immediately usable with the
 * existing, unmodified POST /api/policies/{policyId}/documents/upload, and only by its own company.
 * Both real route handlers and the real api-security guards run against one shared in-memory
 * stand-in for the service-role client. Extraction and job creation are faked at their module
 * boundary so their inputs can be checked.
 */

type Row = Record<string, unknown>;
type Profile = { id: string; company_id: string; role: string } | null;

const mockProfile: { current: Profile } = { current: null };
const mockTables: Record<string, Row[]> = { policies: [], policy_documents: [], audit_logs: [] };
const mockStorage: { uploads: Array<{ bucket: string; path: string }>; removed: string[] } = { uploads: [], removed: [] };
const mockReportServerError = jest.fn();
const mockExtract = jest.fn<(input: { policyDocumentId: string; storagePath: string; fileType: string }) => Promise<{ text: string }>>();
const mockCreateJob = jest.fn<(input: Record<string, unknown>) => Promise<{ jobId: string }>>();
let mockSequence = 0;

jest.mock("@/lib/supabase/server", () => ({
  getCurrentProfile: async () => mockProfile.current,
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: (...args: unknown[]) => mockReportServerError(...args),
}));

jest.mock("@/services/ai/document-analysis.service", () => ({
  extractAndPersistDocumentText: (input: { policyDocumentId: string; storagePath: string; fileType: string }) => mockExtract(input),
  SUPPORTED_MIME_TYPES: new Set([
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]),
}));

jest.mock("@/services/ai/ai-job.service", () => ({
  createAiGenerationJob: (input: Record<string, unknown>) => mockCreateJob(input),
}));

/** Minimal PostgREST-like query builder over mockTables, with the filters both routes use. */
jest.mock("@/lib/supabase/admin", () => {
  function query(table: string) {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      maybeSingle: async () => ({
        data: mockTables[table].find((row) => filters.every(([column, value]) => row[column] === value)) ?? null,
        error: null,
      }),
      insert: (row: Row) => {
        const stored = { ...row };
        if (table === "policies") {
          mockSequence += 1;
          Object.assign(stored, { id: `policy-${mockSequence}`, created_at: "2026-11-06T09:00:00.000Z" });
        }
        mockTables[table].push(stored);
        const result = { data: stored, error: null };
        return Object.assign(Promise.resolve({ error: null }), {
          select: () => ({ single: async () => result }),
        });
      },
    };
    return builder;
  }
  return {
    supabaseAdmin: {
      from: (table: string) => query(table),
      storage: {
        from: (bucket: string) => ({
          upload: async (path: string) => {
            mockStorage.uploads.push({ bucket, path });
            return { data: { path }, error: null };
          },
          remove: async (paths: string[]) => {
            mockStorage.removed.push(...paths);
            return { data: null, error: null };
          },
        }),
      },
    },
  };
});

import { POST as createPolicy } from "@/app/api/policies/route";
import { POST as uploadDocument } from "@/app/api/policies/[policyId]/documents/upload/route";

const ADMIN_A = { id: "admin-a", company_id: "company-a", role: "admin" };
const SUPER_A = { id: "super-a", company_id: "company-a", role: "super_admin" };
const EMPLOYEE_A = { id: "employee-a", company_id: "company-a", role: "employee" };
const ADMIN_B = { id: "admin-b", company_id: "company-b", role: "admin" };

let ipCounter = 0;
const headers = () => {
  ipCounter += 1;
  return { origin: "https://example.com", host: "example.com", "x-forwarded-for": `198.51.100.${ipCounter % 250}` };
};

async function createAs(profile: Profile, body: unknown) {
  mockProfile.current = profile;
  const response = await createPolicy(new NextRequest("https://example.com/api/policies", {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

async function uploadAs(profile: Profile, policyId: string, fileName = "handbook.pdf") {
  mockProfile.current = profile;
  const formData = new FormData();
  formData.set("file", new File(["%PDF-1.7 policy text"], fileName, { type: "application/pdf" }));
  const response = await uploadDocument(
    new NextRequest(`https://example.com/api/policies/${policyId}/documents/upload`, { method: "POST", headers: headers(), body: formData }),
    { params: Promise.resolve({ policyId }) },
  );
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  for (const table of Object.keys(mockTables)) mockTables[table].length = 0;
  mockStorage.uploads.length = 0;
  mockStorage.removed.length = 0;
  mockReportServerError.mockReset();
  mockExtract.mockReset().mockResolvedValue({ text: "extracted" });
  mockCreateJob.mockReset().mockResolvedValue({ jobId: "job-1" });
});

describe("create a policy, then upload its document", () => {
  it("lets company A upload to the policy it just created, through the unchanged upload route", async () => {
    const created = await createAs(ADMIN_A, { title: "Fire Safety" });
    expect(created.status).toBe(201);
    const policyId = created.body.policy.id as string;
    expect(mockTables.policies).toEqual([expect.objectContaining({ id: policyId, company_id: "company-a", created_by: "admin-a", status: "draft" })]);

    const upload = await uploadAs(ADMIN_A, policyId);

    expect(upload.status).toBe(201);
    expect(upload.body).toMatchObject({ success: true, jobId: "job-1", extractionStatus: "ready" });

    // Canonical Storage path {companyId}/{policyId}/{sanitized file name}.
    const canonicalPath = `company-a/${policyId}/handbook.pdf`;
    expect(mockStorage.uploads).toEqual([{ bucket: "policy-documents", path: canonicalPath }]);
    expect(mockTables.policy_documents).toEqual([expect.objectContaining({
      id: upload.body.documentId, policy_id: policyId, company_id: "company-a", storage_path: canonicalPath, processing_status: "queued",
    })]);

    // Extraction and the held job behave exactly as before.
    expect(mockExtract).toHaveBeenCalledWith({ policyDocumentId: upload.body.documentId, storagePath: canonicalPath, fileType: "application/pdf", fileBytes: expect.any(Uint8Array) });
    expect(mockCreateJob).toHaveBeenCalledWith({
      companyId: "company-a", policyId, policyDocumentId: upload.body.documentId, createdBy: "admin-a", requestGeneration: false,
    });
  });

  it("lets another admin of the same company, including a super admin, upload to it", async () => {
    const { body } = await createAs(ADMIN_A, { title: "Hot Work" });
    expect((await uploadAs(SUPER_A, body.policy.id)).status).toBe(201);
    expect(mockCreateJob).toHaveBeenCalledWith(expect.objectContaining({ companyId: "company-a", createdBy: "super-a" }));
  });

  it("refuses company B's admin with the existing not-found response, before Storage, extraction or job creation", async () => {
    const { body } = await createAs(ADMIN_A, { title: "Fire Safety" });

    const upload = await uploadAs(ADMIN_B, body.policy.id);

    expect(upload.status).toBe(404);
    expect(mockStorage.uploads).toHaveLength(0);
    expect(mockTables.policy_documents).toHaveLength(0);
    expect(mockExtract).not.toHaveBeenCalled();
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("isolates both directions: each company can only use its own new policy", async () => {
    const policyA = (await createAs(ADMIN_A, { title: "A" })).body.policy.id as string;
    const policyB = (await createAs(ADMIN_B, { title: "B" })).body.policy.id as string;
    expect(mockTables.policies.map((row) => [row.id, row.company_id])).toEqual([[policyA, "company-a"], [policyB, "company-b"]]);

    expect((await uploadAs(ADMIN_A, policyB)).status).toBe(404);
    expect((await uploadAs(ADMIN_B, policyA)).status).toBe(404);
    expect((await uploadAs(ADMIN_B, policyB)).status).toBe(201);
    expect(mockStorage.uploads.map((upload) => upload.path)).toEqual([`company-b/${policyB}/handbook.pdf`]);
  });

  it("cannot be steered into another company by the create request body", async () => {
    const attempt = await createAs(ADMIN_A, { title: "Planted", company_id: "company-b" });

    expect(attempt.status).toBe(400);
    expect(mockTables.policies).toHaveLength(0);
  });

  it("does not let an employee create a policy or upload to their company's policy", async () => {
    expect((await createAs(EMPLOYEE_A, { title: "T" })).status).toBe(403);
    const { body } = await createAs(ADMIN_A, { title: "Fire Safety" });
    expect((await uploadAs(EMPLOYEE_A, body.policy.id)).status).toBe(403);
    expect(mockStorage.uploads).toHaveLength(0);
  });

  it("creates no held job when extraction of the new policy's document fails", async () => {
    const { body } = await createAs(ADMIN_A, { title: "Fire Safety" });
    mockExtract.mockRejectedValueOnce(new Error("extraction failed"));

    const upload = await uploadAs(ADMIN_A, body.policy.id);

    expect(upload.status).toBe(201);
    expect(upload.body.extractionStatus).toBe("failed");
    expect(upload.body.jobId).toBeNull();
    expect(mockCreateJob).not.toHaveBeenCalled();
  });

  it("records a Policy Created audit entry per created policy, with IDs only", async () => {
    const { body } = await createAs(ADMIN_A, { title: "CONFIDENTIAL", description: "CONFIDENTIAL" });
    expect(mockTables.audit_logs).toEqual([expect.objectContaining({
      company_id: "company-a", user_id: "admin-a", action: "Policy Created", entity_type: "policy", entity_id: body.policy.id,
    })]);
    expect(JSON.stringify(mockTables.audit_logs)).not.toMatch(/CONFIDENTIAL/);
  });
});
