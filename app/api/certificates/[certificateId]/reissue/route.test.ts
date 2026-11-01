import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import {
  CertificateOperationInProgressError,
  CertificateReissueError,
  issueCertificate,
  reissueCertificate,
  revokeCertificate,
  type CertificateReissueErrorCode,
} from "@/services/certificates/certificate.service";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";
import { maxDuration, POST } from "./route";

jest.mock("@/lib/security/api-security", () => {
  const actual = jest.requireActual("@/lib/security/api-security") as Record<string, unknown>;
  return {
    ...actual,
    enforceRateLimit: jest.fn(() => null),
    enforceSameOriginForMutations: jest.fn(() => null),
    requireAuthenticatedRole: jest.fn(),
    reportUnexpectedApiError: jest.fn(),
  };
});

jest.mock("@/services/certificates/certificate.service", () => {
  const actual = jest.requireActual("@/services/certificates/certificate.service") as Record<string, unknown>;
  return {
    ...actual,
    reissueCertificate: jest.fn(),
    issueCertificate: jest.fn(),
    revokeCertificate: jest.fn(),
  };
});

const CERTIFICATE_ID = "44444444-4444-4444-8444-444444444444";
const REPLACEMENT_ID = "66666666-6666-4666-8666-666666666666";
const ADMIN_PROFILE = { id: "55555555-5555-4555-8555-555555555555", company_id: "company-a", role: "admin" };

const reissueMock = reissueCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const issueMock = issueCertificate as unknown as jest.Mock;
const revokeMock = revokeCertificate as unknown as jest.Mock;
const authMock = requireAuthenticatedRole as unknown as jest.Mock<() => Promise<unknown>>;
const sameOriginMock = enforceSameOriginForMutations as unknown as jest.Mock<() => Response | null>;
const rateLimitMock = enforceRateLimit as unknown as jest.Mock<() => Response | null>;
const reportMock = reportUnexpectedApiError as unknown as jest.Mock;

function makeRequest(body: unknown, raw = false) {
  return new NextRequest(`https://example.com/api/certificates/${CERTIFICATE_ID}/reissue`, {
    method: "POST",
    headers: {
      origin: "https://example.com",
      host: "example.com",
      "x-forwarded-for": "203.0.113.15",
      "content-type": "application/json",
    },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function call(body: unknown = { reasonCode: "name_correction" }, certificateId = CERTIFICATE_ID, raw = false) {
  return POST(makeRequest(body, raw), { params: Promise.resolve({ certificateId }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  authMock.mockResolvedValue({ profile: ADMIN_PROFILE, response: null });
  sameOriginMock.mockReturnValue(null);
  rateLimitMock.mockReturnValue(null);
});

describe("certificate reissue route", () => {
  it("1/2/13/14: reissues with the authenticated admin's ID and returns the replacement, superseded ID and warnings", async () => {
    const replacement = { id: REPLACEMENT_ID, status: "issued", certificate_number: "SXP-2025-ABCDEF12" };
    reissueMock.mockResolvedValueOnce({
      certificate: replacement,
      supersededCertificateId: CERTIFICATE_ID,
      auditWarnings: ["generation_started_audit_missing"],
    });

    const response = await call({ reasonCode: "details_correction" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      certificate: replacement,
      supersededCertificateId: CERTIFICATE_ID,
      auditWarnings: ["generation_started_audit_missing"],
    });
    expect(reissueMock).toHaveBeenCalledTimes(1);
    expect(reissueMock.mock.calls[0]).toEqual([CERTIFICATE_ID, ADMIN_PROFILE.id, "details_correction"]);
  });

  it("3: rejects a malformed certificate ID with the existing not-found contract before calling the service", async () => {
    const response = await call({ reasonCode: "other" }, "not-a-valid-id");

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(reissueMock).not.toHaveBeenCalled();
  });

  it.each([
    ["4: malformed JSON", "{not json", true, "Request body must be valid JSON."],
    ["an empty body", "", true, "Request body must be valid JSON."],
    ["5: an array body", [{ reasonCode: "other" }], false, "Request body must be a JSON object."],
    ["a JSON null body", null, false, "Request body must be a JSON object."],
    ["a JSON string body", "other", false, "Request body must be a JSON object."],
    ["6: a missing reason code", {}, false, "Only a reasonCode may be supplied."],
    ["7: an invalid reason code", { reasonCode: "recertification" }, false, "A valid reissue reason code is required."],
    ["a non-string reason code", { reasonCode: 1 }, false, "A valid reissue reason code is required."],
    ["8: a free-text reason", { reason: "Name was misspelled" }, false, "Only a reasonCode may be supplied."],
    ["8: a free-text reason alongside a code", { reasonCode: "other", reason: "Name was misspelled" }, false, "Only a reasonCode may be supplied."],
    ["9: a client-supplied admin actor ID", { reasonCode: "other", adminActorId: "attacker" }, false, "Only a reasonCode may be supplied."],
    ["client-supplied trusted fields", { reasonCode: "other", companyId: "x", issued_at: "2020-01-01" }, false, "Only a reasonCode may be supplied."],
  ])("rejects %s with 400 and does not call the service", async (_label, body, raw, message) => {
    const response = await call(body, CERTIFICATE_ID, raw);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, outcome: "invalid_request", error: message });
    expect(reissueMock).not.toHaveBeenCalled();
  });

  it.each([
    ["10: an unauthenticated request", 401, "Unauthorized."],
    ["11: an employee", 403, "Forbidden."],
    ["12: an admin without a company", 403, "Forbidden."],
  ])("returns the auth guard response for %s", async (_label, status, message) => {
    authMock.mockResolvedValueOnce({ profile: null, response: Response.json({ error: message }, { status }) });

    const response = await call();

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: message });
    expect(reissueMock).not.toHaveBeenCalled();
    expect(authMock).toHaveBeenCalledWith(["admin", "super_admin"]);
  });

  it("15: returns the same-origin rejection without authenticating or calling the service", async () => {
    sameOriginMock.mockReturnValueOnce(Response.json({ error: "Forbidden." }, { status: 403 }));

    const response = await call();

    expect(response.status).toBe(403);
    expect(authMock).not.toHaveBeenCalled();
    expect(reissueMock).not.toHaveBeenCalled();
  });

  it("16: returns the rate-limit rejection with the existing reissue limits", async () => {
    rateLimitMock.mockReturnValueOnce(Response.json({ error: "Too many requests." }, { status: 429 }));

    const response = await call();

    expect(response.status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ key: "certificate-reissue", maxRequests: 10, windowMs: 60_000 }));
    expect(reissueMock).not.toHaveBeenCalled();
  });

  // Typed as a complete record so a new service error code fails type-checking until mapped here.
  const expectedStatus: Record<CertificateReissueErrorCode, number> = {
    invalid_reason: 400,
    forbidden: 403,
    not_found: 404,
    not_reissuable: 409,
    expired: 409,
    evidence_incomplete: 409,
    conflicting_certificate: 409,
    config_error: 500,
    lookup_failed: 500,
    evidence_unverifiable: 500,
    cleanup_audit_failed: 500,
    replacement_not_issued: 500,
    replacement_outcome_unknown: 500,
    replacement_issued_audit_incomplete: 500,
    replacement_issued_original_not_revoked: 500,
    replacement_issued_original_state_unknown: 500,
    completed_with_audit_gap: 500,
  };

  it.each(Object.entries(expectedStatus))("17: maps %s to HTTP %i with its fixed message and outcome code", async (code, status) => {
    const serviceError = new CertificateReissueError(code as CertificateReissueErrorCode);
    reissueMock.mockRejectedValueOnce(serviceError);

    const response = await call();

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ ok: false, outcome: code, error: serviceError.message });
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("includes replacement and original IDs for partial outcomes", async () => {
    reissueMock.mockRejectedValueOnce(new CertificateReissueError("replacement_issued_original_not_revoked", {
      replacementCertificateId: REPLACEMENT_ID,
      originalCertificateId: CERTIFICATE_ID,
    }));

    const response = await call();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      outcome: "replacement_issued_original_not_revoked",
      error: "The replacement certificate was issued, but the original could not be revoked and remains valid. Manual administrator action is required.",
      replacementCertificateId: REPLACEMENT_ID,
      originalCertificateId: CERTIFICATE_ID,
    });
  });

  it("includes the failed check names for incomplete evidence", async () => {
    reissueMock.mockRejectedValueOnce(new CertificateReissueError("evidence_incomplete", {
      originalCertificateId: CERTIFICATE_ID,
      failedChecks: ["participant", "stored_pdf"],
    }));

    const response = await call();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(expect.objectContaining({
      outcome: "evidence_incomplete",
      failedChecks: ["participant", "stored_pdf"],
    }));
  });

  it("18: maps lock contention to 409", async () => {
    reissueMock.mockRejectedValueOnce(new CertificateOperationInProgressError());

    const response = await call();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      outcome: "operation_in_progress",
      error: "A certificate operation for this employee and campaign is already in progress.",
    });
  });

  it("19/20: returns a generic 500 for an unexpected error without exposing its details", async () => {
    const unexpected = new Error(`permission denied for table cron_job_locks ${CERTIFICATE_ID} 0xDEADBEEF`);
    reissueMock.mockRejectedValueOnce(unexpected);

    const response = await call();

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "Certificate reissue failed." });
    expect(text).not.toContain("DEADBEEF");
    expect(text).not.toContain("cron_job_locks");
    expect(reportMock).toHaveBeenCalledWith(unexpected, "reissue_certificate");
  });

  it("does not expose a raw cause attached to a typed service error", async () => {
    reissueMock.mockRejectedValueOnce(new CertificateReissueError("lookup_failed", {}, new Error("relation certificates 0xDEADBEEF")));

    const response = await call();

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("DEADBEEF");
  });

  it("21: limits the route to 60 seconds, inside the 120-second lock rule", () => {
    expect(maxDuration).toBe(60);
  });

  it("22: never calls the issue or revoke services directly", async () => {
    reissueMock.mockResolvedValueOnce({ certificate: { id: REPLACEMENT_ID }, supersededCertificateId: CERTIFICATE_ID, auditWarnings: [] });

    await call();
    reissueMock.mockRejectedValueOnce(new CertificateReissueError("replacement_not_issued"));
    await call();

    expect(issueMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
  });
});
