// Shared issuance lock behaviour for issueCertificate. The lock functions are mocked so each
// test can grant, refuse or fail acquisition and release; a shared event log records the
// order of lock and database operations.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { reportServerError } from "@/lib/security/sentry-server";
import { acquireCronLock, releaseCronLock } from "@/services/automation/scheduler.service";
import { generateCertificatePdf } from "./certificate-generation.service";
import { storeCertificate } from "./certificate-storage.service";
import {
  CertificateOperationInProgressError,
  generateAndPersistCertificate,
  issueCertificate,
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
  return { ...actual, storeCertificate: jest.fn(), removeCertificateObject: jest.fn() };
});

jest.mock("./certificate-generation.service", () => {
  const actual = jest.requireActual("./certificate-generation.service") as Record<string, unknown>;
  return { ...actual, generateCertificatePdf: jest.fn() };
});

type Row = Record<string, unknown>;
type DbError = { message: string; code: string };
type Call = { table: string; op: "select" | "insert" | "update"; payload?: Row; terminal: "await" | "single" | "maybeSingle" };

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN_ID = "33333333-3333-4333-8333-333333333333";
const LOCK_NAME = `certificate-issuance:${COMPANY_ID}:${EMPLOYEE_ID}:${CAMPAIGN_ID}`;
const LOCK_TTL_MS = 5 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALLOWED_SENTRY_KEYS = new Set([
  "component", "operation", "failure_scope", "job_name", "channel", "provider", "file_type",
  "outcome", "error_code", "attempt", "runtime", "job_id", "attempt_id",
]);

let events: string[];
let calls: Call[];
let insertedRow: Row | null;
let scenario: {
  campaign: Row | null;
  participant: Row | null;
  existing: Row[];
  insertError?: DbError;
  finalUpdateError?: DbError;
};

function toResult(call: Call, rows: Row[], error?: DbError) {
  if (error) return { data: null, error };
  if (call.terminal === "await") return { data: rows, error: null };
  if (rows.length === 1) return { data: rows[0], error: null };
  if (rows.length === 0 && call.terminal === "maybeSingle") return { data: null, error: null };
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

function respond(call: Call) {
  const { table, op, payload } = call;
  if (table === "campaigns") return toResult(call, scenario.campaign ? [scenario.campaign] : []);
  if (table === "campaign_participants") return toResult(call, scenario.participant ? [scenario.participant] : []);
  if (table === "daily_missions" || table === "mission_progress") return toResult(call, []);
  if (table === "profiles") return toResult(call, [{ first_name: "Thandi", last_name: "Mokoena" }]);
  if (table === "companies") return toResult(call, [{ name: "Example Co" }]);
  if (table === "audit_logs") return toResult(call, []);
  if (table === "certificates" && op === "select") return toResult(call, scenario.existing);
  if (table === "certificates" && op === "insert") {
    if (scenario.insertError) return toResult(call, [], scenario.insertError);
    insertedRow = { ...(payload as Row) };
    return toResult(call, [insertedRow]);
  }
  if (table === "certificates" && op === "update") {
    if (payload?.status === "issued" && scenario.finalUpdateError) return toResult(call, [], scenario.finalUpdateError);
    insertedRow = { ...(insertedRow ?? {}), ...(payload as Row) };
    return toResult(call, [insertedRow]);
  }
  throw new Error(`Unexpected ${op} on ${table}`);
}

function createBuilder(table: string) {
  const call: Call = { table, op: "select", terminal: "await" };
  const settle = () => {
    calls.push(call);
    events.push(`${table}:${call.op}`);
    return Promise.resolve(respond(call));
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
    eq: () => builder,
    in: () => builder,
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

const acquireMock = acquireCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const releaseMock = releaseCronLock as unknown as jest.Mock<(...args: unknown[]) => Promise<boolean>>;
const pdfMock = generateCertificatePdf as unknown as jest.Mock<(...args: unknown[]) => Promise<Uint8Array>>;
const storeMock = storeCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<{ storagePath: string }>>;
const sentryMock = reportServerError as unknown as jest.Mock;

function certificateWrites() {
  return calls.filter((call) => call.table === "certificates" && call.op !== "select");
}

beforeEach(() => {
  jest.clearAllMocks();
  events = [];
  calls = [];
  insertedRow = null;
  scenario = {
    campaign: {
      id: CAMPAIGN_ID,
      company_id: COMPANY_ID,
      name: "Fire Safety",
      required_quiz_completion: false,
      certificate_expiry_days: 30,
    },
    participant: { status: "completed", completion_percentage: 100 },
    existing: [],
  };
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => createBuilder(table as string));
  acquireMock.mockImplementation(async (name: unknown, ttl: unknown, token: unknown) => {
    events.push("lock:acquire");
    return { acquired: true, jobName: name, ownerToken: token, leaseExpiresAt: String(ttl) };
  });
  releaseMock.mockImplementation(async () => {
    events.push("lock:release");
    return true;
  });
  pdfMock.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
  storeMock.mockImplementation(async (id: unknown, companyId: unknown) => {
    events.push("storage:upload");
    return { storagePath: `company/${companyId}/certificates/${id}.pdf` };
  });
});

describe("issueCertificate shared issuance lock", () => {
  it("acquires the exact lock name with a UUID token and the five-minute lease, then releases it with the same token", async () => {
    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result).toEqual({ issued: true, reasons: [], certificate: expect.objectContaining({ status: "issued" }) });
    expect(acquireMock).toHaveBeenCalledTimes(1);
    const [name, ttl, token] = acquireMock.mock.calls[0] as [string, number, string];
    expect(name).toBe(LOCK_NAME);
    expect(ttl).toBe(LOCK_TTL_MS);
    expect(token).toMatch(UUID_PATTERN);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(LOCK_NAME, token);
  });

  it("uses a fresh token for each issuance", async () => {
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    const tokens = acquireMock.mock.calls.map((call) => call[2]);
    expect(new Set(tokens).size).toBe(2);
  });

  it("evaluates eligibility before acquiring and holds the lock around the duplicate check and all writes", async () => {
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    const acquireAt = events.indexOf("lock:acquire");
    const releaseAt = events.indexOf("lock:release");
    expect(events.indexOf("campaigns:select")).toBeLessThan(acquireAt);
    expect(events.indexOf("campaign_participants:select")).toBeLessThan(acquireAt);
    expect(events.indexOf("certificates:select")).toBeGreaterThan(acquireAt);
    expect(events.indexOf("certificates:insert")).toBeGreaterThan(acquireAt);
    expect(events.indexOf("storage:upload")).toBeGreaterThan(acquireAt);
    expect(events.lastIndexOf("certificates:update")).toBeLessThan(releaseAt);
    expect(events.lastIndexOf("audit_logs:insert")).toBeLessThan(releaseAt);
    expect(releaseAt).toBe(events.length - 1);
  });

  it.each([
    ["the employee is not eligible", () => {
      scenario.participant = { status: "assigned", completion_percentage: 0 };
    }],
    ["the campaign is not found", () => {
      scenario.campaign = null;
    }],
  ])("does not acquire a lock when %s", async (_label, arrange) => {
    arrange();

    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID).catch(() => undefined);

    expect(acquireMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
    expect(certificateWrites()).toHaveLength(0);
  });

  it("releases the lock when an existing certificate is returned early", async () => {
    const existing = { id: "existing", status: "issued" };
    scenario.existing = [existing];

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result).toEqual({ issued: true, reasons: [], certificate: existing });
    expect(certificateWrites()).toHaveLength(0);
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("throws the typed error on lock collision without reading, writing, generating or releasing", async () => {
    acquireMock.mockImplementationOnce(async () => ({ acquired: false }));

    const error = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CertificateOperationInProgressError);
    expect(calls.filter((call) => call.table === "certificates")).toHaveLength(0);
    expect(calls.filter((call) => call.table === "audit_logs")).toHaveLength(0);
    expect(pdfMock).not.toHaveBeenCalled();
    expect(storeMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("fails closed when lock acquisition hits a database error", async () => {
    const lockError = { code: "42501", message: "permission denied for table cron_job_locks" };
    acquireMock.mockImplementationOnce(async () => {
      throw lockError;
    });

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toBe(lockError);
    expect(calls.filter((call) => call.table === "certificates")).toHaveLength(0);
    expect(pdfMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the draft insert fails", () => {
      scenario.insertError = { code: "23505", message: "duplicate certificate number" };
    }, "duplicate certificate number"],
    ["PDF generation fails", () => {
      pdfMock.mockRejectedValueOnce(new Error("pdf exploded"));
    }, "pdf exploded"],
    ["the upload fails", () => {
      storeMock.mockRejectedValueOnce(new Error("Failed to store certificate: bucket offline"));
    }, "Failed to store certificate: bucket offline"],
    ["the final database update fails", () => {
      scenario.finalUpdateError = { code: "57014", message: "statement timeout" };
    }, "statement timeout"],
  ])("releases the lock and rethrows the original error when %s", async (_label, arrange, message) => {
    arrange();

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow(message);

    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(LOCK_NAME, acquireMock.mock.calls[0][2]);
    expect(sentryMock).not.toHaveBeenCalled();
  });

  it("keeps a successful result and reports when release throws", async () => {
    releaseMock.mockImplementationOnce(async () => {
      throw new Error("connection failure");
    });

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result.issued).toBe(true);
    expect(sentryMock).toHaveBeenCalledTimes(1);
    expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), {
      component: "certificates",
      operation: "issuance_lock",
      outcome: "lock_release_failed",
    });
  });

  it("keeps a successful result and reports when the lock was no longer held at release", async () => {
    releaseMock.mockImplementationOnce(async () => false);

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result.issued).toBe(true);
    expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ outcome: "lock_not_held_at_release" }));
  });

  it("keeps the original task error when release also fails", async () => {
    pdfMock.mockRejectedValueOnce(new Error("pdf exploded"));
    releaseMock.mockImplementationOnce(async () => {
      throw new Error("connection failure");
    });

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow("pdf exploded");
    expect(sentryMock).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ outcome: "lock_release_failed" }));
  });

  it("keeps the result when Sentry reporting itself throws during a release failure", async () => {
    releaseMock.mockImplementationOnce(async () => {
      throw new Error("connection failure");
    });
    sentryMock.mockImplementationOnce(() => {
      throw new Error("sentry unavailable");
    });

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).resolves.toEqual(expect.objectContaining({ issued: true }));
  });

  it("sends only allowed Sentry tag keys and no identifiers", async () => {
    releaseMock.mockImplementationOnce(async () => {
      throw new Error("connection failure");
    });
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);
    releaseMock.mockImplementationOnce(async () => false);
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(sentryMock).toHaveBeenCalledTimes(2);
    const identifiers = [COMPANY_ID, EMPLOYEE_ID, CAMPAIGN_ID, LOCK_NAME, ...acquireMock.mock.calls.map((call) => String(call[2]))];
    for (const [, tags] of sentryMock.mock.calls as Array<[unknown, Record<string, unknown>]>) {
      for (const [key, value] of Object.entries(tags)) {
        expect(ALLOWED_SENTRY_KEYS.has(key)).toBe(true);
        expect(identifiers).not.toContain(String(value));
        expect(String(value)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
      }
    }
  });

  it("acquires exactly once per issuance and the generation helper never acquires a lock", async () => {
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);
    expect(acquireMock).toHaveBeenCalledTimes(1);

    acquireMock.mockClear();
    releaseMock.mockClear();
    await generateAndPersistCertificate({
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      campaignId: CAMPAIGN_ID,
      campaignName: "Fire Safety",
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
      auditActorId: EMPLOYEE_ID,
    });

    expect(acquireMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });
});
