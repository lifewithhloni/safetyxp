import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import {
  CertificateRevocationError,
  REVOCATION_REASON_CODES,
  issueCertificate,
  reissueCertificate,
  revokeCertificate,
  type CertificateRevocationErrorCode,
} from "@/services/certificates/certificate.service";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";
import { reportServerError } from "@/lib/security/sentry-server";
import { maxDuration, POST } from "./route";

jest.mock("@/lib/security/api-security", () => {
  const actual = jest.requireActual("@/lib/security/api-security") as Record<string, unknown>;
  return {
    ...actual,
    enforceRateLimit: jest.fn(() => null),
    enforceSameOriginForMutations: jest.fn(() => null),
    requireAuthenticatedRole: jest.fn(),
  };
});

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

jest.mock("@/services/certificates/certificate.service", () => {
  const actual = jest.requireActual("@/services/certificates/certificate.service") as Record<string, unknown>;
  return {
    ...actual,
    revokeCertificate: jest.fn(),
    reissueCertificate: jest.fn(),
    issueCertificate: jest.fn(),
  };
});

const CERTIFICATE_ID = "44444444-4444-4444-8444-444444444444";
const ADMIN_PROFILE = { id: "55555555-5555-4555-8555-555555555555", company_id: "company-a", role: "admin" };
const SUPER_ADMIN_PROFILE = { id: "77777777-7777-4777-8777-777777777777", company_id: "company-a", role: "super_admin" };

const revokeMock = revokeCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const reissueMock = reissueCertificate as unknown as jest.Mock;
const issueMock = issueCertificate as unknown as jest.Mock;
const authMock = requireAuthenticatedRole as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const sameOriginMock = enforceSameOriginForMutations as unknown as jest.Mock<() => Response | null>;
const rateLimitMock = enforceRateLimit as unknown as jest.Mock<(...args: unknown[]) => Response | null>;
const sentryMock = reportServerError as unknown as jest.Mock;

function makeRequest(body: unknown, raw = false) {
  return new NextRequest(`https://example.com/api/certificates/${CERTIFICATE_ID}/revoke`, {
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

function call(body: unknown = { reasonCode: "issued_in_error" }, certificateId = CERTIFICATE_ID, raw = false) {
  return POST(makeRequest(body, raw), { params: Promise.resolve({ certificateId }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  authMock.mockResolvedValue({ profile: ADMIN_PROFILE, response: null });
  sameOriginMock.mockReturnValue(null);
  rateLimitMock.mockReturnValue(null);
});

describe("certificate revoke route", () => {
  it("revokes with the authenticated admin's ID and returns the revoked certificate", async () => {
    const certificate = { id: CERTIFICATE_ID, status: "revoked", certificate_number: "SXP-2025-ABCDEF12" };
    revokeMock.mockResolvedValueOnce(certificate);

    const response = await call({ reasonCode: "requirements_not_met" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, certificate });
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock.mock.calls[0]).toEqual([CERTIFICATE_ID, ADMIN_PROFILE.id, "requirements_not_met"]);
    expect(sentryMock).not.toHaveBeenCalled();
  });

  it("revokes for a super admin using the super admin's own ID", async () => {
    authMock.mockResolvedValueOnce({ profile: SUPER_ADMIN_PROFILE, response: null });
    revokeMock.mockResolvedValueOnce({ id: CERTIFICATE_ID, status: "revoked" });

    const response = await call();

    expect(response.status).toBe(200);
    expect(revokeMock.mock.calls[0]).toEqual([CERTIFICATE_ID, SUPER_ADMIN_PROFILE.id, "issued_in_error"]);
  });

  it.each(REVOCATION_REASON_CODES.map((code) => [code]))("accepts the approved reason code %s", async (code) => {
    revokeMock.mockResolvedValueOnce({ id: CERTIFICATE_ID, status: "revoked" });

    const response = await call({ reasonCode: code });

    expect(response.status).toBe(200);
    expect(revokeMock.mock.calls[0]).toEqual([CERTIFICATE_ID, ADMIN_PROFILE.id, code]);
  });

  it.each([
    ["a malformed ID", "not-a-valid-id"],
    ["a UUID with a suffix", `${CERTIFICATE_ID}x`],
    ["an empty ID", ""],
  ])("rejects %s with the existing not-found contract before reading the body or calling the service", async (_label, id) => {
    const response = await call({ reasonCode: "other" }, id);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(revokeMock).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed JSON", "{not json", true, "Request body must be valid JSON."],
    ["a missing body", "", true, "Request body must be valid JSON."],
    ["an array body", [{ reasonCode: "other" }], false, "Request body must be a JSON object."],
    ["a JSON null body", null, false, "Request body must be a JSON object."],
    ["a JSON string body", "other", false, "Request body must be a JSON object."],
    ["an empty object", {}, false, "Only a reasonCode may be supplied."],
    ["a free-text reason", { reason: "Policy violation" }, false, "Only a reasonCode may be supplied."],
    ["a free-text reason alongside a code", { reasonCode: "other", reason: "Policy violation" }, false, "Only a reasonCode may be supplied."],
    ["a client-supplied admin actor ID", { reasonCode: "other", adminActorId: "attacker" }, false, "Only a reasonCode may be supplied."],
    ["client-supplied trusted fields", { reasonCode: "other", companyId: "x", status: "revoked" }, false, "Only a reasonCode may be supplied."],
    ["an unsupported reason code", { reasonCode: "fraud" }, false, "A valid revocation reason code is required."],
    ["a reissue reason code", { reasonCode: "name_correction" }, false, "A valid revocation reason code is required."],
    ["free text in the reason code", { reasonCode: "Employee falsified records" }, false, "A valid revocation reason code is required."],
    ["a differently cased reason code", { reasonCode: "OTHER" }, false, "A valid revocation reason code is required."],
    ["a non-string reason code", { reasonCode: 1 }, false, "A valid revocation reason code is required."],
    ["a null reason code", { reasonCode: null }, false, "A valid revocation reason code is required."],
  ])("rejects %s with 400 and does not call the service", async (_label, body, raw, message) => {
    const response = await call(body, CERTIFICATE_ID, raw);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ ok: false, outcome: "invalid_request", error: message });
    expect(revokeMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an unauthenticated request", 401, "Unauthorized."],
    ["an employee", 403, "Forbidden."],
    ["an admin without a company", 403, "Forbidden."],
  ])("returns the auth guard response for %s", async (_label, status, message) => {
    authMock.mockResolvedValueOnce({ profile: null, response: Response.json({ error: message }, { status }) });

    const response = await call();

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: message });
    expect(revokeMock).not.toHaveBeenCalled();
    expect(authMock).toHaveBeenCalledWith(["admin", "super_admin"]);
  });

  it("returns 401 when the auth guard yields neither a profile nor a response", async () => {
    authMock.mockResolvedValueOnce({ profile: null, response: null });

    const response = await call();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized." });
    expect(revokeMock).not.toHaveBeenCalled();
  });

  it("returns the same-origin rejection without authenticating or calling the service", async () => {
    sameOriginMock.mockReturnValueOnce(Response.json({ error: "Forbidden." }, { status: 403 }));

    const response = await call();

    expect(response.status).toBe(403);
    expect(authMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
  });

  it("returns the rate-limit rejection with the existing revoke limits", async () => {
    rateLimitMock.mockReturnValueOnce(Response.json({ error: "Too many requests." }, { status: 429 }));

    const response = await call();

    expect(response.status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ key: "certificate-revoke", maxRequests: 10, windowMs: 60_000 }));
    expect(authMock).not.toHaveBeenCalled();
    expect(revokeMock).not.toHaveBeenCalled();
  });

  // Typed as a complete record so a new service error code fails type-checking until mapped here.
  const expectedStatus: Record<CertificateRevocationErrorCode, number> = {
    invalid_reason_code: 400,
    forbidden: 403,
    not_found: 404,
    already_revoked: 409,
    not_revocable: 409,
    operation_in_progress: 409,
    audit_unavailable: 503,
    lookup_failed: 500,
    revocation_failed: 500,
    revocation_state_unknown: 500,
    revoked_audit_incomplete: 500,
  };

  it.each(Object.entries(expectedStatus))("maps %s to HTTP %i with its fixed message and outcome code", async (code, status) => {
    const serviceError = new CertificateRevocationError(code as CertificateRevocationErrorCode);
    revokeMock.mockRejectedValueOnce(serviceError);

    const response = await call();

    expect(response.status).toBe(status);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual(expect.objectContaining({ ok: false, outcome: code, error: serviceError.message }));
    expect(body.ok).not.toBe(true);
    expect(sentryMock).not.toHaveBeenCalled();
  });

  it("reports a revoked certificate with an incomplete final audit as a partial outcome, never as success", async () => {
    revokeMock.mockRejectedValueOnce(new CertificateRevocationError("revoked_audit_incomplete", { certificateId: CERTIFICATE_ID }));

    const response = await call();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      outcome: "revoked_audit_incomplete",
      error: "The certificate was revoked, but its revocation audit record could not be written.",
      revoked: true,
      certificateId: CERTIFICATE_ID,
    });
  });

  it.each([["revocation_failed"], ["revocation_state_unknown"]])(
    "includes the certificate ID for %s without claiming the certificate was revoked",
    async (code) => {
      revokeMock.mockRejectedValueOnce(
        new CertificateRevocationError(code as CertificateRevocationErrorCode, { certificateId: CERTIFICATE_ID })
      );

      const response = await call();

      expect(response.status).toBe(500);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.certificateId).toBe(CERTIFICATE_ID);
      expect(body).not.toHaveProperty("revoked");
    }
  );

  it("returns a generic 500 for an unexpected error and reports it with identifier-free tags", async () => {
    const unexpected = new Error(`permission denied for table cron_job_locks ${CERTIFICATE_ID} token=secret 0xDEADBEEF`);
    revokeMock.mockRejectedValueOnce(unexpected);

    const response = await call();

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "Certificate revocation failed." });
    for (const fragment of ["DEADBEEF", "cron_job_locks", "token=secret", CERTIFICATE_ID]) {
      expect(text).not.toContain(fragment);
    }
    expect(sentryMock).toHaveBeenCalledTimes(1);
    const [reported, tags] = sentryMock.mock.calls[0];
    expect(reported).toBe(unexpected);
    expect(tags).toEqual({ component: "api", operation: "revoke_certificate", runtime: "nodejs" });
    for (const identifier of [CERTIFICATE_ID, ADMIN_PROFILE.id, ADMIN_PROFILE.company_id]) {
      expect(JSON.stringify(tags)).not.toContain(identifier);
    }
  });

  it("does not expose a raw cause attached to a typed service error", async () => {
    revokeMock.mockRejectedValueOnce(new CertificateRevocationError("lookup_failed", {}, new Error("relation certificates 0xDEADBEEF")));

    const response = await call();

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("DEADBEEF");
  });

  it("limits the route to 60 seconds, inside the 120-second lock rule", () => {
    expect(maxDuration).toBe(60);
  });

  it("never calls the issue or reissue services", async () => {
    revokeMock.mockResolvedValueOnce({ id: CERTIFICATE_ID, status: "revoked" });
    await call();
    revokeMock.mockRejectedValueOnce(new CertificateRevocationError("not_revocable"));
    await call();

    expect(issueMock).not.toHaveBeenCalled();
    expect(reissueMock).not.toHaveBeenCalled();
  });
});
