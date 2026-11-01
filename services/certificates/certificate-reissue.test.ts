// Safe certificate reissue. Uses a small in-memory database that applies the same filters
// as PostgREST (eq, neq, in, lt, limit) and lets a test inject per-call faults, plus a
// stateful fake of the shared issuance lock.
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getCurrentProfile } from "@/lib/supabase/server";
import { reportServerError } from "@/lib/security/sentry-server";
import { acquireCronLock, releaseCronLock } from "@/services/automation/scheduler.service";
import { generateCertificatePdf } from "./certificate-generation.service";
import { certificateObjectExists, removeCertificateObject, storeCertificate } from "./certificate-storage.service";
import {
  CertificateOperationInProgressError,
  CertificateReissueError,
  issueCertificate,
  reissueCertificate,
  type CertificateReissueErrorCode,
} from "./certificate.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(),
  getCurrentProfile: jest.fn(),
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

jest.mock("@/services/automation/scheduler.service", () => ({
  CRON_JOB_LOCK_TTL_MS: 5 * 60 * 1000,
  acquireCronLock: jest.fn(),
  releaseCronLock: jest.fn(),
}));

jest.mock("@/services/notifications/event.service", () => ({
  dispatchNotificationEvent: jest.fn(),
}));

jest.mock("./certificate-storage.service", () => {
  const actual = jest.requireActual("./certificate-storage.service") as Record<string, unknown>;
  return {
    ...actual,
    storeCertificate: jest.fn(),
    removeCertificateObject: jest.fn(),
    certificateObjectExists: jest.fn(),
  };
});

jest.mock("./certificate-generation.service", () => {
  const actual = jest.requireActual("./certificate-generation.service") as Record<string, unknown>;
  return { ...actual, generateCertificatePdf: jest.fn() };
});

type Row = Record<string, unknown>;
type Filter = ["eq" | "neq" | "lt", string, unknown] | ["in", string, unknown[]];
type Call = {
  table: string;
  op: "select" | "insert" | "update";
  payload?: Row;
  filters: Filter[];
  limit?: number;
  terminal: "await" | "single" | "maybeSingle";
};
// "error": fails without writing. "commit_then_error": writes, then reports an error.
// "noop": reports success with zero rows and writes nothing. "throw": the call rejects.
type Fault = "error" | "commit_then_error" | "noop" | "throw";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "99999999-9999-4999-8999-999999999999";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN_ID = "33333333-3333-4333-8333-333333333333";
const ADMIN_ID = "55555555-5555-4555-8555-555555555555";
const ORIGINAL_ID = "44444444-4444-4444-8444-444444444444";
const DRAFT_ID = "66666666-6666-4666-8666-666666666666";
const LOCK_NAME = `certificate-issuance:${COMPANY_ID}:${EMPLOYEE_ID}:${CAMPAIGN_ID}`;
const ORIGINAL_PATH = `company/${COMPANY_ID}/certificates/${ORIGINAL_ID}.pdf`;
const ISSUED_AT = "2025-03-01T08:00:00.000Z";
const EXPIRES_AT = "2099-03-01T08:00:00.000Z";
const SITE_URL = "https://app.example.com";
const TTL_MS = 5 * 60 * 1000;
const ALLOWED_SENTRY_KEYS = new Set(["component", "operation", "failure_scope", "outcome", "error_code"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let db: Record<string, Row[]>;
let calls: Call[];
let events: string[];
let storedObjects: Set<string>;
let locks: Map<string, string>;
let faultHook: (call: Call) => Fault | undefined;
let onLockAcquired: (() => void | Promise<void>) | undefined;

function compare(filter: Filter, row: Row) {
  const [operator, column, value] = filter;
  if (operator === "eq") return row[column] === value;
  if (operator === "neq") return row[column] !== value;
  if (operator === "in") return (value as unknown[]).includes(row[column]);
  return Date.parse(String(row[column])) < Date.parse(String(value));
}

function result(call: Call, rows: Row[], error?: { code: string; message: string }) {
  if (error) return { data: null, error };
  if (call.terminal === "await") return { data: rows, error: null };
  if (rows.length === 1) return { data: rows[0], error: null };
  if (rows.length === 0 && call.terminal === "maybeSingle") return { data: null, error: null };
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

function execute(call: Call) {
  calls.push(call);
  events.push(`${call.table}:${call.op}${call.payload?.action ? `:${call.payload.action}` : ""}`);
  const fault = faultHook(call);
  if (fault === "throw") throw new Error("network reset");
  const dbError = { code: "57014", message: "canceling statement due to statement timeout" };
  if (fault === "error") return result(call, [], dbError);
  if (fault === "noop") return result(call, []);

  const table = (db[call.table] ??= []);
  let rows: Row[];
  if (call.op === "insert") {
    const row = { ...(call.payload as Row) };
    table.push(row);
    rows = [{ ...row }];
  } else if (call.op === "update") {
    rows = [];
    for (const row of table) {
      if (call.filters.every((filter) => compare(filter, row))) {
        Object.assign(row, call.payload);
        rows.push({ ...row });
      }
    }
  } else {
    rows = table.filter((row) => call.filters.every((filter) => compare(filter, row))).map((row) => ({ ...row }));
    if (call.limit !== undefined) rows = rows.slice(0, call.limit);
  }
  if (fault === "commit_then_error") return result(call, [], dbError);
  return result(call, rows);
}

function createBuilder(table: string) {
  const call: Call = { table, op: "select", filters: [], terminal: "await" };
  const settle = () => {
    try {
      return Promise.resolve(execute(call));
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
    neq: (column: string, value: unknown) => {
      call.filters.push(["neq", column, value]);
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      call.filters.push(["in", column, values]);
      return builder;
    },
    lt: (column: string, value: unknown) => {
      call.filters.push(["lt", column, value]);
      return builder;
    },
    limit: (count: number) => {
      call.limit = count;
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

function originalRow(overrides: Row = {}): Row {
  return {
    id: ORIGINAL_ID,
    company_id: COMPANY_ID,
    employee_id: EMPLOYEE_ID,
    campaign_id: CAMPAIGN_ID,
    certificate_number: "SXP-2025-ABCDEF12",
    verification_code: "a".repeat(32),
    issued_at: ISSUED_AT,
    expires_at: EXPIRES_AT,
    status: "issued",
    storage_path: ORIGINAL_PATH,
    created_at: ISSUED_AT,
    updated_at: ISSUED_AT,
    ...overrides,
  };
}

function certificate(id: string) {
  return db.certificates.find((row) => row.id === id);
}

function original() {
  return certificate(ORIGINAL_ID) as Row;
}

function replacementRows() {
  return db.certificates.filter((row) => row.id !== ORIGINAL_ID && row.id !== DRAFT_ID);
}

function auditRows(action?: string) {
  return db.audit_logs.filter((row) => row.action !== "Certificate Generated" || row.entity_id !== ORIGINAL_ID)
    .filter((row) => action === undefined || row.action === action);
}

function writesTo(table: string) {
  return calls.filter((call) => call.table === table && call.op !== "select");
}

function revokeAttempts() {
  return calls.filter((call) => call.table === "certificates" && call.op === "update" && call.payload?.status === "revoked");
}

async function expectReissueError(promise: Promise<unknown>, code: CertificateReissueErrorCode) {
  const error = await promise.then(
    () => {
      throw new Error("Expected reissue to fail.");
    },
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(CertificateReissueError);
  expect((error as CertificateReissueError).code).toBe(code);
  return error as CertificateReissueError;
}

function reissue(reasonCode: string = "name_correction", actorId: string = ADMIN_ID) {
  return reissueCertificate(ORIGINAL_ID, actorId, reasonCode as never);
}

const acquireMock = acquireCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const releaseMock = releaseCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<boolean>>;
const profileMock = getCurrentProfile as unknown as jest.Mock<() => Promise<unknown>>;
const pdfMock = generateCertificatePdf as unknown as jest.Mock<(...args: unknown[]) => Promise<Uint8Array>>;
const storeMock = storeCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<{ storagePath: string }>>;
const removeMock = removeCertificateObject as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const existsMock = certificateObjectExists as unknown as jest.Mock<(...args: unknown[]) => Promise<string>>;
const sentryMock = reportServerError as unknown as jest.Mock;

const env = process.env as Record<string, string | undefined>;
const originalSiteUrl = env.NEXT_PUBLIC_SITE_URL;

beforeEach(() => {
  jest.clearAllMocks();
  calls = [];
  events = [];
  locks = new Map();
  faultHook = () => undefined;
  onLockAcquired = undefined;
  storedObjects = new Set([ORIGINAL_PATH]);
  env.NEXT_PUBLIC_SITE_URL = SITE_URL;
  db = {
    certificates: [originalRow()],
    profiles: [{ id: EMPLOYEE_ID, company_id: COMPANY_ID, first_name: "Thandi", last_name: "Mokoena", role: "employee" }],
    campaigns: [{
      id: CAMPAIGN_ID,
      company_id: COMPANY_ID,
      name: "Fire Safety",
      required_quiz_completion: false,
      certificate_expiry_days: 30,
    }],
    companies: [{ id: COMPANY_ID, name: "Example Co" }],
    campaign_participants: [{ id: "participant-1", campaign_id: CAMPAIGN_ID, employee_id: EMPLOYEE_ID, status: "completed" }],
    audit_logs: [{ company_id: COMPANY_ID, entity_type: "certificate", entity_id: ORIGINAL_ID, action: "Certificate Generated" }],
    daily_missions: [],
    mission_progress: [],
  };

  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => createBuilder(table as string));
  profileMock.mockResolvedValue({ id: ADMIN_ID, company_id: COMPANY_ID, role: "admin" });
  acquireMock.mockImplementation(async (name: unknown, _ttl: unknown, token: unknown) => {
    events.push("lock:acquire");
    if (locks.has(String(name))) return { acquired: false };
    locks.set(String(name), String(token));
    await onLockAcquired?.();
    return { acquired: true };
  });
  releaseMock.mockImplementation(async (name: unknown, token: unknown) => {
    events.push("lock:release");
    if (locks.get(String(name)) !== token) return false;
    locks.delete(String(name));
    return true;
  });
  pdfMock.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
  storeMock.mockImplementation(async (id: unknown, companyId: unknown) => {
    const path = `company/${companyId}/certificates/${id}.pdf`;
    storedObjects.add(path);
    events.push("storage:upload");
    return { storagePath: path };
  });
  removeMock.mockImplementation(async (path: unknown) => {
    storedObjects.delete(String(path));
    return { ok: true };
  });
  existsMock.mockImplementation(async (path: unknown) => (storedObjects.has(String(path)) ? "present" : "absent"));
});

afterEach(() => {
  if (originalSiteUrl === undefined) delete env.NEXT_PUBLIC_SITE_URL;
  else env.NEXT_PUBLIC_SITE_URL = originalSiteUrl;
});

describe("successful reissue", () => {
  it("21: issues a replacement, revokes the original and returns the replacement with no warnings", async () => {
    const result = await reissue();

    const [replacement] = replacementRows();
    expect(result).toEqual({
      certificate: expect.objectContaining({ id: replacement.id, status: "issued" }),
      supersededCertificateId: ORIGINAL_ID,
      auditWarnings: [],
    });
    expect(replacement.status).toBe("issued");
    expect(replacement.storage_path).toBe(`company/${COMPANY_ID}/certificates/${replacement.id}.pdf`);
    expect(original().status).toBe("revoked");
    expect(storedObjects.has(ORIGINAL_PATH)).toBe(true);
  });

  it("22/23: preserves the original issue and expiry dates exactly", async () => {
    await reissue();

    const [replacement] = replacementRows();
    expect(replacement.issued_at).toBe(ISSUED_AT);
    expect(replacement.expires_at).toBe(EXPIRES_AT);
    expect(String(replacement.certificate_number)).toMatch(/^SXP-2025-[0-9A-F]{8}$/);
  });

  it("23: preserves a null expiry", async () => {
    db.certificates = [originalRow({ expires_at: null })];

    await reissue();

    expect(replacementRows()[0].expires_at).toBeNull();
  });

  it("uses the validated origin, trusted names and the current campaign name for the PDF", async () => {
    env.NEXT_PUBLIC_SITE_URL = "https://APP.example.com/";

    await reissue();

    const [replacement] = replacementRows();
    expect(pdfMock).toHaveBeenCalledWith(expect.objectContaining({
      employeeName: "Thandi Mokoena",
      companyName: "Example Co",
      campaignName: "Fire Safety",
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
      verificationUrl: `https://app.example.com/verify/${replacement.verification_code}`,
    }));
  });

  it("14: generates and confirms the replacement, records preparation, then revokes, then records supersession", async () => {
    await reissue();

    const order = (marker: string) => events.indexOf(marker);
    expect(order("certificates:insert")).toBeGreaterThan(order("lock:acquire"));
    expect(order("storage:upload")).toBeGreaterThan(order("certificates:insert"));
    const prepared = order("audit_logs:insert:Certificate Replacement Prepared");
    const revoke = events.findIndex((event, index) => event === "certificates:update" && index > prepared);
    expect(order("audit_logs:insert:Certificate Generated")).toBeLessThan(prepared);
    expect(prepared).toBeLessThan(revoke);
    expect(revoke).toBeLessThan(order("audit_logs:insert:Certificate Superseded"));
    expect(events.at(-1)).toBe("lock:release");
  });

  it("27: revokes the original with a conditional status filter and records it as confirmed by the update", async () => {
    await reissue();

    const [revoke] = revokeAttempts();
    expect(revoke.filters).toEqual([
      ["eq", "id", ORIGINAL_ID],
      ["eq", "company_id", COMPANY_ID],
      ["eq", "status", "issued"],
    ]);
    expect(auditRows("Certificate Superseded")[0].metadata).toEqual({
      replacementCertificateId: replacementRows()[0].id,
      reasonCode: "name_correction",
      revocationConfirmedBy: "conditional_update",
    });
  });

  it("24: records the signed-in administrator as the actor on every reissue audit entry", async () => {
    await reissue();

    const written = auditRows();
    expect(written.map((row) => row.action)).toEqual([
      "Certificate Generation Started",
      "Certificate Generated",
      "Certificate Replacement Prepared",
      "Certificate Superseded",
    ]);
    for (const row of written) expect(row.user_id).toBe(ADMIN_ID);
    expect(auditRows("Certificate Replacement Prepared")[0].metadata).toEqual({
      sourceCertificateId: ORIGINAL_ID,
      reasonCode: "name_correction",
    });
  });

  it("reports a missing start audit as a warning without failing the reissue", async () => {
    faultHook = (call) => (call.payload?.action === "Certificate Generation Started" ? "error" : undefined);

    const result = await reissue();

    expect(result.auditWarnings).toEqual(["generation_started_audit_missing"]);
    expect(original().status).toBe("revoked");
  });
});

describe("shared issuance lock", () => {
  it("1: acquires the same lock identity as normal issuance with a UUID token and the five-minute lease", async () => {
    await reissue();

    expect(acquireMock).toHaveBeenCalledTimes(1);
    const [name, ttl, token] = acquireMock.mock.calls[0] as [string, number, string];
    expect(name).toBe(LOCK_NAME);
    expect(ttl).toBe(TTL_MS);
    expect(token).toMatch(UUID_PATTERN);
    expect(releaseMock).toHaveBeenCalledWith(LOCK_NAME, token);
  });

  it("2: does not go through issueCertificate (no eligibility or duplicate-lookup queries)", async () => {
    await reissue();

    expect(calls.some((call) => call.table === "daily_missions" || call.table === "mission_progress")).toBe(false);
    expect(calls.some((call) => call.table === "certificates" && call.terminal === "maybeSingle"
      && call.filters.some(([operator, column]) => operator === "in" && column === "status"))).toBe(false);
  });

  it("11: throws the operation-in-progress error when the lock is held, writing nothing", async () => {
    locks.set(LOCK_NAME, "someone-else");

    await expect(reissue()).rejects.toBeInstanceOf(CertificateOperationInProgressError);
    expect(writesTo("certificates")).toHaveLength(0);
    expect(writesTo("audit_logs")).toHaveLength(0);
    expect(locks.get(LOCK_NAME)).toBe("someone-else");
  });

  it("12: fails closed when lock acquisition errors", async () => {
    const lockError = { code: "42501", message: "permission denied for table cron_job_locks" };
    acquireMock.mockImplementationOnce(async () => {
      throw lockError;
    });

    await expect(reissue()).rejects.toBe(lockError);
    expect(writesTo("certificates")).toHaveLength(0);
  });

  it("blocks normal issuance for the same employee and campaign while a reissue holds the lock", async () => {
    let concurrentIssue: Promise<unknown> | undefined;
    onLockAcquired = () => {
      onLockAcquired = undefined;
      concurrentIssue = issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID).catch((error: unknown) => error);
    };

    await reissue();

    expect(await concurrentIssue).toBeInstanceOf(CertificateOperationInProgressError);
    expect(replacementRows()).toHaveLength(1);
  });

  it("33: releases the lock after success", async () => {
    await reissue();

    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(locks.size).toBe(0);
  });

  it("34: releases the lock after a failure", async () => {
    pdfMock.mockRejectedValueOnce(new Error("pdf exploded"));

    await expectReissueError(reissue(), "replacement_not_issued");
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(locks.size).toBe(0);
  });

  it("35: a lock release failure does not replace the reissue result", async () => {
    releaseMock.mockImplementationOnce(async () => {
      throw new Error("connection failure");
    });

    const result = await reissue();

    expect(result.supersededCertificateId).toBe(ORIGINAL_ID);
    expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ outcome: "lock_release_failed" }));
  });
});

describe("validation before any write", () => {
  it("40: rejects an invalid reason code before reading anything", async () => {
    await expectReissueError(reissue("Employee requested a copy"), "invalid_reason");
    expect(calls).toHaveLength(0);
    expect(profileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no signed-in profile", null],
    ["an employee", { id: ADMIN_ID, company_id: COMPANY_ID, role: "employee" }],
    ["a different administrator than the actor", { id: "77777777-7777-4777-8777-777777777777", company_id: COMPANY_ID, role: "admin" }],
  ])("rejects %s as forbidden", async (_label, profile) => {
    profileMock.mockResolvedValueOnce(profile);

    await expectReissueError(reissue(), "forbidden");
    expect(calls).toHaveLength(0);
  });

  it("fails closed without a valid verification URL and never takes the lock", async () => {
    env.NEXT_PUBLIC_SITE_URL = "https://app.example.com/app";

    await expectReissueError(reissue(), "config_error");
    expect(acquireMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("1 (missing): returns not_found for a missing certificate or one in another company", async () => {
    db.certificates = [originalRow({ company_id: OTHER_COMPANY_ID })];

    await expectReissueError(reissue(), "not_found");
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it.each(["revoked", "failed", "generating", "eligible", "expired"])("2 (status): rejects a %s original", async (status) => {
    db.certificates = [originalRow({ status })];

    await expectReissueError(reissue(), "not_reissuable");
    expect(acquireMock).not.toHaveBeenCalled();
    expect(writesTo("certificates")).toHaveLength(0);
  });

  it("3: rejects an original whose expiry date has passed", async () => {
    db.certificates = [originalRow({ expires_at: "2020-01-01T00:00:00.000Z" })];

    await expectReissueError(reissue(), "expired");
    expect(writesTo("certificates")).toHaveLength(0);
  });

  it.each([
    ["4: an invalid certificate number", { certificate_number: "CERT-1" }, "certificate_number"],
    ["5: an invalid verification code", { verification_code: "short" }, "verification_code"],
    ["6: a non-canonical storage path", { storage_path: `company/${COMPANY_ID}/other/${ORIGINAL_ID}.pdf` }, "storage_path"],
    ["a missing campaign", { campaign_id: null }, "campaign_id"],
    ["a missing issue date", { issued_at: null }, "issued_at"],
  ])("rejects %s before taking the lock", async (_label, overrides, check) => {
    db.certificates = [originalRow(overrides)];

    const error = await expectReissueError(reissue(), "evidence_incomplete");
    expect(error.failedChecks).toEqual([check]);
    expect(acquireMock).not.toHaveBeenCalled();
  });

  it("13: re-reads the original under the lock and rejects it if it changed", async () => {
    onLockAcquired = () => {
      original().status = "revoked";
    };

    await expectReissueError(reissue(), "not_reissuable");
    expect(writesTo("certificates")).toHaveLength(0);
    expect(locks.size).toBe(0);
  });
});

describe("consistency evidence under the lock", () => {
  it.each([
    ["7: the employee belongs to another company", () => {
      db.profiles[0].company_id = OTHER_COMPANY_ID;
    }, "employee"],
    ["the employee profile is missing", () => {
      db.profiles = [];
    }, "employee"],
    ["8: the campaign belongs to another company", () => {
      db.campaigns[0].company_id = OTHER_COMPANY_ID;
    }, "campaign"],
    ["the company row is missing", () => {
      db.companies = [];
    }, "company"],
    ["9: the participation record is missing", () => {
      db.campaign_participants = [];
    }, "participant"],
    ["9: the participation record is not completed", () => {
      db.campaign_participants[0].status = "assigned";
    }, "participant"],
    ["10: the generation audit record is missing", () => {
      db.audit_logs = [];
    }, "generation_audit"],
    ["19: the stored PDF is absent", () => {
      storedObjects.delete(ORIGINAL_PATH);
    }, "stored_pdf"],
  ])("rejects when %s and writes nothing", async (_label, arrange, check) => {
    arrange();

    const error = await expectReissueError(reissue(), "evidence_incomplete");
    expect(error.failedChecks).toEqual([check]);
    expect(writesTo("certificates")).toHaveLength(0);
    expect(original().status).toBe("issued");
    expect(locks.size).toBe(0);
  });

  it("18: continues when the stored PDF is present", async () => {
    await reissue();

    expect(existsMock).toHaveBeenCalledWith(ORIGINAL_PATH);
  });

  it("20: treats an unknown storage result as unverifiable, not as missing or present", async () => {
    existsMock.mockResolvedValueOnce("unknown");

    const error = await expectReissueError(reissue(), "evidence_unverifiable");
    expect(error.failedChecks).toBeUndefined();
    expect(writesTo("certificates")).toHaveLength(0);
  });

  it("treats a failed evidence lookup as unverifiable", async () => {
    faultHook = (call) => (call.table === "campaign_participants" ? "error" : undefined);

    await expectReissueError(reissue(), "evidence_unverifiable");
    expect(writesTo("certificates")).toHaveLength(0);
  });
});

describe("abandoned drafts and conflicts", () => {
  function addDraft(ageMs: number, overrides: Row = {}) {
    const updatedAt = new Date(Date.now() - ageMs).toISOString();
    db.certificates.push({
      ...originalRow({ id: DRAFT_ID, status: "generating", storage_path: null, updated_at: updatedAt }),
      certificate_number: "SXP-2025-0000AAAA",
      verification_code: "b".repeat(32),
      ...overrides,
    });
  }

  it("15: leaves a draft inside the freshness window untouched and refuses as a conflict", async () => {
    addDraft(2 * 60 * 1000);

    await expectReissueError(reissue(), "conflicting_certificate");
    expect(certificate(DRAFT_ID)?.status).toBe("generating");
    expect(replacementRows()).toHaveLength(0);
    expect(original().status).toBe("issued");
  });

  it("16: marks a stale draft failed with a conditional update, audits it, keeps its PDF and continues", async () => {
    const draftPath = `company/${COMPANY_ID}/certificates/${DRAFT_ID}.pdf`;
    storedObjects.add(draftPath);
    addDraft(10 * 60 * 1000);

    await reissue();

    expect(certificate(DRAFT_ID)?.status).toBe("failed");
    const cleanup = calls.find((call) => call.op === "update" && call.filters.some(([, column, value]) => column === "id" && value === DRAFT_ID));
    expect(cleanup?.filters).toEqual([
      ["eq", "id", DRAFT_ID],
      ["eq", "status", "generating"],
      ["lt", "updated_at", expect.any(String)],
    ]);
    expect(auditRows("Certificate Generation Abandoned")[0]).toEqual(expect.objectContaining({
      user_id: ADMIN_ID,
      entity_id: DRAFT_ID,
      metadata: expect.objectContaining({ detectedDuring: "reissue", campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID }),
    }));
    expect(storedObjects.has(draftPath)).toBe(true);
    expect(original().status).toBe("revoked");
  });

  it("17: does not overwrite a draft that changed between the stale query and the conditional update", async () => {
    addDraft(10 * 60 * 1000);
    faultHook = (call) => {
      if (call.op === "update" && call.filters.some(([, column, value]) => column === "id" && value === DRAFT_ID)) {
        const draft = certificate(DRAFT_ID) as Row;
        draft.status = "issued";
      }
      return undefined;
    };

    await expectReissueError(reissue(), "conflicting_certificate");
    expect(certificate(DRAFT_ID)?.status).toBe("issued");
    expect(auditRows("Certificate Generation Abandoned")).toHaveLength(0);
  });

  it("reports a failed draft cleanup update and then refuses because the draft is still active", async () => {
    addDraft(10 * 60 * 1000);
    faultHook = (call) => (call.op === "update" && call.filters.some(([, , value]) => value === DRAFT_ID) ? "error" : undefined);

    await expectReissueError(reissue(), "conflicting_certificate");
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "draft_cleanup_failed" }));
  });

  it("fails with cleanup_audit_failed when an abandoned draft cannot be audited", async () => {
    addDraft(10 * 60 * 1000);
    faultHook = (call) => (call.payload?.action === "Certificate Generation Abandoned" ? "error" : undefined);

    await expectReissueError(reissue(), "cleanup_audit_failed");
    expect(certificate(DRAFT_ID)?.status).toBe("failed");
    expect(replacementRows()).toHaveLength(0);
  });

  it.each(["issued", "eligible", "generating"])("14: refuses when another %s certificate exists", async (status) => {
    db.certificates.push(originalRow({ id: DRAFT_ID, status, updated_at: new Date().toISOString() }));

    await expectReissueError(reissue(), "conflicting_certificate");
    expect(replacementRows()).toHaveLength(0);
  });

  it("detects several conflicting certificates without a single-row query", async () => {
    db.certificates.push(originalRow({ id: DRAFT_ID, status: "issued" }));
    db.certificates.push(originalRow({ id: "88888888-8888-4888-8888-888888888888", status: "issued" }));

    await expectReissueError(reissue(), "conflicting_certificate");
    const conflictQuery = calls.find((call) => call.table === "certificates" && call.filters.some(([operator]) => operator === "neq"));
    expect(conflictQuery?.terminal).toBe("await");
  });
});

describe("replacement failures keep the original valid", () => {
  it("25: a PDF failure leaves the original issued and never attempts a revoke", async () => {
    pdfMock.mockRejectedValueOnce(new Error("pdf exploded"));

    const error = await expectReissueError(reissue(), "replacement_not_issued");
    expect(error.originalCertificateId).toBe(ORIGINAL_ID);
    expect(original().status).toBe("issued");
    expect(revokeAttempts()).toHaveLength(0);
  });

  it("removes a replacement PDF only after its failed state is confirmed", async () => {
    faultHook = (call) => (call.op === "update" && call.payload?.status === "issued" ? "error" : undefined);

    const error = await expectReissueError(reissue(), "replacement_not_issued");
    const failedPath = `company/${COMPANY_ID}/certificates/${error.replacementCertificateId}.pdf`;
    expect(certificate(String(error.replacementCertificateId))?.status).toBe("failed");
    expect(removeMock).toHaveBeenCalledWith(failedPath);
    expect(original().status).toBe("issued");
  });

  it("38: keeps the replacement PDF and reports replacement_outcome_unknown when its state is ambiguous", async () => {
    faultHook = (call) => {
      if (call.table !== "certificates" || call.op !== "update") return undefined;
      return call.payload?.status === "issued" || call.payload?.status === "failed" ? "error" : undefined;
    };

    const error = await expectReissueError(reissue(), "replacement_outcome_unknown");
    expect(error.replacementCertificateId).toEqual(expect.any(String));
    expect(removeMock).not.toHaveBeenCalled();
    expect(original().status).toBe("issued");
    expect(revokeAttempts()).toHaveLength(0);
  });

  it.each([
    ["the generation audit", "Certificate Generated"],
    ["26: the preparation audit", "Certificate Replacement Prepared"],
  ])("stops before revoking when %s cannot be written", async (_label, action) => {
    faultHook = (call) => (call.payload?.action === action ? "error" : undefined);

    const error = await expectReissueError(reissue(), "replacement_issued_audit_incomplete");
    expect(error.replacementCertificateId).toBe(replacementRows()[0].id);
    expect(replacementRows()[0].status).toBe("issued");
    expect(original().status).toBe("issued");
    expect(revokeAttempts()).toHaveLength(0);
    expect(auditRows("Certificate Superseded")).toHaveLength(0);
  });
});

describe("revoking the original", () => {
  function revokeFault(fault: Fault) {
    return (call: Call) => (call.op === "update" && call.payload?.status === "revoked" ? fault : undefined);
  }

  it("28/31: when the conditional update changes nothing and the original is still issued, keeps both and records the incomplete reissue", async () => {
    faultHook = revokeFault("noop");

    const error = await expectReissueError(reissue(), "replacement_issued_original_not_revoked");
    expect(error.replacementCertificateId).toBe(replacementRows()[0].id);
    expect(error.originalCertificateId).toBe(ORIGINAL_ID);
    expect(original().status).toBe("issued");
    expect(replacementRows()[0].status).toBe("issued");
    expect(auditRows("Certificate Reissue Incomplete")[0]).toEqual(expect.objectContaining({
      user_id: ADMIN_ID,
      entity_id: ORIGINAL_ID,
      metadata: { replacementCertificateId: replacementRows()[0].id, reasonCode: "name_correction" },
    }));
    expect(auditRows("Certificate Superseded")).toHaveLength(0);
  });

  it("31: still returns the not-revoked outcome when the incomplete audit also fails", async () => {
    faultHook = (call) => {
      if (call.op === "update" && call.payload?.status === "revoked") return "noop";
      return call.payload?.action === "Certificate Reissue Incomplete" ? "error" : undefined;
    };

    await expectReissueError(reissue(), "replacement_issued_original_not_revoked");
    expect(sentryMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "incomplete_audit_failed" }));
  });

  it("29: treats an ambiguous revoke confirmed by re-read as revoked and records it as such", async () => {
    faultHook = revokeFault("commit_then_error");

    const result = await reissue();

    expect(result.supersededCertificateId).toBe(ORIGINAL_ID);
    expect(original().status).toBe("revoked");
    expect(auditRows("Certificate Superseded")[0].metadata).toEqual(expect.objectContaining({ revocationConfirmedBy: "reread" }));
  });

  it("30: reports replacement_issued_original_state_unknown when neither the update nor a re-read can confirm the state", async () => {
    faultHook = (call) => {
      if (call.op === "update" && call.payload?.status === "revoked") return "throw";
      const rereadOriginal = call.table === "certificates" && call.op === "select" && calls.some((earlier) => earlier.payload?.status === "revoked");
      return rereadOriginal ? "error" : undefined;
    };

    const error = await expectReissueError(reissue(), "replacement_issued_original_state_unknown");
    expect(error.replacementCertificateId).toBe(replacementRows()[0].id);
    expect(auditRows("Certificate Superseded")).toHaveLength(0);
    expect(auditRows("Certificate Reissue Incomplete")).toHaveLength(0);
    expect(replacementRows()[0].status).toBe("issued");
  });

  it("32: reports completed_with_audit_gap when the supersession audit fails after a confirmed revoke", async () => {
    faultHook = (call) => (call.payload?.action === "Certificate Superseded" ? "error" : undefined);

    const error = await expectReissueError(reissue(), "completed_with_audit_gap");
    expect(error.replacementCertificateId).toBe(replacementRows()[0].id);
    expect(original().status).toBe("revoked");
    expect(revokeAttempts()).toHaveLength(1);
    expect(replacementRows()[0].status).toBe("issued");
  });

  it("never revokes the replacement or deletes either PDF in partial outcomes", async () => {
    faultHook = revokeFault("noop");

    await expectReissueError(reissue(), "replacement_issued_original_not_revoked");

    const replacementId = replacementRows()[0].id;
    expect(revokeAttempts().every((call) => call.filters.some(([, column, value]) => column === "id" && value === ORIGINAL_ID))).toBe(true);
    expect(removeMock).not.toHaveBeenCalled();
    expect(storedObjects.has(ORIGINAL_PATH)).toBe(true);
    expect(storedObjects.has(`company/${COMPANY_ID}/certificates/${replacementId}.pdf`)).toBe(true);
  });
});

describe("reporting and privacy", () => {
  it("37: never deletes the original PDF on any path", async () => {
    await reissue();
    pdfMock.mockRejectedValueOnce(new Error("pdf exploded"));
    db.certificates = [originalRow()];
    await reissue().catch(() => undefined);

    expect(removeMock).not.toHaveBeenCalledWith(ORIGINAL_PATH);
    expect(storedObjects.has(ORIGINAL_PATH)).toBe(true);
  });

  it("36: a Sentry failure does not replace the reissue outcome", async () => {
    faultHook = (call) => (call.op === "update" && call.payload?.status === "revoked" ? "noop" : undefined);
    sentryMock.mockImplementation(() => {
      throw new Error("sentry unavailable");
    });

    await expectReissueError(reissue(), "replacement_issued_original_not_revoked");
    sentryMock.mockReset();
  });

  it("39: sends only approved Sentry tag keys with no identifiers or reason codes", async () => {
    faultHook = (call) => (call.op === "update" && call.payload?.status === "revoked" ? "noop" : undefined);
    await reissue().catch(() => undefined);
    faultHook = (call) => (call.payload?.action === "Certificate Generation Started" ? "error" : undefined);
    db.certificates = [originalRow()];
    db.audit_logs = [{ company_id: COMPANY_ID, entity_type: "certificate", entity_id: ORIGINAL_ID, action: "Certificate Generated" }];
    await reissue();

    expect(sentryMock).toHaveBeenCalled();
    const identifiers = [COMPANY_ID, EMPLOYEE_ID, CAMPAIGN_ID, ADMIN_ID, ORIGINAL_ID, LOCK_NAME, ...db.certificates.map((row) => String(row.id))];
    for (const [, tags] of sentryMock.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      for (const [key, value] of Object.entries(tags)) {
        expect(ALLOWED_SENTRY_KEYS.has(key)).toBe(true);
        expect(identifiers).not.toContain(String(value));
        expect(String(value)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
        expect(String(value)).not.toBe("name_correction");
      }
    }
  });

  it("stores only the fixed reason code in audit metadata", async () => {
    await reissue("document_reissue");

    const reissueAudits = auditRows().filter((row) => String(row.action).startsWith("Certificate Replacement")
      || row.action === "Certificate Superseded");
    for (const row of reissueAudits) {
      expect((row.metadata as Row).reasonCode).toBe("document_reissue");
      expect(Object.keys(row.metadata as Row)).not.toContain("reason");
    }
  });
});
