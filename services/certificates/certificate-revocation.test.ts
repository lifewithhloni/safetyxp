// Secure certificate revocation. Uses a small in-memory database that applies the same
// filters as PostgREST (eq) and lets a test inject per-call faults, plus a stateful fake of
// the shared issuance lock.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { createServerSupabaseClient, getCurrentProfile } from "@/lib/supabase/server";
import { reportServerError } from "@/lib/security/sentry-server";
import { acquireCronLock, releaseCronLock } from "@/services/automation/scheduler.service";
import {
  CertificateRevocationError,
  REVOCATION_REASON_CODES,
  REISSUE_REASON_CODES,
  isRevocationReasonCode,
  revokeCertificate,
  type CertificateRevocationErrorCode,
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

type Row = Record<string, unknown>;
type Filter = ["eq", string, unknown];
type Call = {
  table: string;
  op: "select" | "insert" | "update";
  payload?: Row;
  filters: Filter[];
  terminal: "await" | "single" | "maybeSingle";
};
// "error": fails without writing. "commit_then_error": writes, then reports an error.
// "noop": reports success with zero rows and writes nothing. "throw": the call rejects.
type Fault = "error" | "commit_then_error" | "noop" | "throw";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "99999999-9999-4999-8999-999999999999";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_EMPLOYEE_ID = "77777777-7777-4777-8777-777777777777";
const CAMPAIGN_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_CAMPAIGN_ID = "88888888-8888-4888-8888-888888888888";
const ADMIN_ID = "55555555-5555-4555-8555-555555555555";
const CERTIFICATE_ID = "44444444-4444-4444-8444-444444444444";
const LOCK_NAME = `certificate-issuance:${COMPANY_ID}:${EMPLOYEE_ID}:${CAMPAIGN_ID}`;
const NO_CAMPAIGN_LOCK_NAME = `certificate-issuance:${COMPANY_ID}:${EMPLOYEE_ID}:no-campaign`;
const ISSUED_AT = "2025-03-01T08:00:00.000Z";
const EXPIRES_AT = "2099-03-01T08:00:00.000Z";
const ALLOWED_SENTRY_KEYS = new Set(["component", "operation", "failure_scope", "outcome", "error_code"]);

let db: Record<string, Row[]>;
let calls: Call[];
let events: string[];
let locks: Map<string, string>;
let faultHook: (call: Call) => Fault | undefined;
let onLockAcquired: (() => void | Promise<void>) | undefined;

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
  const matches = (row: Row) => call.filters.every(([, column, value]) => row[column] === value);
  let rows: Row[];
  if (call.op === "insert") {
    const row = { ...(call.payload as Row) };
    table.push(row);
    rows = [{ ...row }];
  } else if (call.op === "update") {
    rows = [];
    for (const row of table) {
      if (matches(row)) {
        Object.assign(row, call.payload);
        rows.push({ ...row });
      }
    }
  } else {
    rows = table.filter(matches).map((row) => ({ ...row }));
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

function certificateRow(overrides: Row = {}): Row {
  return {
    id: CERTIFICATE_ID,
    company_id: COMPANY_ID,
    employee_id: EMPLOYEE_ID,
    campaign_id: CAMPAIGN_ID,
    certificate_number: "SXP-2025-ABCDEF12",
    verification_code: "a".repeat(32),
    issued_at: ISSUED_AT,
    expires_at: EXPIRES_AT,
    status: "issued",
    storage_path: `company/${COMPANY_ID}/certificates/${CERTIFICATE_ID}.pdf`,
    created_at: ISSUED_AT,
    updated_at: ISSUED_AT,
    ...overrides,
  };
}

function stored() {
  return db.certificates.find((row) => row.id === CERTIFICATE_ID) as Row;
}

function auditRows(action?: string) {
  return db.audit_logs.filter((row) => action === undefined || row.action === action);
}

function certificateWrites() {
  return calls.filter((call) => call.table === "certificates" && call.op !== "select");
}

function isRevokeUpdate(call: Call) {
  return call.table === "certificates" && call.op === "update";
}

function isReadBack(call: Call) {
  return call.table === "certificates" && call.op === "select" && calls.some(isRevokeUpdate);
}

function isAudit(action: string) {
  return (call: Call) => call.table === "audit_logs" && call.op === "insert" && call.payload?.action === action;
}

async function expectRevocationError(promise: Promise<unknown>, code: CertificateRevocationErrorCode) {
  const error = await promise.then(
    () => {
      throw new Error("Expected revocation to fail.");
    },
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(CertificateRevocationError);
  expect((error as CertificateRevocationError).code).toBe(code);
  return error as CertificateRevocationError;
}

function revoke(reasonCode: string = "issued_in_error", actorId: string = ADMIN_ID) {
  return revokeCertificate(CERTIFICATE_ID, actorId, reasonCode as never);
}

const acquireMock = acquireCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const releaseMock = releaseCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<boolean>>;
const profileMock = getCurrentProfile as unknown as jest.Mock<() => Promise<unknown>>;
const userClientMock = createServerSupabaseClient as unknown as jest.Mock;
const sentryMock = reportServerError as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  calls = [];
  events = [];
  locks = new Map();
  faultHook = () => undefined;
  onLockAcquired = undefined;
  db = {
    certificates: [certificateRow()],
    audit_logs: [],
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
});

describe("authorisation", () => {
  it("revokes for the signed-in admin and never uses the user-scoped client", async () => {
    const certificate = await revoke();

    expect(certificate).toEqual(expect.objectContaining({ id: CERTIFICATE_ID, status: "revoked" }));
    expect(stored().status).toBe("revoked");
    expect(userClientMock).not.toHaveBeenCalled();
  });

  it("accepts a super_admin", async () => {
    profileMock.mockResolvedValue({ id: ADMIN_ID, company_id: COMPANY_ID, role: "super_admin" });

    await revoke();

    expect(stored().status).toBe("revoked");
  });

  it.each([
    ["no signed-in profile", null, ADMIN_ID],
    ["an employee", { id: ADMIN_ID, company_id: COMPANY_ID, role: "employee" }, ADMIN_ID],
    ["an admin without a company", { id: ADMIN_ID, company_id: null, role: "admin" }, ADMIN_ID],
    ["an admin with an empty company", { id: ADMIN_ID, company_id: "", role: "admin" }, ADMIN_ID],
    ["a mismatched admin actor ID", { id: ADMIN_ID, company_id: COMPANY_ID, role: "admin" }, OTHER_EMPLOYEE_ID],
  ])("rejects %s with forbidden before any privileged database call", async (_label, profile, actorId) => {
    profileMock.mockResolvedValue(profile);

    await expectRevocationError(revoke("issued_in_error", actorId), "forbidden");

    expect(calls).toEqual([]);
    expect(acquireMock).not.toHaveBeenCalled();
    expect(stored().status).toBe("issued");
  });
});

describe("reason codes", () => {
  it("defines exactly the four approved codes, separate from the reissue codes", () => {
    expect(REVOCATION_REASON_CODES).toEqual(["issued_in_error", "requirements_not_met", "administrative_action", "other"]);
    expect(REVOCATION_REASON_CODES).not.toBe(REISSUE_REASON_CODES);
    expect(isRevocationReasonCode("name_correction")).toBe(false);
  });

  it.each(REVOCATION_REASON_CODES.map((code) => [code]))("accepts %s and records only that code", async (code) => {
    await revoke(code);

    expect(stored().status).toBe("revoked");
    expect(auditRows("Certificate Revocation Requested")[0].metadata).toEqual({ reasonCode: code });
  });

  it.each([
    ["an unknown code", "fraud"],
    ["a reissue code", "name_correction"],
    ["free text", "Employee falsified their attendance record"],
    ["a differently cased code", "OTHER"],
    ["an empty string", ""],
    ["a non-string", 1],
    ["null", null],
  ])("rejects %s before any database call", async (_label, value) => {
    await expectRevocationError(revoke(value as string), "invalid_reason_code");

    expect(calls).toEqual([]);
    expect(profileMock).not.toHaveBeenCalled();
    expect(acquireMock).not.toHaveBeenCalled();
  });
});

describe("status rules", () => {
  it("revokes an issued certificate", async () => {
    await revoke();

    expect(stored().status).toBe("revoked");
  });

  it("revokes an issued certificate whose expiry date has passed", async () => {
    db.certificates = [certificateRow({ expires_at: "2020-01-01T00:00:00.000Z" })];

    await revoke();

    expect(stored().status).toBe("revoked");
  });

  it("returns already_revoked without locking, auditing or writing", async () => {
    db.certificates = [certificateRow({ status: "revoked" })];

    await expectRevocationError(revoke(), "already_revoked");

    expect(acquireMock).not.toHaveBeenCalled();
    expect(certificateWrites()).toEqual([]);
    expect(auditRows()).toEqual([]);
  });

  it.each([["expired"], ["generating"], ["failed"], ["eligible"], ["archived"], [null]])(
    "returns not_revocable for status %s without locking, auditing or writing",
    async (status) => {
      db.certificates = [certificateRow({ status })];

      await expectRevocationError(revoke(), "not_revocable");

      expect(acquireMock).not.toHaveBeenCalled();
      expect(certificateWrites()).toEqual([]);
      expect(auditRows()).toEqual([]);
      expect(stored().status).toBe(status);
    }
  );
});

describe("company isolation", () => {
  it("scopes every certificate read and write to the authenticated admin's company", async () => {
    await revoke();

    const certificateCalls = calls.filter((call) => call.table === "certificates");
    expect(certificateCalls.length).toBeGreaterThan(0);
    for (const call of certificateCalls) {
      expect(call.filters).toContainEqual(["eq", "company_id", COMPANY_ID]);
    }
  });

  it("returns not_found for another company's certificate without locking or writing", async () => {
    db.certificates = [certificateRow({ company_id: OTHER_COMPANY_ID })];

    const error = await expectRevocationError(revoke(), "not_found");

    expect(error.certificateId).toBeUndefined();
    expect(acquireMock).not.toHaveBeenCalled();
    expect(certificateWrites()).toEqual([]);
    expect(auditRows()).toEqual([]);
    expect(stored().status).toBe("issued");
  });

  it("returns the same not_found for a missing certificate", async () => {
    db.certificates = [];

    const missing = await expectRevocationError(revoke(), "not_found");
    db.certificates = [certificateRow({ company_id: OTHER_COMPANY_ID })];
    const crossCompany = await expectRevocationError(revoke(), "not_found");

    expect(missing.message).toBe(crossCompany.message);
  });

  it("returns lookup_failed without exposing the database error when the lookup fails", async () => {
    faultHook = (call) => (call.table === "certificates" && call.op === "select" ? "error" : undefined);

    const error = await expectRevocationError(revoke(), "lookup_failed");

    expect(error.message).not.toContain("statement timeout");
    expect(acquireMock).not.toHaveBeenCalled();
    expect(certificateWrites()).toEqual([]);
  });

  it("returns lookup_failed when the lookup throws", async () => {
    faultHook = (call) => (call.table === "certificates" && call.op === "select" ? "throw" : undefined);

    await expectRevocationError(revoke(), "lookup_failed");

    expect(certificateWrites()).toEqual([]);
  });
});

describe("locking", () => {
  it("takes the shared issuance lock with the issuance and reissue key, and releases it last", async () => {
    await revoke();

    expect(acquireMock).toHaveBeenCalledTimes(1);
    expect(acquireMock.mock.calls[0][0]).toBe(LOCK_NAME);
    expect(acquireMock.mock.calls[0][1]).toBe(5 * 60 * 1000);
    expect(releaseMock).toHaveBeenCalledWith(LOCK_NAME, acquireMock.mock.calls[0][2]);
    expect(events.at(-1)).toBe("lock:release");
    expect(locks.size).toBe(0);
  });

  it("locks a certificate without a campaign under the no-campaign sentinel key", async () => {
    db.certificates = [certificateRow({ campaign_id: null })];

    await revoke();

    expect(acquireMock.mock.calls[0][0]).toBe(NO_CAMPAIGN_LOCK_NAME);
    expect(stored().status).toBe("revoked");
  });

  it("returns operation_in_progress while issuance or reissue holds the lock, with no audit or write", async () => {
    locks.set(LOCK_NAME, "issuance-owner");

    await expectRevocationError(revoke(), "operation_in_progress");

    expect(certificateWrites()).toEqual([]);
    expect(auditRows()).toEqual([]);
    expect(releaseMock).not.toHaveBeenCalled();
    expect(locks.get(LOCK_NAME)).toBe("issuance-owner");
  });

  it("re-reads the certificate under the lock", async () => {
    await revoke();

    const lockIndex = events.indexOf("lock:acquire");
    expect(events.slice(0, lockIndex)).toEqual(["certificates:select"]);
    expect(events[lockIndex + 1]).toBe("certificates:select");
  });

  it("returns already_revoked when the certificate was revoked before the lock was acquired", async () => {
    onLockAcquired = () => {
      stored().status = "revoked";
    };

    await expectRevocationError(revoke(), "already_revoked");

    expect(certificateWrites()).toEqual([]);
    expect(auditRows()).toEqual([]);
    expect(locks.size).toBe(0);
  });

  it("returns not_found when the certificate disappears before the lock was acquired", async () => {
    onLockAcquired = () => {
      db.certificates = [];
    };

    await expectRevocationError(revoke(), "not_found");

    expect(auditRows()).toEqual([]);
  });

  it.each([
    ["employee", { employee_id: OTHER_EMPLOYEE_ID }],
    ["campaign", { campaign_id: OTHER_CAMPAIGN_ID }],
    ["campaign link", { campaign_id: null }],
  ])("returns not_revocable when the %s changes before the lock was acquired", async (_label, change) => {
    onLockAcquired = () => {
      Object.assign(stored(), change);
    };

    await expectRevocationError(revoke(), "not_revocable");

    expect(certificateWrites()).toEqual([]);
    expect(auditRows()).toEqual([]);
    expect(stored().status).toBe("issued");
  });

  it.each([
    ["the lock is no longer held", async () => false, "lock_not_held_at_release"],
    ["the release call fails", async () => {
      throw new Error("release failed");
    }, "lock_release_failed"],
  ])("keeps the revocation result when %s at release", async (_label, release, outcome) => {
    releaseMock.mockImplementation(release as () => Promise<boolean>);

    const certificate = await revoke();

    expect(certificate.status).toBe("revoked");
    expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ operation: "issuance_lock", outcome }));
  });

  it("keeps a typed failure when the lock release also fails", async () => {
    faultHook = (call) => (isAudit("Certificate Revocation Requested")(call) ? "error" : undefined);
    releaseMock.mockRejectedValue(new Error("release failed"));

    await expectRevocationError(revoke(), "audit_unavailable");
  });
});

describe("database mutation", () => {
  it("updates conditionally on ID, company and issued status, and confirms by the update", async () => {
    await revoke();

    const updates = calls.filter(isRevokeUpdate);
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toEqual({ status: "revoked", updated_at: expect.any(String) });
    expect(Number.isNaN(Date.parse(String(updates[0].payload?.updated_at)))).toBe(false);
    expect(updates[0].filters).toEqual([
      ["eq", "id", CERTIFICATE_ID],
      ["eq", "company_id", COMPANY_ID],
      ["eq", "status", "issued"],
    ]);
    expect(auditRows("Certificate Revoked")[0].metadata).toEqual({
      reasonCode: "issued_in_error",
      revocationConfirmedBy: "conditional_update",
    });
  });

  it.each([["commit_then_error"], ["throw-after-commit"]])(
    "confirms by read-back when the update reports %s but the row is revoked",
    async (mode) => {
      faultHook = (call) => {
        if (!isRevokeUpdate(call)) return undefined;
        if (mode === "commit_then_error") return "commit_then_error";
        stored().status = "revoked";
        return "throw";
      };

      const certificate = await revoke();

      expect(certificate).toEqual(expect.objectContaining({ id: CERTIFICATE_ID, status: "revoked" }));
      expect(auditRows("Certificate Revoked")[0].metadata).toEqual({
        reasonCode: "issued_in_error",
        revocationConfirmedBy: "reread",
      });
      expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ outcome: "revoke_ambiguous_recovered" }));
    }
  );

  it.each([["error"], ["noop"], ["throw"]])(
    "returns revocation_failed when the update reports %s and the read-back shows issued",
    async (fault) => {
      faultHook = (call) => (isRevokeUpdate(call) ? (fault as Fault) : undefined);

      const error = await expectRevocationError(revoke(), "revocation_failed");

      expect(error.certificateId).toBe(CERTIFICATE_ID);
      expect(error.message).not.toContain("statement timeout");
      expect(stored().status).toBe("issued");
      expect(auditRows("Certificate Revoked")).toEqual([]);
    }
  );

  it.each([["error"], ["throw"], ["noop"]])(
    "returns revocation_state_unknown when the update fails and the read-back reports %s",
    async (readBackFault) => {
      faultHook = (call) => {
        if (isRevokeUpdate(call)) return "commit_then_error";
        if (isReadBack(call)) return readBackFault as Fault;
        return undefined;
      };

      const error = await expectRevocationError(revoke(), "revocation_state_unknown");

      expect(error.certificateId).toBe(CERTIFICATE_ID);
      expect(auditRows("Certificate Revoked")).toEqual([]);
    }
  );

  it("returns revocation_state_unknown when the read-back shows an unexpected status", async () => {
    faultHook = (call) => {
      if (!isRevokeUpdate(call)) return undefined;
      stored().status = "failed";
      return "noop";
    };

    await expectRevocationError(revoke(), "revocation_state_unknown");
  });
});

describe("audit", () => {
  it("records the request before the update and the revocation after it, both by the signed-in admin", async () => {
    await revoke("requirements_not_met");

    const requested = events.indexOf("audit_logs:insert:Certificate Revocation Requested");
    const update = events.indexOf("certificates:update");
    const revoked = events.indexOf("audit_logs:insert:Certificate Revoked");
    expect(requested).toBeGreaterThan(events.indexOf("lock:acquire"));
    expect(requested).toBeLessThan(update);
    expect(update).toBeLessThan(revoked);
    expect(revoked).toBeLessThan(events.indexOf("lock:release"));

    expect(auditRows()).toEqual([
      {
        company_id: COMPANY_ID,
        user_id: ADMIN_ID,
        action: "Certificate Revocation Requested",
        entity_type: "certificate",
        entity_id: CERTIFICATE_ID,
        metadata: { reasonCode: "requirements_not_met" },
      },
      {
        company_id: COMPANY_ID,
        user_id: ADMIN_ID,
        action: "Certificate Revoked",
        entity_type: "certificate",
        entity_id: CERTIFICATE_ID,
        metadata: { reasonCode: "requirements_not_met", revocationConfirmedBy: "conditional_update" },
      },
    ]);
  });

  it.each([["error"], ["throw"]])("returns audit_unavailable and never updates when the request audit reports %s", async (fault) => {
    faultHook = (call) => (isAudit("Certificate Revocation Requested")(call) ? (fault as Fault) : undefined);

    const error = await expectRevocationError(revoke(), "audit_unavailable");

    expect(error.certificateId).toBeUndefined();
    expect(certificateWrites()).toEqual([]);
    expect(stored().status).toBe("issued");
    expect(locks.size).toBe(0);
  });

  it.each([["error"], ["throw"]])(
    "returns revoked_audit_incomplete with the certificate ID when the final audit reports %s",
    async (fault) => {
      faultHook = (call) => (isAudit("Certificate Revoked")(call) ? (fault as Fault) : undefined);

      const error = await expectRevocationError(revoke(), "revoked_audit_incomplete");

      expect(error.certificateId).toBe(CERTIFICATE_ID);
      expect(error.message).toContain("was revoked");
      expect(stored().status).toBe("revoked");
      expect(calls.filter(isRevokeUpdate)).toHaveLength(1);
      expect(auditRows().map((row) => row.action)).toEqual(["Certificate Revocation Requested"]);
    }
  );

  it("never stores a client-supplied or free-text reason", async () => {
    await revoke("other");

    for (const row of auditRows()) {
      expect(Object.keys(row.metadata as Row).sort()).toEqual(
        row.action === "Certificate Revoked" ? ["reasonCode", "revocationConfirmedBy"] : ["reasonCode"]
      );
      expect((row.metadata as Row).reasonCode).toBe("other");
      expect(row).not.toHaveProperty("metadata.reason");
    }
  });

  it("does not write a second audit trail for an already revoked certificate", async () => {
    await revoke();
    const afterFirst = auditRows().length;

    await expectRevocationError(revoke(), "already_revoked");

    expect(auditRows()).toHaveLength(afterFirst);
  });
});

describe("error reporting", () => {
  it("keeps Sentry tags free of identifiers across every reported revocation failure", async () => {
    const scenarios: Array<() => void> = [
      () => {
        faultHook = (call) => (call.table === "certificates" && call.op === "select" ? "error" : undefined);
      },
      () => {
        faultHook = (call) => (isAudit("Certificate Revocation Requested")(call) ? "error" : undefined);
      },
      () => {
        faultHook = (call) => (isRevokeUpdate(call) ? "error" : undefined);
      },
      () => {
        faultHook = (call) => (isRevokeUpdate(call) ? "commit_then_error" : isReadBack(call) ? "error" : undefined);
      },
      () => {
        faultHook = (call) => (isRevokeUpdate(call) ? "commit_then_error" : undefined);
      },
      () => {
        faultHook = (call) => (isAudit("Certificate Revoked")(call) ? "error" : undefined);
      },
    ];

    for (const setup of scenarios) {
      calls = [];
      db = { certificates: [certificateRow()], audit_logs: [] };
      setup();
      await revoke().catch(() => undefined);
    }

    expect(sentryMock.mock.calls.length).toBeGreaterThanOrEqual(scenarios.length);
    const identifiers = [CERTIFICATE_ID, COMPANY_ID, EMPLOYEE_ID, CAMPAIGN_ID, ADMIN_ID];
    for (const [, tags] of sentryMock.mock.calls) {
      for (const [key, value] of Object.entries(tags as Row)) {
        expect(ALLOWED_SENTRY_KEYS.has(key)).toBe(true);
        for (const identifier of identifiers) expect(String(value)).not.toContain(identifier);
      }
    }
    const outcomes = sentryMock.mock.calls.map(([, tags]) => (tags as Row).outcome);
    expect(outcomes).toEqual(expect.arrayContaining([
      "lookup_failed",
      "audit_unavailable",
      "revocation_failed",
      "revocation_state_unknown",
      "revoke_ambiguous_recovered",
      "revoked_audit_incomplete",
    ]));
  });

  it("gives every error code a fixed message that is never a raw database error", async () => {
    const codes: CertificateRevocationErrorCode[] = [
      "forbidden",
      "not_found",
      "invalid_reason_code",
      "already_revoked",
      "not_revocable",
      "operation_in_progress",
      "lookup_failed",
      "audit_unavailable",
      "revocation_failed",
      "revocation_state_unknown",
      "revoked_audit_incomplete",
    ];
    const cause = new Error("relation certificates 0xDEADBEEF");

    for (const code of codes) {
      const error = new CertificateRevocationError(code, {}, cause);
      expect(error.message).toBe(new CertificateRevocationError(code).message);
      expect(error.message).not.toContain("DEADBEEF");
      expect(JSON.stringify(error)).not.toContain("DEADBEEF");
    }
  });
});
