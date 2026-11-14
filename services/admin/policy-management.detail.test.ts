import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// The service-role client must never be used for page reads.
const mockServiceRoleFrom = jest.fn();
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: (...args: unknown[]) => mockServiceRoleFrom(...args) },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import * as employeeManagement from "@/services/admin/employee-management.service";
import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import { getCompanyPolicyDetail, PolicyManagementError } from "./policy-management.service";

type QueryResult = { data: unknown; error: { message: string } | null };
type Call = { table: string; method: string; args: unknown[] };

const POLICY_ID = "11111111-1111-4111-8111-111111111111";
const calls: Call[] = [];
const results: Record<string, QueryResult> = {};

/** A fake RLS-scoped client that records every builder call per table. */
function userClient() {
  return {
    from: (table: string) => {
      calls.push({ table, method: "from", args: [] });
      const builder = {
        select: (...args: unknown[]) => {
          calls.push({ table, method: "select", args });
          return builder;
        },
        eq: (...args: unknown[]) => {
          calls.push({ table, method: "eq", args });
          return builder;
        },
        order: (...args: unknown[]) => {
          calls.push({ table, method: "order", args });
          return Promise.resolve(results[table]);
        },
        maybeSingle: () => {
          calls.push({ table, method: "maybeSingle", args: [] });
          return Promise.resolve(results[table]);
        },
      };
      return builder;
    },
  };
}

const getCompanyAdminSupabase = jest.spyOn(employeeManagement, "getCompanyAdminSupabase");
const callsFor = (table: string, method: string) => calls.filter((call) => call.table === table && call.method === method);

const policy = { id: POLICY_ID, title: "Fire Safety", description: "Evacuation", status: "draft", created_at: "2026-11-06T09:00:00.000Z" };
const newer = { id: "d2", file_name: "fire-v2.pdf", file_type: "application/pdf", file_size: 2048, processing_status: "ready", created_at: "2026-11-06T10:00:00.000Z" };
const older = { id: "d1", file_name: "fire.docx", file_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", file_size: 1024, processing_status: "failed", created_at: "2026-11-06T09:30:00.000Z" };

beforeEach(() => {
  calls.length = 0;
  mockServiceRoleFrom.mockReset();
  results.policies = { data: policy, error: null };
  results.policy_documents = { data: [newer, older], error: null };
  getCompanyAdminSupabase.mockReset();
  getCompanyAdminSupabase.mockResolvedValue({
    supabase: userClient(),
    profile: { id: "admin-a", company_id: "company-a", role: "admin", first_name: "A", last_name: "Admin", avatar_url: null },
  } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
});

describe("getCompanyPolicyDetail", () => {
  it("returns the policy and its documents, read through the RLS-scoped client only", async () => {
    await expect(getCompanyPolicyDetail(POLICY_ID)).resolves.toEqual({ policy, documents: [newer, older] });
    expect(getCompanyAdminSupabase).toHaveBeenCalledTimes(1);
    expect(mockServiceRoleFrom).not.toHaveBeenCalled();
  });

  it("filters the policy by id and by the verified company", async () => {
    await getCompanyPolicyDetail(POLICY_ID);

    expect(callsFor("policies", "eq").map((call) => call.args)).toEqual([["id", POLICY_ID], ["company_id", "company-a"]]);
    expect(callsFor("policies", "maybeSingle")).toHaveLength(1);
  });

  it("filters documents by the policy and by the verified company, newest first", async () => {
    await getCompanyPolicyDetail(POLICY_ID);

    expect(callsFor("policy_documents", "eq").map((call) => call.args)).toEqual([["policy_id", POLICY_ID], ["company_id", "company-a"]]);
    expect(callsFor("policy_documents", "order").map((call) => call.args)).toEqual([["created_at", { ascending: false }]]);
  });

  it("selects only metadata columns, never extracted text or storage paths", async () => {
    await getCompanyPolicyDetail(POLICY_ID);

    expect(callsFor("policies", "select").map((call) => call.args)).toEqual([["id, title, description, status, created_at"]]);
    expect(callsFor("policy_documents", "select").map((call) => call.args)).toEqual([["id, file_name, file_type, file_size, processing_status, created_at, processing_started_at"]]);
    const selected = calls.filter((call) => call.method === "select").flatMap((call) => call.args).join(",");
    expect(selected).not.toMatch(/extracted_text|storage_path|\*/);
  });

  it.each([
    ["not a UUID", "policy-1"],
    ["a path traversal", "../11111111-1111-4111-8111-111111111111"],
    ["an empty string", ""],
    ["a UUID with a suffix", `${POLICY_ID}x`],
    ["a SQL fragment", "' or 1=1 --"],
  ])("returns not_found for %s without querying", async (_label, id) => {
    await expect(getCompanyPolicyDetail(id)).rejects.toMatchObject({ code: "not_found" });
    expect(calls).toHaveLength(0);
  });

  it("returns the same not_found for another company's policy (no row under the company filter)", async () => {
    results.policies = { data: null, error: null };

    const promise = getCompanyPolicyDetail(POLICY_ID);
    await expect(promise).rejects.toBeInstanceOf(PolicyManagementError);
    await expect(promise).rejects.toMatchObject({ code: "not_found", message: "Policy not found." });
    expect(callsFor("policy_documents", "from")).toHaveLength(0);
  });

  it("returns an empty document list when the policy has no documents", async () => {
    results.policy_documents = { data: [], error: null };
    await expect(getCompanyPolicyDetail(POLICY_ID)).resolves.toEqual({ policy, documents: [] });
    results.policy_documents = { data: null, error: null };
    await expect(getCompanyPolicyDetail(POLICY_ID)).resolves.toEqual({ policy, documents: [] });
  });

  it.each(["policies", "policy_documents"])("throws a safe database error when the %s query fails", async (table) => {
    results[table] = { data: null, error: { message: 'connection to "db.internal" failed' } };

    const promise = getCompanyPolicyDetail(POLICY_ID);
    await expect(promise).rejects.toMatchObject({ code: "database" });
    await expect(promise).rejects.not.toMatchObject({ message: expect.stringMatching(/db\.internal/) });
  });

  it.each(["unauthenticated", "forbidden"] as const)("passes through a %s access error before validating or querying", async (reason) => {
    getCompanyAdminSupabase.mockRejectedValue(new EmployeeAccessError(reason));

    await expect(getCompanyPolicyDetail("not-a-uuid")).rejects.toMatchObject({ reason });
    expect(calls).toHaveLength(0);
  });
});
