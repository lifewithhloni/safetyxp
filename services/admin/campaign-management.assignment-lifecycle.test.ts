import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as employeeManagement from "@/services/admin/employee-management.service";
import { assignEmployeesToCampaign, CampaignManagementError, getCampaignAssignmentData } from "./campaign-management.service";

/**
 * Phase 10 Stage R10.3-2D.4: the assignment rules added with the campaign lifecycle. Deactivated
 * employees are neither offered nor accepted, and archived (or legacy closed) campaigns accept no new
 * employees. Assigning to a published campaign stays the same insert: migration 043's trigger creates
 * the missions in the database (covered by supabase/tests/campaign-lifecycle.test.mjs).
 */

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let inserts: Array<{ table: string; rows: Row[] }>;

class Query implements PromiseLike<{ data: unknown; error: null }> {
  private filters: Array<(row: Row) => boolean> = [];
  private single = false;
  private pendingInsert: Row[] | null = null;
  constructor(private readonly table: string) {}
  select() { return this; }
  order() { return this; }
  eq(column: string, value: unknown) { this.filters.push((row) => row[column] === value); return this; }
  in(column: string, values: unknown[]) { this.filters.push((row) => values.includes(row[column])); return this; }
  maybeSingle() { this.single = true; return this; }
  upsert(rows: Row[]) { this.pendingInsert = rows; return this; }
  private result() {
    if (this.pendingInsert) {
      inserts.push({ table: this.table, rows: this.pendingInsert });
      tables[this.table].push(...this.pendingInsert);
      return { data: this.pendingInsert, error: null };
    }
    const rows = tables[this.table].filter((row) => this.filters.every((filter) => filter(row)));
    return { data: this.single ? rows[0] ?? null : rows, error: null };
  }
  then<A = { data: unknown; error: null }, B = never>(onfulfilled?: ((value: { data: unknown; error: null }) => A | PromiseLike<A>) | null, onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return Promise.resolve(this.result()).then(onfulfilled, onrejected);
  }
}

const getCompanyAdminSupabase = jest.spyOn(employeeManagement, "getCompanyAdminSupabase");

const campaign = (status: string) => ({ id: "campaign-a", company_id: "company-a", name: "C", description: null, official_deadline: "2026-12-31T00:00:00.000Z",
  learning_deadline: "2026-12-29T00:00:00.000Z", buffer_days: 2, status, created_by: "admin-a", published_at: null, created_at: "x", updated_at: "x" });
const employee = (id: string, deactivated_at: string | null = null) => ({ id, company_id: "company-a", role: "employee", first_name: id, last_name: "E", email: `${id}@a.test`, employee_number: null, deactivated_at });

beforeEach(() => {
  jest.clearAllMocks();
  inserts = [];
  tables = {
    campaigns: [campaign("draft")],
    profiles: [employee("active-1"), employee("inactive-1", "2026-11-01T00:00:00.000Z")],
    campaign_participants: [],
  };
  getCompanyAdminSupabase.mockResolvedValue({
    profile: { id: "admin-a", company_id: "company-a", role: "admin" },
    supabase: { from: (table: string) => new Query(table) },
  } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
});

describe("assignment with the campaign lifecycle", () => {
  it("never offers deactivated employees", async () => {
    const data = await getCampaignAssignmentData("campaign-a");
    expect(data.eligibleEmployees.map((e) => e.id)).toEqual(["active-1"]);
  });

  it("refuses a deactivated employee before any insert", async () => {
    await expect(assignEmployeesToCampaign("campaign-a", { employeeIds: ["inactive-1"] })).rejects.toThrow("One or more selected employees are unavailable.");
    await expect(assignEmployeesToCampaign("campaign-a", { employeeIds: ["active-1", "inactive-1"] })).rejects.toBeInstanceOf(CampaignManagementError);
    expect(inserts).toEqual([]);
  });

  it.each(["draft", "published"])("assigns to a %s campaign with the same participant-only insert", async (status) => {
    tables.campaigns = [campaign(status)];
    const result = await assignEmployeesToCampaign("campaign-a", { employeeIds: ["active-1"] });
    expect(result.newlyAssignedEmployeeIds).toEqual(["active-1"]);
    expect(inserts).toEqual([{ table: "campaign_participants", rows: [{ campaign_id: "campaign-a", employee_id: "active-1" }] }]);
  });

  it.each(["archived", "completed", "active"])("refuses new employees for a %s campaign", async (status) => {
    tables.campaigns = [campaign(status)];
    await expect(assignEmployeesToCampaign("campaign-a", { employeeIds: ["active-1"] })).rejects.toThrow("This campaign no longer accepts new employees.");
    expect(inserts).toEqual([]);
  });
});
