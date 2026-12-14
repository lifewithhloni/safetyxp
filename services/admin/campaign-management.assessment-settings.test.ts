import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as employeeManagement from "@/services/admin/employee-management.service";
import { CampaignManagementError, getCompanyCampaignAssessmentSettings } from "./campaign-management.service";

/**
 * Phase 10 Stage R10.3-2D.4.1: the read-only assessment settings read. Company-scoped through the
 * administrator's RLS session; it never writes. The freeze itself is the database's (migration 044,
 * supabase/tests/campaign-assessment-freeze.test.mjs).
 */

type Row = Record<string, unknown>;
let rows: Row[];
let calls: Array<{ table: string; select: string; filters: Array<[string, unknown]>; write: boolean }>;
let failing: boolean;

function from(table: string) {
  const call = { table, select: "", filters: [] as Array<[string, unknown]>, write: false };
  calls.push(call);
  const builder = {
    select(columns: string) { call.select = columns; return builder; },
    eq(column: string, value: unknown) { call.filters.push([column, value]); return builder; },
    update() { call.write = true; return builder; },
    maybeSingle() {
      const match = rows.find((row) => call.filters.every(([column, value]) => row[column] === value)) ?? null;
      return Promise.resolve(failing ? { data: null, error: { message: "boom" } } : { data: match, error: null });
    },
  };
  return builder;
}

const getCompanyAdminSupabase = jest.spyOn(employeeManagement, "getCompanyAdminSupabase");

beforeEach(() => {
  failing = false;
  calls = [];
  rows = [
    { id: "campaign-a", company_id: "company-a", required_lesson_completion: true, required_quiz_completion: true, required_scenario_completion: true,
      requires_final_assessment: false, minimum_quiz_score: 80, minimum_final_assessment_score: 80 },
    { id: "campaign-b", company_id: "company-b", required_lesson_completion: false, required_quiz_completion: false, required_scenario_completion: false,
      requires_final_assessment: false, minimum_quiz_score: 10, minimum_final_assessment_score: 10 },
  ];
  getCompanyAdminSupabase.mockResolvedValue({
    profile: { id: "admin-a", company_id: "company-a", role: "admin" },
    supabase: { from },
  } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
});

describe("getCompanyCampaignAssessmentSettings", () => {
  it("reads exactly the six assessment columns, scoped to the campaign and the verified company", async () => {
    const settings = await getCompanyCampaignAssessmentSettings("campaign-a");
    expect(settings.minimum_quiz_score).toBe(80);
    expect(calls).toHaveLength(1);
    expect(calls[0].select.split(", ").sort()).toEqual([
      "minimum_final_assessment_score", "minimum_quiz_score", "required_lesson_completion", "required_quiz_completion",
      "required_scenario_completion", "requires_final_assessment",
    ]);
    expect(calls[0].filters).toEqual([["id", "campaign-a"], ["company_id", "company-a"]]);
    expect(calls[0].write).toBe(false);
  });

  it("another company's campaign is not found", async () => {
    await expect(getCompanyCampaignAssessmentSettings("campaign-b")).rejects.toMatchObject({ code: "not_found" });
  });

  it("a database error is a fixed message", async () => {
    failing = true;
    const error = await getCompanyCampaignAssessmentSettings("campaign-a").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CampaignManagementError);
    expect((error as Error).message).toBe("Could not load the campaign's assessment settings.");
  });

  it("refuses non-administrators", async () => {
    getCompanyAdminSupabase.mockResolvedValue({
      profile: { id: "e", company_id: "company-a", role: "employee" },
      supabase: { from },
    } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
    await expect(getCompanyCampaignAssessmentSettings("campaign-a")).rejects.toBeInstanceOf(employeeManagement.EmployeeAccessError);
  });
});
