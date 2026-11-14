import { beforeEach, describe, expect, it, jest } from "@jest/globals";

type InsertResult = { data: unknown; error: { message: string; code?: string } | null };
const CREATED_AT = "2026-11-06T09:00:00.000Z";

const policyInserts: Array<Record<string, unknown>> = [];
const auditInserts: Array<Record<string, unknown>> = [];
const selectedColumns: string[] = [];
/** "echo" returns the inserted row as the database would; an InsertResult forces that result. */
const state: { policyResult: InsertResult | "echo"; auditError: { message: string } | null } = {
  policyResult: "echo",
  auditError: null,
};

function echoRow(row: Record<string, unknown>): InsertResult {
  return {
    data: {
      id: "policy-new",
      title: row.title,
      description: row.description,
      status: row.status,
      created_at: CREATED_AT,
      // Extra columns a misconfigured select might return must not leak out.
      company_id: row.company_id,
      created_by: row.created_by,
    },
    error: null,
  };
}
const mockReportServerError = jest.fn();

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table === "policies") {
        return {
          insert: (row: Record<string, unknown>) => {
            policyInserts.push(row);
            return {
              select: (columns: string) => {
                selectedColumns.push(columns);
                return { single: async () => (state.policyResult === "echo" ? echoRow(row) : state.policyResult) };
              },
            };
          },
        };
      }
      if (table === "audit_logs") {
        return {
          insert: async (row: Record<string, unknown>) => {
            auditInserts.push(row);
            return { error: state.auditError };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  },
}));

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: (...args: unknown[]) => mockReportServerError(...args),
}));

import {
  createCompanyPolicy,
  POLICY_DESCRIPTION_MAX_LENGTH,
  POLICY_TITLE_MAX_LENGTH,
  PolicyManagementError,
  validateCreatePolicyInput,
} from "./policy-management.service";

const ADMIN = { id: "admin-a", company_id: "company-a" };

async function expectInvalid(input: unknown, message?: RegExp) {
  const promise = createCompanyPolicy(ADMIN, input);
  await expect(promise).rejects.toBeInstanceOf(PolicyManagementError);
  await expect(promise).rejects.toMatchObject({ code: "invalid", ...(message ? { message: expect.stringMatching(message) } : {}) });
  expect(policyInserts).toHaveLength(0);
}

beforeEach(() => {
  policyInserts.length = 0;
  auditInserts.length = 0;
  selectedColumns.length = 0;
  state.auditError = null;
  state.policyResult = "echo";
  mockReportServerError.mockReset();
});

describe("createCompanyPolicy — server-controlled insert", () => {
  it("creates a draft policy owned by the verified admin's company and attributed to the admin", async () => {
    const pending = createCompanyPolicy(ADMIN, { title: "  Fire Safety  ", description: "  Evacuation and alarms  " });
    const policy = await pending;

    expect(policyInserts).toEqual([{
      company_id: "company-a",
      created_by: "admin-a",
      title: "Fire Safety",
      description: "Evacuation and alarms",
      status: "draft",
    }]);
    expect(selectedColumns).toEqual(["id, title, description, status, created_at"]);
    expect(policy).toEqual({ id: "policy-new", title: "Fire Safety", description: "Evacuation and alarms", status: "draft", created_at: CREATED_AT });
  });

  it("always inserts status draft", async () => {
    const pending = createCompanyPolicy(ADMIN, { title: "Hot Work" });
    await pending;
    expect(policyInserts[0].status).toBe("draft");
  });

  it.each([
    ["omitted", { title: "T" }],
    ["null", { title: "T", description: null }],
    ["empty", { title: "T", description: "" }],
    ["whitespace only", { title: "T", description: "  \n\t " }],
  ])("stores a %s description as null", async (_label, input) => {
    const pending = createCompanyPolicy(ADMIN, input);
    await pending;
    expect(policyInserts[0].description).toBeNull();
  });

  it("accepts a title and description at their maximum lengths", async () => {
    const pending = createCompanyPolicy(ADMIN, {
      title: "t".repeat(POLICY_TITLE_MAX_LENGTH),
      description: "d".repeat(POLICY_DESCRIPTION_MAX_LENGTH),
    });
    await pending;
    expect((policyInserts[0].title as string).length).toBe(200);
    expect((policyInserts[0].description as string).length).toBe(2000);
  });

  it("refuses an admin without a company or id before touching the database", async () => {
    await expect(createCompanyPolicy({ id: "admin-a", company_id: "" }, { title: "T" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(createCompanyPolicy({ id: "", company_id: "company-a" }, { title: "T" })).rejects.toMatchObject({ code: "forbidden" });
    expect(policyInserts).toHaveLength(0);
  });
});

describe("createCompanyPolicy — input validation", () => {
  it.each([
    ["null", null],
    ["an array", [{ title: "T" }]],
    ["a string", "Fire Safety"],
    ["a number", 42],
    ["undefined", undefined],
  ])("rejects %s as the body", async (_label, input) => {
    await expectInvalid(input, /JSON object/);
  });

  it.each([
    ["missing", {}],
    ["empty", { title: "" }],
    ["whitespace only", { title: "   " }],
    ["a number", { title: 123 }],
    ["an object", { title: { text: "T" } }],
    ["null", { title: null }],
    ["too long", { title: "t".repeat(POLICY_TITLE_MAX_LENGTH + 1) }],
  ])("rejects a title that is %s", async (_label, input) => {
    await expectInvalid(input, /title/);
  });

  it("measures the title length after trimming", async () => {
    const pending = createCompanyPolicy(ADMIN, { title: `  ${"t".repeat(POLICY_TITLE_MAX_LENGTH)}  ` });
    await expect(pending).resolves.toMatchObject({ id: "policy-new" });
  });

  it.each([
    ["a number", { title: "T", description: 5 }],
    ["an array", { title: "T", description: ["a"] }],
    ["a boolean", { title: "T", description: true }],
    ["too long", { title: "T", description: "d".repeat(POLICY_DESCRIPTION_MAX_LENGTH + 1) }],
  ])("rejects a description that is %s", async (_label, input) => {
    await expectInvalid(input, /description/);
  });

  it.each([
    "company_id", "companyId", "created_by", "createdBy", "status", "id", "created_at", "updated_at", "unexpected",
  ])("rejects the client-supplied field %s instead of ignoring it", async (field) => {
    await expectInvalid({ title: "T", [field]: "company-b" }, /cannot be set/);
  });

  it("rejects another company's id in the body even with a valid title", async () => {
    await expectInvalid({ title: "Fire Safety", company_id: "company-b", created_by: "admin-b", status: "active" });
  });

  it("never echoes input content in validation messages", () => {
    try {
      validateCreatePolicyInput({ title: "SECRET-TITLE", company_id: "SECRET-COMPANY" });
    } catch (error) {
      expect((error as Error).message).not.toMatch(/SECRET/);
    }
  });
});

describe("createCompanyPolicy — failures and audit", () => {
  it("throws a safe database error without leaking the database message, and writes no audit entry", async () => {
    state.policyResult = { data: null, error: { message: 'insert or update on table "policies" violates foreign key constraint', code: "23503" } };

    const promise = createCompanyPolicy(ADMIN, { title: "T" });
    await expect(promise).rejects.toMatchObject({ code: "database", message: "Could not create the policy." });
    await expect(promise).rejects.not.toMatchObject({ message: expect.stringMatching(/foreign key|policies/) });
    expect(auditInserts).toHaveLength(0);
  });

  it("treats a missing row as a database failure", async () => {
    state.policyResult = { data: null, error: null };
    await expect(createCompanyPolicy(ADMIN, { title: "T" })).rejects.toMatchObject({ code: "database" });
  });

  it("writes a Policy Created audit entry with IDs only", async () => {
    const pending = createCompanyPolicy(ADMIN, { title: "CONFIDENTIAL TITLE", description: "CONFIDENTIAL DESCRIPTION" });
    await pending;

    expect(auditInserts).toEqual([{
      company_id: "company-a",
      user_id: "admin-a",
      action: "Policy Created",
      entity_type: "policy",
      entity_id: "policy-new",
      metadata: { policyId: "policy-new", companyId: "company-a", createdBy: "admin-a" },
    }]);
    expect(JSON.stringify(auditInserts)).not.toMatch(/CONFIDENTIAL/);
  });

  it("keeps the created policy and reports, without content, when the audit write fails", async () => {
    state.auditError = { message: "audit insert failed" };
    const pending = createCompanyPolicy(ADMIN, { title: "CONFIDENTIAL TITLE" });

    await expect(pending).resolves.toMatchObject({ id: "policy-new", status: "draft" });
    expect(mockReportServerError).toHaveBeenCalledTimes(1);
    expect(mockReportServerError).toHaveBeenCalledWith(
      { message: "audit insert failed" },
      { component: "policies", operation: "write_audit_log", failure_scope: "best_effort" },
    );
    expect(JSON.stringify(mockReportServerError.mock.calls)).not.toMatch(/CONFIDENTIAL/);
  });
});
