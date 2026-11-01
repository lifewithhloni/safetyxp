// Characterisation tests for issueCertificate.
// These pin the CURRENT behaviour, including known defects (marked "KNOWN DEFECT"),
// so a later refactor of the issuance pipeline cannot change it unnoticed.
// They are not desired-behaviour tests: when a defect is fixed on purpose, update
// the matching test in the same commit.
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { dispatchNotificationEvent } from "@/services/notifications/event.service";
import { generateCertificatePdf } from "./certificate-generation.service";
import { storeCertificate } from "./certificate-storage.service";
import { issueCertificate } from "./certificate.service";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

jest.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: jest.fn(),
  getCurrentProfile: jest.fn(),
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

jest.mock("./certificate-storage.service", () => ({
  storeCertificate: jest.fn(),
  getSignedCertificateDownloadUrl: jest.fn(),
}));

jest.mock("./certificate-generation.service", () => {
  const actual = jest.requireActual("./certificate-generation.service") as Record<string, unknown>;
  return { ...actual, generateCertificatePdf: jest.fn() };
});

type Row = Record<string, unknown>;
type DbError = { message: string; code: string };
type Outcome = { rows?: Row[]; error?: DbError };
type Call = {
  table: string;
  op: "select" | "insert" | "update";
  payload?: Row;
  filters: Array<[string, string, unknown]>;
  terminal: "await" | "single" | "maybeSingle";
};

// Mirrors PostgREST semantics for the terminals issueCertificate uses.
function toResult(call: Call, outcome: Outcome) {
  if (outcome.error) {
    return { data: null, error: outcome.error };
  }
  const rows = outcome.rows ?? [];
  if (call.terminal === "await") {
    return { data: rows, error: null };
  }
  if (call.terminal === "maybeSingle") {
    if (rows.length === 0) return { data: null, error: null };
    if (rows.length === 1) return { data: rows[0], error: null };
    return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
  }
  if (rows.length === 1) return { data: rows[0], error: null };
  return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
}

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const EMPLOYEE_ID = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN_ID = "33333333-3333-4333-8333-333333333333";
const PDF_BYTES = new Uint8Array([37, 80, 68, 70]);
const DAY_MS = 24 * 60 * 60 * 1000;

type Scenario = {
  campaign: Row | null;
  participant: Row | null;
  missions: Row[];
  progress: Row[];
  existing: Outcome;
  insertError?: DbError;
  profile: Row | null;
  company: Row | null;
  finalUpdateError?: DbError;
};

let scenario: Scenario;
let calls: Call[];
let insertedRow: Row | null;

function baseCampaign(overrides: Row = {}): Row {
  return {
    id: CAMPAIGN_ID,
    company_id: COMPANY_ID,
    name: "Fire Safety",
    required_lesson_completion: true,
    required_quiz_completion: false,
    required_scenario_completion: true,
    requires_final_assessment: false,
    minimum_quiz_score: 80,
    minimum_final_assessment_score: 80,
    certificate_expiry_days: 30,
    ...overrides,
  };
}

function respond(call: Call): Outcome {
  const { table, op, payload } = call;
  if (table === "campaigns" && op === "select") return { rows: scenario.campaign ? [scenario.campaign] : [] };
  if (table === "campaign_participants" && op === "select") return { rows: scenario.participant ? [scenario.participant] : [] };
  if (table === "daily_missions" && op === "select") return { rows: scenario.missions };
  if (table === "mission_progress" && op === "select") return { rows: scenario.progress };
  if (table === "profiles" && op === "select") return { rows: scenario.profile ? [scenario.profile] : [] };
  if (table === "companies" && op === "select") return { rows: scenario.company ? [scenario.company] : [] };
  if (table === "audit_logs" && op === "insert") return { rows: [] };
  if (table === "certificates" && op === "select") return scenario.existing;
  if (table === "certificates" && op === "insert") {
    if (scenario.insertError) return { error: scenario.insertError };
    insertedRow = { ...(payload as Row), created_at: new Date().toISOString() };
    return { rows: [insertedRow] };
  }
  if (table === "certificates" && op === "update") {
    if (payload?.status === "issued" && scenario.finalUpdateError) return { error: scenario.finalUpdateError };
    return { rows: [{ ...(insertedRow ?? {}), ...(payload as Row) }] };
  }
  throw new Error(`Unexpected ${op} on ${table}`);
}

function createBuilder(table: string) {
  const call: Call = { table, op: "select", filters: [], terminal: "await" };
  const settle = () => {
    calls.push(call);
    return Promise.resolve(toResult(call, respond(call)));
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

function auditActions() {
  return callsFor("audit_logs", "insert").map((call) => call.payload?.action);
}

const pdfMock = generateCertificatePdf as unknown as jest.Mock<(...args: unknown[]) => Promise<Uint8Array>>;
const storeMock = storeCertificate as unknown as jest.Mock<(...args: unknown[]) => Promise<{ storagePath: string }>>;
const dispatchMock = dispatchNotificationEvent as unknown as jest.Mock;

const originalSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;

beforeEach(() => {
  jest.clearAllMocks();
  calls = [];
  insertedRow = null;
  delete process.env.NEXT_PUBLIC_SITE_URL;
  scenario = {
    campaign: baseCampaign(),
    participant: { status: "completed", completion_percentage: 100 },
    missions: [],
    progress: [],
    existing: { rows: [] },
    profile: { first_name: "Thandi", last_name: "Mokoena" },
    company: { name: "Example Co" },
  };
  (supabaseAdmin.from as unknown as jest.Mock).mockImplementation((table: unknown) => createBuilder(table as string));
  pdfMock.mockResolvedValue(PDF_BYTES);
  storeMock.mockImplementation(async (id: unknown, companyId: unknown) => ({
    storagePath: `company/${companyId}/certificates/${id}.pdf`,
  }));
});

afterEach(() => {
  if (originalSiteUrl === undefined) {
    delete process.env.NEXT_PUBLIC_SITE_URL;
  } else {
    process.env.NEXT_PUBLIC_SITE_URL = originalSiteUrl;
  }
});

describe("issueCertificate characterisation", () => {
  it("T1: throws when the campaign is not found and writes nothing", async () => {
    scenario.campaign = null;

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow("Campaign not found for eligibility.");

    expect(calls.filter((call) => call.op !== "select")).toHaveLength(0);
    expect(pdfMock).not.toHaveBeenCalled();
    expect(storeMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("T2: returns issued:false with reasons for an ineligible employee and writes nothing", async () => {
    scenario.participant = { status: "assigned", completion_percentage: 0 };

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result).toEqual({
      issued: false,
      reasons: ["Campaign participant is not completed."],
      certificate: null,
    });
    expect(callsFor("certificates", "select")).toHaveLength(0);
    expect(callsFor("certificates", "insert")).toHaveLength(0);
    expect(callsFor("audit_logs", "insert")).toHaveLength(0);
    expect(storeMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("T3: treats a completed participant with no missions and no required quiz as eligible and dispatches one CertificateEligible event", async () => {
    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result.issued).toBe(true);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      id: `evt-certificate-eligible-${CAMPAIGN_ID}-${EMPLOYEE_ID}`,
      eventType: "CertificateEligible",
      companyId: COMPANY_ID,
    }));
  });

  it("T4: rejects a required quiz with no recorded scores using the minimum quiz score reason", async () => {
    scenario.campaign = baseCampaign({ required_quiz_completion: true });

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result.issued).toBe(false);
    expect(result.reasons).toEqual(["Minimum quiz score of 80% not met."]);
    expect(callsFor("certificates", "insert")).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["T5", "issued"],
    ["T6", "eligible"],
    ["T7", "generating"],
  ])("%s: returns an existing %s certificate as issued:true without inserting", async (_id, status) => {
    const existing = { id: "existing-certificate", status, company_id: COMPANY_ID, employee_id: EMPLOYEE_ID, campaign_id: CAMPAIGN_ID };
    scenario.existing = { rows: [existing] };

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(result).toEqual({ issued: true, reasons: [], certificate: existing });
    expect(callsFor("certificates", "insert")).toHaveLength(0);
    expect(callsFor("audit_logs", "insert")).toHaveLength(0);
    expect(pdfMock).not.toHaveBeenCalled();
    expect(storeMock).not.toHaveBeenCalled();

    const [lookup] = callsFor("certificates", "select");
    expect(lookup.terminal).toBe("maybeSingle");
    expect(lookup.filters).toEqual([
      ["eq", "company_id", COMPANY_ID],
      ["eq", "employee_id", EMPLOYEE_ID],
      ["eq", "campaign_id", CAMPAIGN_ID],
      ["in", "status", ["issued", "eligible", "generating"]],
    ]);
  });

  it("T8 (KNOWN DEFECT): ignores a duplicate-lookup error from multiple active rows and inserts another certificate", async () => {
    scenario.existing = {
      rows: [
        { id: "active-1", status: "issued" },
        { id: "active-2", status: "issued" },
      ],
    };

    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    expect(callsFor("certificates", "insert")).toHaveLength(1);
    expect(result.issued).toBe(true);
    expect(result.certificate).toEqual(expect.objectContaining({ id: insertedRow?.id, status: "issued" }));
  });

  describe("T9: inserted draft row", () => {
    it("creates a generating row with the campaign company, identifiers and expiry from certificate_expiry_days", async () => {
      await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

      const [insert] = callsFor("certificates", "insert");
      const draft = insert.payload as Row;
      expect(draft).toEqual(expect.objectContaining({
        company_id: COMPANY_ID,
        employee_id: EMPLOYEE_ID,
        campaign_id: CAMPAIGN_ID,
        status: "generating",
        storage_path: null,
      }));
      expect(draft.id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
      expect(draft.certificate_number).toEqual(expect.stringMatching(/^SXP-\d{4}-[0-9A-F]{8}$/));
      expect(draft.verification_code).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{32}$/));
      const issuedAt = Date.parse(draft.issued_at as string);
      expect(Math.abs(issuedAt - Date.now())).toBeLessThan(60_000);
      expect(Date.parse(draft.expires_at as string) - issuedAt).toBe(30 * DAY_MS);
    });

    it("uses the 365-day default expiry when certificate_expiry_days is null", async () => {
      scenario.campaign = baseCampaign({ certificate_expiry_days: null });

      await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

      const draft = callsFor("certificates", "insert")[0].payload as Row;
      expect(Date.parse(draft.expires_at as string) - Date.parse(draft.issued_at as string)).toBe(365 * DAY_MS);
    });

    it("sets no expiry when certificate_expiry_days is 0", async () => {
      scenario.campaign = baseCampaign({ certificate_expiry_days: 0 });

      await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

      const draft = callsFor("certificates", "insert")[0].payload as Row;
      expect(draft.expires_at).toBeNull();
    });

    it("throws the insert error and makes no audit, PDF or storage calls when the draft insert fails", async () => {
      scenario.insertError = { code: "23505", message: "duplicate key value violates unique constraint" };

      await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow("duplicate key value violates unique constraint");

      expect(callsFor("audit_logs", "insert")).toHaveLength(0);
      expect(pdfMock).not.toHaveBeenCalled();
      expect(storeMock).not.toHaveBeenCalled();
    });
  });

  it("T10 (KNOWN DEFECT): records the employee, not the initiating actor, on the start audit entry", async () => {
    await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    const [start] = callsFor("audit_logs", "insert");
    expect(start.payload).toEqual({
      company_id: COMPANY_ID,
      user_id: EMPLOYEE_ID,
      action: "Certificate Generation Started",
      entity_type: "certificate",
      entity_id: insertedRow?.id,
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID },
    });
  });

  describe("T11: PDF generation inputs", () => {
    it("passes trusted names, identifiers, dates and a verification URL built from NEXT_PUBLIC_SITE_URL", async () => {
      process.env.NEXT_PUBLIC_SITE_URL = "https://app.example.test/";

      await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

      expect(pdfMock).toHaveBeenCalledTimes(1);
      expect(pdfMock).toHaveBeenCalledWith({
        employeeName: "Thandi Mokoena",
        campaignName: "Fire Safety",
        companyName: "Example Co",
        certificateNumber: insertedRow?.certificate_number,
        verificationCode: insertedRow?.verification_code,
        issuedAt: insertedRow?.issued_at,
        expiresAt: insertedRow?.expires_at,
        verificationUrl: `https://app.example.test/verify/${insertedRow?.verification_code}`,
      });
    });

    it("falls back to 'Employee', 'SafetyXP' and http://localhost:3000 when names and the site URL are missing", async () => {
      scenario.profile = null;
      scenario.company = null;

      await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

      expect(pdfMock).toHaveBeenCalledWith(expect.objectContaining({
        employeeName: "Employee",
        companyName: "SafetyXP",
        verificationUrl: `http://localhost:3000/verify/${insertedRow?.verification_code}`,
      }));
    });
  });

  it("T12: stores the PDF, marks the row issued with its storage path and writes the success audit", async () => {
    const result = await issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID);

    const certificateId = insertedRow?.id;
    const storagePath = `company/${COMPANY_ID}/certificates/${certificateId}.pdf`;
    expect(storeMock).toHaveBeenCalledWith(certificateId, COMPANY_ID, PDF_BYTES);

    const updates = callsFor("certificates", "update");
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toEqual(expect.objectContaining({ status: "issued", storage_path: storagePath }));
    expect(updates[0].filters).toEqual([["eq", "id", certificateId]]);
    expect(updates[0].terminal).toBe("single");

    expect(result).toEqual({
      issued: true,
      reasons: [],
      certificate: expect.objectContaining({ id: certificateId, status: "issued", storage_path: storagePath }),
    });
    expect(auditActions()).toEqual(["Certificate Generation Started", "Certificate Generated"]);
    expect(callsFor("audit_logs", "insert")[1].payload).toEqual(expect.objectContaining({
      user_id: EMPLOYEE_ID,
      entity_id: certificateId,
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID, status: "issued" },
    }));
  });

  it.each([
    ["PDF generation", () => pdfMock.mockRejectedValueOnce(new Error("pdf exploded")), "pdf exploded", false],
    ["storage upload", () => storeMock.mockRejectedValueOnce(new Error("Failed to store certificate: bucket offline")), "Failed to store certificate: bucket offline", true],
  ])("T13: on %s failure marks the row failed, writes the failure audit and propagates the error", async (_stage, arrange, message, uploadAttempted) => {
    arrange();

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow(message);

    expect(storeMock).toHaveBeenCalledTimes(uploadAttempted ? 1 : 0);
    const updates = callsFor("certificates", "update");
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toEqual(expect.objectContaining({ status: "failed" }));
    expect(updates[0].filters).toEqual([["eq", "id", insertedRow?.id]]);
    expect(updates[0].terminal).toBe("await");
    expect(auditActions()).toEqual(["Certificate Generation Started", "Certificate Generation Failed"]);
    expect(callsFor("audit_logs", "insert")[1].payload).toEqual(expect.objectContaining({
      user_id: EMPLOYEE_ID,
      entity_id: insertedRow?.id,
      metadata: { campaignId: CAMPAIGN_ID, employeeId: EMPLOYEE_ID, error: message },
    }));
  });

  it("T14 (KNOWN DEFECT): when the final update fails the row is marked failed but the uploaded PDF is left in storage", async () => {
    scenario.finalUpdateError = { code: "57014", message: "canceling statement due to statement timeout" };

    await expect(issueCertificate(CAMPAIGN_ID, EMPLOYEE_ID)).rejects.toThrow("canceling statement due to statement timeout");

    expect(storeMock).toHaveBeenCalledTimes(1);
    const updates = callsFor("certificates", "update");
    expect(updates.map((call) => call.payload?.status)).toEqual(["issued", "failed"]);
    expect(auditActions()).toEqual(["Certificate Generation Started", "Certificate Generation Failed"]);
    // No cleanup path exists: the only storage interaction is the upload itself. supabaseAdmin
    // exposes no storage client in this test, so any attempted removal would have thrown.
    expect(Object.keys(supabaseAdmin)).toEqual(["from"]);
  });
});
