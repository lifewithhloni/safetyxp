// Tests for the shared certificate generation pipeline, including the verified failure
// handling enabled by removeUploadedPdfOnFailure. The certificate row is modelled as a
// small state machine so conditional updates and ambiguous commits behave like Postgres.
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { generateCertificatePdf } from "./certificate-generation.service";
import { removeCertificateObject, storeCertificate } from "./certificate-storage.service";
import * as certificateIndex from "./index";
import {
  CertificateGenerationFailedError,
  CertificateGenerationOutcomeUnknownError,
  generateAndPersistCertificate,
  issueCertificate,
} from "./certificate.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(),
  getCurrentProfile: jest.fn(),
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

jest.mock("@/services/notifications/event.service", () => ({
  dispatchNotificationEvent: jest.fn(),
}));

// issueCertificate holds the shared issuance lock; lock behaviour is covered in
// certificate-issuance-lock.test.ts, so here the lock is always granted and released.
jest.mock("@/services/automation/scheduler.service", () => ({
  CRON_JOB_LOCK_TTL_MS: 5 * 60 * 1000,
  acquireCronLock: jest.fn(async () => ({ acquired: true })),
  releaseCronLock: jest.fn(async () => true),
}));

jest.mock("./certificate-storage.service", () => {
  const actual = jest.requireActual("./certificate-storage.service") as Record<string, unknown>;
  return { ...actual, storeCertificate: jest.fn(), removeCertificateObject: jest.fn() };
});

jest.mock("./certificate-generation.service", () => {
  const actual = jest.requireActual("./certificate-generation.service") as Record<string, unknown>;
  return { ...actual, generateCertificatePdf: jest.fn() };
});

type Row = Record<string, unknown>;
type DbError = { message: string; code: string };
type Call = {
  table: string;
  op: "select" | "insert" | "update";
  payload?: Row;
  filters: Array<[string, string, unknown]>;
  terminal: "await" | "single" | "maybeSingle";
};
// "error": the statement fails and nothing is written.
// "commit_then_error": the statement commits but the client receives an error (ambiguous).
// "throw": the client call rejects and nothing is written.
type Fault = "error" | "commit_then_error" | "throw";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "55555555-5555-4555-8555-555555555555";
const PDF_BYTES = new Uint8Array([37, 80, 68, 70]);
const RAW_ERROR = "relation certificates: internal detail 0xDEADBEEF";
const ALLOWED_SENTRY_KEYS = new Set([
  "component", "operation", "failure_scope", "job_name", "channel", "provider", "file_type",
  "outcome", "error_code", "attempt", "runtime", "job_id", "attempt_id",
]);

let calls: Call[];
let certificateRow: Row | null;
let faults: {
  insert?: DbError;
  finalize?: Fault;
  markFailed?: Fault;
  reread?: "error" | "throw";
  failedAudits?: string[];
};
let eligibilityRows: { campaign: Row | null; participant: Row | null };

function toResult(call: Call, rows: Row[], error?: DbError) {
  if (error) return { data: null, error };
  if (call.terminal === "await") return { data: rows, error: null };
  if (call.terminal === "maybeSingle") {
    if (rows.length === 0) return { data: null, error: null };
    if (rows.length === 1) return { data: rows[0], error: null };
  } else if (rows.length === 1) {
    return { data: rows[0], error: null };
  }
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

function matches(row: Row, filters: Call["filters"]) {
  return filters.every(([, column, value]) => row[column] === value);
}

function applyCertificateUpdate(call: Call) {
  const payload = call.payload as Row;
  const fault = payload.status === "issued" ? faults.finalize : faults.markFailed;
  if (fault === "throw") throw new Error("network reset");
  if (fault === "error") return toResult(call, [], { code: "57014", message: RAW_ERROR });

  const changed: Row[] = [];
  if (certificateRow && matches(certificateRow, call.filters)) {
    certificateRow = { ...certificateRow, ...payload };
    changed.push({ ...certificateRow });
  }
  if (fault === "commit_then_error") return toResult(call, [], { code: "57014", message: RAW_ERROR });
  return toResult(call, changed);
}

function respond(call: Call) {
  const { table, op, payload } = call;
  if (table === "certificates" && op === "insert") {
    if (faults.insert) return toResult(call, [], faults.insert);
    certificateRow = { ...(payload as Row), created_at: new Date().toISOString() };
    return toResult(call, [{ ...certificateRow }]);
  }
  if (table === "certificates" && op === "update") return applyCertificateUpdate(call);
  if (table === "certificates" && op === "select") {
    if (call.terminal === "maybeSingle" && call.filters.some(([, column]) => column === "status")) {
      return toResult(call, []); // issueCertificate duplicate lookup
    }
    if (faults.reread === "throw") throw new Error("network reset");
    if (faults.reread === "error") return toResult(call, [], { code: "57014", message: RAW_ERROR });
    return toResult(call, certificateRow ? [{ ...certificateRow }] : []);
  }
  if (table === "audit_logs" && op === "insert") {
    const failed = faults.failedAudits?.includes(String(payload?.action));
    return toResult(call, [], failed ? { code: "42501", message: RAW_ERROR } : undefined);
  }
  if (table === "profiles") return toResult(call, [{ first_name: "Thandi", last_name: "Mokoena" }]);
  if (table === "companies") return toResult(call, [{ name: "Example Co" }]);
  if (table === "campaigns") return toResult(call, eligibilityRows.campaign ? [eligibilityRows.campaign] : []);
  if (table === "campaign_participants") return toResult(call, eligibilityRows.participant ? [eligibilityRows.participant] : []);
  if (table === "daily_missions" || table === "mission_progress") return toResult(call, []);
  throw new Error(`Unexpected ${op} on ${table}`);
}

function createBuilder(table: string) {
  const call: Call = { table, op: "select", filters: [], terminal: "await" };
  const settle = () => {
    calls.push(call);
    try {
      return Promise.resolve(respond(call));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const builder = {
    select: () => builder,
    insert: (payload: Row) => {
      call.op = "insert";
      call.payload = payload;
      return builder;
    },
    update: (payload: Row) => {
      call.op = "update";
      call.payload = payload;
      return builder;
    },
    eq: (column: string, value: unknown) => {
      call.filters.push(["eq", column, value]);
      return builder;
    },
    in: (column: string, values: unknown) => {
      call.filters.push(["in", column, values]);
      return builder;
    },
    single: () => {
      call.terminal = "single";
      return settle();
    },
    maybeSingle: () => {
      call.terminal = "maybeSingle";
      return settle();
    },
    then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      settle().then(onFulfilled, onRejected),
  };
  return builder;
}

function callsFor(table: string, op: Call["op"]) {
  return calls.filter((call) => call.table === table && call.op === op);
}

function auditPayloads() {
  return callsFor("audit_logs", "insert").map((call) => call.payload as Row);
}

function auditActions() {
  return auditPayloads().map((payload) => payload.action);
}

function expectedPath() {
  return `company/${COMPANY_ID}/certificates/${certificateRow?.id}.pdf`;
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    companyId: COMPANY_ID,
    employeeId: EMPLOYEE_ID,
    campaignId: CAMPAIGN_ID,
    campaignName: "Fire Safety",
    issuedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    auditActorId: ACTOR_ID,
    ...overrides,
  };
}

function safeInput(overrides: Record<string, unknown> = {}) {
  return baseInput({ removeUploadedPdfOnFailure: true, ...overrides });
}

async function captureError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject.");
}

const pdfMock = generateCertificatePdf as unknown as jest.Mock<(...args: unknown[]) => Promise<Uint8Array>>;
const storeMock = storeCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<{ storagePath: string }>>;
const removeMock = removeCertificateObject as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const sentryMock = reportServerError as unknown as jest.Mock;

const originalSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;

beforeEach(() => {
  jest.clearAllMocks();
  calls = [];
  certificateRow = null;
  faults = {};
  eligibilityRows = { campaign: null, participant: null };
  delete process.env.NEXT_PUBLIC_SITE_URL;
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => createBuilder(table as string));
  pdfMock.mockResolvedValue(PDF_BYTES);
  storeMock.mockImplementation(async (id: unknown, companyId: unknown) => ({
    storagePath: `company/${companyId}/certificates/${id}.pdf`,
  }));
  removeMock.mockResolvedValue({ ok: true });
});

afterEach(() => {
  if (originalSiteUrl === undefined) {
    delete process.env.NEXT_PUBLIC_SITE_URL;
  } else {
    process.env.NEXT_PUBLIC_SITE_URL = originalSiteUrl;
  }
});

describe("default behaviour (optional settings omitted)", () => {
  it("1/16: issues with an unconditional final update, name lookups and the localhost URL fallback", async () => {
    const result = await generateAndPersistCertificate(baseInput());

    expect(result).toEqual({
      certificate: expect.objectContaining({ status: "issued", storage_path: expectedPath() }),
      audit: { started: true, completed: true },
    });
    const finalize = callsFor("certificates", "update")[0];
    expect(finalize.filters).toEqual([["eq", "id", certificateRow?.id]]);
    expect(callsFor("profiles", "select")).toHaveLength(1);
    expect(callsFor("companies", "select")).toHaveLength(1);
    expect(pdfMock).toHaveBeenCalledWith(expect.objectContaining({
      employeeName: "Thandi Mokoena",
      companyName: "Example Co",
      verificationUrl: `http://localhost:3000/verify/${certificateRow?.verification_code}`,
    }));
  });

  it.each([
    ["omitted", {}],
    ["explicitly false", { removeUploadedPdfOnFailure: false }],
  ])("16: a failure with the setting %s keeps the original unconditional failure handling", async (_label, overrides) => {
    storeMock.mockRejectedValueOnce(new Error(RAW_ERROR));

    const error = await captureError(generateAndPersistCertificate(baseInput(overrides)));

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CertificateGenerationFailedError);
    expect((error as Error).message).toBe(RAW_ERROR);
    const updates = callsFor("certificates", "update");
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toEqual(expect.objectContaining({ status: "failed" }));
    expect(updates[0].filters).toEqual([["eq", "id", certificateRow?.id]]);
    expect(callsFor("certificates", "select")).toHaveLength(0);
    expect(removeMock).not.toHaveBeenCalled();
    expect(sentryMock).not.toHaveBeenCalled();
    expect(auditPayloads()[1]).toEqual(expect.objectContaining({
      action: "Certificate Generation Failed",
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID, error: RAW_ERROR },
    }));
  });
});

describe("verified failure handling", () => {
  it("3: makes the final transition conditional on status generating", async () => {
    const result = await generateAndPersistCertificate(safeInput());

    expect(result.certificate.status).toBe("issued");
    expect(callsFor("certificates", "update")[0].filters).toEqual([
      ["eq", "id", certificateRow?.id],
      ["eq", "status", "generating"],
    ]);
  });

  it("4: on PDF failure confirms the row failed, uploads nothing and removes nothing", async () => {
    pdfMock.mockRejectedValueOnce(new Error(RAW_ERROR));

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationFailedError);
    expect(error).toMatchObject({ certificateId: certificateRow?.id, stage: "pdf", pdfCleanup: "not_uploaded" });
    expect((error as Error & { cause?: unknown }).cause).toEqual(new Error(RAW_ERROR));
    expect(certificateRow?.status).toBe("failed");
    const mark = callsFor("certificates", "update")[0];
    expect(mark.payload).toEqual(expect.objectContaining({ status: "failed" }));
    expect(mark.filters).toEqual([["eq", "id", certificateRow?.id], ["eq", "status", "generating"]]);
    expect(storeMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("5: on upload failure confirms the row failed and removes the possibly stored PDF", async () => {
    storeMock.mockRejectedValueOnce(new Error(RAW_ERROR));

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toMatchObject({ stage: "upload", pdfCleanup: "removed" });
    expect(certificateRow?.status).toBe("failed");
    expect(removeMock).toHaveBeenCalledWith(expectedPath());
  });

  it("6: on a finalize failure that did not commit confirms the row failed and removes the PDF", async () => {
    faults.finalize = "error";

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationFailedError);
    expect(error).toMatchObject({ stage: "finalize", pdfCleanup: "removed" });
    expect(certificateRow?.status).toBe("failed");
    expect(removeMock).toHaveBeenCalledWith(expectedPath());
  });

  it("7: recovers an ambiguous finalize that actually committed, keeping the PDF", async () => {
    faults.finalize = "commit_then_error";

    const result = await generateAndPersistCertificate(safeInput());

    expect(result.certificate).toEqual(expect.objectContaining({ status: "issued", storage_path: expectedPath() }));
    expect(result.audit).toEqual({ started: true, completed: true });
    expect(certificateRow?.status).toBe("issued");
    expect(removeMock).not.toHaveBeenCalled();
    const [mark] = callsFor("certificates", "update").slice(1);
    expect(mark.filters).toEqual([["eq", "id", certificateRow?.id], ["eq", "status", "generating"]]);
    expect(auditActions()).toEqual(["Certificate Generation Started", "Certificate Generated"]);
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "finalize_ambiguous_recovered" }));
  });

  it("8: preserves the PDF and throws an unknown-outcome error when the status stays generating", async () => {
    faults.finalize = "error";
    faults.markFailed = "error";

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationOutcomeUnknownError);
    expect(error).toMatchObject({ certificateId: certificateRow?.id, stage: "finalize" });
    expect(certificateRow?.status).toBe("generating");
    expect(removeMock).not.toHaveBeenCalled();
    expect(auditPayloads().at(-1)).toEqual(expect.objectContaining({
      action: "Certificate Generation Outcome Unknown",
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID, failureStage: "finalize", pdfCleanup: "unknown_state_retained" },
    }));
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "generation_outcome_unknown" }));
  });

  it.each<[label: string, reread: "error" | "throw"]>([
    ["the re-read returns an error", "error"],
    ["the re-read throws", "throw"],
  ])("9: never deletes the PDF of a row that may be issued when %s", async (_label, reread) => {
    faults.finalize = "commit_then_error";
    faults.reread = reread;

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationOutcomeUnknownError);
    expect(certificateRow?.status).toBe("issued");
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("9: treats a thrown failed-mark followed by a failed re-read as unknown", async () => {
    faults.finalize = "throw";
    faults.markFailed = "throw";
    faults.reread = "throw";

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationOutcomeUnknownError);
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("confirms failure from the re-read when the conditional mark returns an error", async () => {
    pdfMock.mockRejectedValueOnce(new Error(RAW_ERROR));
    faults.markFailed = "commit_then_error";

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toMatchObject({ stage: "pdf", pdfCleanup: "not_uploaded" });
    expect(certificateRow?.status).toBe("failed");
  });

  it.each([
    ["reports a storage error", () => removeMock.mockResolvedValueOnce({ ok: false, reason: "storage_error" })],
    ["rejects unexpectedly", () => removeMock.mockRejectedValueOnce(new Error("storage down"))],
  ])("10: when PDF removal %s the file is retained, reported and the original failure is kept", async (_label, arrange) => {
    arrange();
    storeMock.mockRejectedValueOnce(new Error(RAW_ERROR));

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationFailedError);
    expect(error).toMatchObject({ stage: "upload", pdfCleanup: "retained" });
    expect((error as Error & { cause?: unknown }).cause).toEqual(new Error(RAW_ERROR));
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "pdf_retained_remove_failed" }));
    expect(auditPayloads().at(-1)?.metadata).toEqual(expect.objectContaining({ pdfCleanup: "retained" }));
  });

  it("throws a typed insert failure without writing audit entries", async () => {
    faults.insert = { code: "23505", message: RAW_ERROR };

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toMatchObject({ certificateId: null, stage: "insert", pdfCleanup: "not_uploaded" });
    expect(callsFor("audit_logs", "insert")).toHaveLength(0);
  });

  it("14: failure audit metadata carries fixed codes and never the raw error message", async () => {
    storeMock.mockRejectedValueOnce(new Error(RAW_ERROR));

    await captureError(generateAndPersistCertificate(safeInput()));

    const failure = auditPayloads().at(-1);
    expect(failure).toEqual(expect.objectContaining({
      action: "Certificate Generation Failed",
      user_id: ACTOR_ID,
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID, failureStage: "upload", pdfCleanup: "removed" },
    }));
    expect(JSON.stringify(auditPayloads())).not.toContain("DEADBEEF");
  });

  it("reports failure-audit write failures to Sentry and still throws the generation failure", async () => {
    storeMock.mockRejectedValueOnce(new Error(RAW_ERROR));
    faults.failedAudits = ["Certificate Generation Failed"];

    const error = await captureError(generateAndPersistCertificate(safeInput()));

    expect(error).toBeInstanceOf(CertificateGenerationFailedError);
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "failure_audit_failed" }));
  });

  it("sends only allowed Sentry tag keys and no identifiers", async () => {
    faults.finalize = "error";
    faults.markFailed = "error";
    await captureError(generateAndPersistCertificate(safeInput()));

    expect(sentryMock).toHaveBeenCalled();
    const identifiers = [COMPANY_ID, EMPLOYEE_ID, CAMPAIGN_ID, ACTOR_ID, String(certificateRow?.id)];
    for (const [, tags] of sentryMock.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      for (const [key, value] of Object.entries(tags)) {
        expect(ALLOWED_SENTRY_KEYS.has(key)).toBe(true);
        expect(identifiers).not.toContain(String(value));
        expect(String(value)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      }
    }
  });
});

describe("optional generation settings", () => {
  it("11: uses verificationBaseUrl instead of NEXT_PUBLIC_SITE_URL", async () => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://env.example.test";

    await generateAndPersistCertificate(baseInput({ verificationBaseUrl: "https://verify.example.test/" }));

    expect(pdfMock).toHaveBeenCalledWith(expect.objectContaining({
      verificationUrl: `https://verify.example.test/verify/${certificateRow?.verification_code}`,
    }));
  });

  it("12: uses displayNames and skips the employee and company lookups", async () => {
    await generateAndPersistCertificate(baseInput({
      displayNames: { employeeName: "Lerato Dlamini", companyName: "Acme Safety" },
    }));

    expect(pdfMock).toHaveBeenCalledWith(expect.objectContaining({ employeeName: "Lerato Dlamini", companyName: "Acme Safety" }));
    expect(callsFor("profiles", "select")).toHaveLength(0);
    expect(callsFor("companies", "select")).toHaveLength(0);
  });
});

describe("audit outcomes", () => {
  it("13: reports a failed start audit without stopping generation", async () => {
    faults.failedAudits = ["Certificate Generation Started"];

    const result = await generateAndPersistCertificate(safeInput());

    expect(result.audit).toEqual({ started: false, completed: true });
    expect(result.certificate.status).toBe("issued");
  });

  it("13: reports a failed completion audit while returning the issued certificate", async () => {
    faults.failedAudits = ["Certificate Generated"];

    const result = await generateAndPersistCertificate(safeInput());

    expect(result.audit).toEqual({ started: true, completed: false });
    expect(result.certificate.status).toBe("issued");
    expect(removeMock).not.toHaveBeenCalled();
  });
});

describe("public surface", () => {
  it("15: issueCertificate still returns { issued, reasons, certificate } with the certificate record", async () => {
    eligibilityRows = {
      campaign: {
        id: CAMPAIGN_ID,
        company_id: COMPANY_ID,
        name: "Fire Safety",
        required_quiz_completion: false,
        certificate_expiry_days: 30,
      },
      participant: { status: "completed", completion_percentage: 100 },
    };

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(Object.keys(result).sort()).toEqual(["certificate", "issued", "reasons"]);
    expect(result).toEqual({
      issued: true,
      reasons: [],
      certificate: expect.objectContaining({ id: certificateRow?.id, status: "issued" }),
    });
    expect(result.certificate).not.toHaveProperty("audit");
  });

  it("does not expose the generation helper through the certificate service index", () => {
    expect(certificateIndex).not.toHaveProperty("generateAndPersistCertificate");
  });
});
