import { beforeEach, describe, expect, it, jest } from "@jest/globals";

// The service-role client and Sentry must never be touched by directory reads.
const mockServiceRoleFrom = jest.fn();
jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: (...args: unknown[]) => mockServiceRoleFrom(...args) },
}));
jest.mock("@/lib/security/sentry-server", () => ({ reportServerError: jest.fn() }));

import * as employeeManagement from "@/services/admin/employee-management.service";
import { EmployeeAccessError } from "@/services/admin/employee-management.service";
import { listCompanyPolicies, PolicyManagementError } from "./policy-management.service";

type QueryResult = { data: unknown; error: { message: string } | null };

const calls: Array<{ method: string; args: unknown[] }> = [];
const result: { current: QueryResult } = { current: { data: [], error: null } };

/** Records every builder call made on the user's RLS-scoped client. */
function userClient() {
  const builder = {
    select: (...args: unknown[]) => {
      calls.push({ method: "select", args });
      return builder;
    },
    eq: (...args: unknown[]) => {
      calls.push({ method: "eq", args });
      return builder;
    },
    order: (...args: unknown[]) => {
      calls.push({ method: "order", args });
      return Promise.resolve(result.current);
    },
  };
  return {
    from: (table: string) => {
      calls.push({ method: "from", args: [table] });
      return builder;
    },
  };
}

const getCompanyAdminSupabase = jest.spyOn(employeeManagement, "getCompanyAdminSupabase");

const policyA = { id: "policy-2", title: "Hot Work", description: null, status: "active", created_at: "2026-11-05T10:00:00.000Z" };
const policyB = { id: "policy-1", title: "Fire Safety", description: "Evacuation", status: "draft", created_at: "2026-11-01T10:00:00.000Z" };

beforeEach(() => {
  calls.length = 0;
  mockServiceRoleFrom.mockReset();
  result.current = { data: [policyA, policyB], error: null };
  getCompanyAdminSupabase.mockReset();
  getCompanyAdminSupabase.mockResolvedValue({
    supabase: userClient(),
    profile: { id: "admin-a", company_id: "company-a", role: "admin", first_name: "A", last_name: "Admin", avatar_url: null },
  } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
});

describe("listCompanyPolicies", () => {
  it("reads through the administrator's RLS-scoped client, never the service role", async () => {
    await listCompanyPolicies();

    expect(getCompanyAdminSupabase).toHaveBeenCalledTimes(1);
    expect(calls[0]).toEqual({ method: "from", args: ["policies"] });
    expect(mockServiceRoleFrom).not.toHaveBeenCalled();
  });

  it("filters by the verified company id from the profile", async () => {
    await listCompanyPolicies();

    expect(calls.filter((call) => call.method === "eq")).toEqual([{ method: "eq", args: ["company_id", "company-a"] }]);
  });

  it("selects only the directory columns", async () => {
    await listCompanyPolicies();

    expect(calls.find((call) => call.method === "select")).toEqual({ method: "select", args: ["id, title, description, status, created_at"] });
  });

  it("orders newest first", async () => {
    await listCompanyPolicies();

    expect(calls.find((call) => call.method === "order")).toEqual({ method: "order", args: ["created_at", { ascending: false }] });
  });

  it("returns the rows the database returned, unchanged", async () => {
    await expect(listCompanyPolicies()).resolves.toEqual([policyA, policyB]);
  });

  it("returns an empty list when the company has no policies", async () => {
    result.current = { data: [], error: null };
    await expect(listCompanyPolicies()).resolves.toEqual([]);
    result.current = { data: null, error: null };
    await expect(listCompanyPolicies()).resolves.toEqual([]);
  });

  it("throws a safe database error that does not carry the database message", async () => {
    result.current = { data: null, error: { message: 'permission denied for table policies at "secret-host"' } };

    const promise = listCompanyPolicies();
    await expect(promise).rejects.toBeInstanceOf(PolicyManagementError);
    await expect(promise).rejects.toMatchObject({ code: "database", message: "Could not load company policies." });
  });

  it.each(["unauthenticated", "forbidden"] as const)("passes through a %s access error without querying", async (reason) => {
    getCompanyAdminSupabase.mockRejectedValue(new EmployeeAccessError(reason));

    await expect(listCompanyPolicies()).rejects.toMatchObject({ reason });
    expect(calls).toHaveLength(0);
  });
});
