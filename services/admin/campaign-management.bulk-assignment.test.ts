import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as employeeManagement from "@/services/admin/employee-management.service";
import {
  BULK_ASSIGNMENT_MAX_EMPLOYEES,
  assignCampaignAudience,
  assignEmployeesToCampaign,
  CampaignManagementError,
  getCampaignAssignmentOptions,
} from "./campaign-management.service";

/**
 * Phase 10 Stage R10.3-2D.5: assignment to all active employees and to selected departments. The real
 * service runs against a fake of the administrator's RLS client that applies every filter (eq, is, in,
 * range) and a unique (campaign, employee) constraint. Database-side enforcement (024 policy, 043
 * triggers) is covered by supabase/tests/campaign-bulk-assignment.test.mjs.
 */

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let log: Array<{ table: string; op: string; filters: string[]; range?: [number, number]; rows?: number }>;
let failInsertAfter: number | null;

class Query implements PromiseLike<{ data: unknown; error: unknown }> {
  private filters: Array<[string, (row: Row) => boolean]> = [];
  private window: [number, number] | null = null;
  private single = false;
  private insertRows: Row[] | null = null;
  constructor(private readonly table: string) {}
  select() { return this; }
  order(column: string) { this.orderBy = column; return this; }
  private orderBy: string | null = null;
  eq(column: string, value: unknown) { this.filters.push([`eq:${column}`, (row) => row[column] === value]); return this; }
  is(column: string, value: unknown) { this.filters.push([`is:${column}`, (row) => (row[column] ?? null) === value]); return this; }
  in(column: string, values: unknown[]) { this.filters.push([`in:${column}`, (row) => values.includes(row[column])]); return this; }
  range(from: number, to: number) { this.window = [from, to]; return this; }
  maybeSingle() { this.single = true; return this; }
  upsert(rows: Row[]) { this.insertRows = rows; return this; }
  private result() {
    if (this.insertRows) {
      log.push({ table: this.table, op: "upsert", filters: [], rows: this.insertRows.length });
      if (failInsertAfter !== null && log.filter((e) => e.op === "upsert").length > failInsertAfter) {
        return { data: null, error: { message: "participant_ineligible", code: "P0001" } };
      }
      const existing = tables[this.table];
      const inserted = this.insertRows.filter((row) => !existing.some((e) => e.campaign_id === row.campaign_id && e.employee_id === row.employee_id));
      existing.push(...inserted);
      return { data: inserted.map((row) => ({ employee_id: row.employee_id })), error: null };
    }
    log.push({ table: this.table, op: "select", filters: this.filters.map(([name]) => name), ...(this.window ? { range: this.window } : {}) });
    let rows = tables[this.table].filter((row) => this.filters.every(([, test]) => test(row)));
    if (this.orderBy) rows = [...rows].sort((a, b) => String(a[this.orderBy!]).localeCompare(String(b[this.orderBy!])));
    if (this.window) rows = rows.slice(this.window[0], this.window[1] + 1);
    return { data: this.single ? rows[0] ?? null : rows, error: null };
  }
  then<A = { data: unknown; error: unknown }, B = never>(onfulfilled?: ((value: { data: unknown; error: unknown }) => A | PromiseLike<A>) | null, onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return Promise.resolve(this.result()).then(onfulfilled, onrejected);
  }
}

const getCompanyAdminSupabase = jest.spyOn(employeeManagement, "getCompanyAdminSupabase");

const DEPT_OPS = "d0000000-0000-4000-8000-00000000000a";
const DEPT_SALES = "d0000000-0000-4000-8000-00000000000b";
const DEPT_EMPTY = "d0000000-0000-4000-8000-00000000000c";
const DEPT_B = "d0000000-0000-4000-8000-00000000000d";
const campaign = (status = "draft", id = "campaign-a", company = "company-a") => ({ id, company_id: company, name: "C", description: null, official_deadline: "x", learning_deadline: "x",
  buffer_days: 2, status, created_by: null, published_at: null, created_at: "x", updated_at: "x" });
const person = (id: string, patch: Row = {}) => ({ id, company_id: "company-a", role: "employee", department_id: null, deactivated_at: null, first_name: id, last_name: "E", email: `${id}@a.test`, employee_number: null, ...patch });

function setProfile(role = "admin") {
  getCompanyAdminSupabase.mockResolvedValue({
    profile: { id: "admin-a", company_id: "company-a", role },
    supabase: { from: (table: string) => new Query(table) },
  } as unknown as Awaited<ReturnType<typeof employeeManagement.getCompanyAdminSupabase>>);
}

beforeEach(() => {
  jest.clearAllMocks();
  log = [];
  failInsertAfter = null;
  tables = {
    campaigns: [campaign(), campaign("draft", "campaign-b", "company-b")],
    departments: [
      { id: DEPT_OPS, company_id: "company-a", name: "Operations" },
      { id: DEPT_SALES, company_id: "company-a", name: "Sales" },
      { id: DEPT_EMPTY, company_id: "company-a", name: "Empty" },
      { id: DEPT_B, company_id: "company-b", name: "B Ops" },
    ],
    profiles: [
      person("ops-1", { department_id: DEPT_OPS }), person("ops-2", { department_id: DEPT_OPS }),
      person("ops-off", { department_id: DEPT_OPS, deactivated_at: "2026-11-01T00:00:00Z" }),
      person("sales-1", { department_id: DEPT_SALES }),
      person("none-1"),
      person("admin-a", { role: "admin" }),
      person("b-1", { company_id: "company-b", department_id: DEPT_B }),
      person("stray", { department_id: DEPT_B }),
    ],
    campaign_participants: [],
  };
  setProfile();
});

const assignedIds = () => tables.campaign_participants.map((row) => row.employee_id).sort();

describe("selected employees (existing behaviour, 1-5)", () => {
  it("assigns several eligible employees and refuses deactivated and cross-company ones; repeats are idempotent", async () => {
    const result = await assignEmployeesToCampaign("campaign-a", { employeeIds: ["ops-1", "sales-1"] });
    expect(result.newlyAssignedEmployeeIds.sort()).toEqual(["ops-1", "sales-1"]);
    await expect(assignEmployeesToCampaign("campaign-a", { employeeIds: ["ops-off"] })).rejects.toThrow("One or more selected employees are unavailable.");
    await expect(assignEmployeesToCampaign("campaign-a", { employeeIds: ["b-1"] })).rejects.toThrow("One or more selected employees are unavailable.");
    const again = await assignEmployeesToCampaign("campaign-a", { employeeIds: ["ops-1"] });
    expect(again.alreadyAssignedEmployeeIds).toEqual(["ops-1"]);
    expect(assignedIds()).toEqual(["ops-1", "sales-1"]);
  });
});

describe("all active employees (6-11)", () => {
  it("assigns exactly the company's active employees, with counts", async () => {
    const result = await assignCampaignAudience("campaign-a", { mode: "all_active" });
    expect(result).toEqual({ mode: "all_active", matchedEmployeeCount: 5, newlyAssignedCount: 5, alreadyAssignedCount: 0 });
    // stray has a foreign department but belongs to company A: an active employee of A.
    expect(assignedIds()).toEqual(["none-1", "ops-1", "ops-2", "sales-1", "stray"]);
  });

  it("resolves eligibility in the query itself (company, role employee, not deactivated)", async () => {
    await assignCampaignAudience("campaign-a", { mode: "all_active" });
    const read = log.find((entry) => entry.table === "profiles");
    expect(read?.filters).toEqual(["eq:company_id", "eq:role", "is:deactivated_at"]);
  });

  it("repeating it assigns nobody twice", async () => {
    await assignCampaignAudience("campaign-a", { mode: "all_active" });
    const again = await assignCampaignAudience("campaign-a", { mode: "all_active" });
    expect(again).toEqual({ mode: "all_active", matchedEmployeeCount: 5, newlyAssignedCount: 0, alreadyAssignedCount: 5 });
    expect(log.filter((entry) => entry.op === "upsert")).toHaveLength(1);
  });

  it("pages reads by 1,000 and inserts by 500 for a large company", async () => {
    tables.profiles.push(...Array.from({ length: 2300 }, (_, i) => person(`bulk-${String(i).padStart(5, "0")}`)));
    const result = await assignCampaignAudience("campaign-a", { mode: "all_active" });
    expect(result.newlyAssignedCount).toBe(2305);
    const pages = log.filter((entry) => entry.table === "profiles").map((entry) => entry.range);
    expect(pages).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
    expect(log.filter((entry) => entry.op === "upsert").map((entry) => entry.rows)).toEqual([500, 500, 500, 500, 305]);
  });

  it(`refuses a selection above ${BULK_ASSIGNMENT_MAX_EMPLOYEES.toLocaleString("en-GB")} employees before inserting anything`, async () => {
    tables.profiles.push(...Array.from({ length: BULK_ASSIGNMENT_MAX_EMPLOYEES }, (_, i) => person(`x-${String(i).padStart(6, "0")}`)));
    await expect(assignCampaignAudience("campaign-a", { mode: "all_active" })).rejects.toThrow(/Assign it in smaller parts/);
    expect(log.some((entry) => entry.op === "upsert")).toBe(false);
  });

  it("a company without active employees matches nobody", async () => {
    tables.profiles = tables.profiles.filter((row) => row.role !== "employee" || row.company_id !== "company-a");
    expect(await assignCampaignAudience("campaign-a", { mode: "all_active" })).toEqual({ mode: "all_active", matchedEmployeeCount: 0, newlyAssignedCount: 0, alreadyAssignedCount: 0 });
  });
});

describe("departments (12-19)", () => {
  it("assigns the active members of one or several departments, with per-department counts", async () => {
    const one = await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS] });
    expect(one.newlyAssignedCount).toBe(2);
    const several = await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS, DEPT_SALES, DEPT_EMPTY] });
    expect(several).toEqual({
      mode: "departments", matchedEmployeeCount: 3, newlyAssignedCount: 1, alreadyAssignedCount: 2,
      // In department name order (as the options read lists them).
      departments: [
        { id: DEPT_EMPTY, name: "Empty", matchedEmployeeCount: 0 },
        { id: DEPT_OPS, name: "Operations", matchedEmployeeCount: 2 },
        { id: DEPT_SALES, name: "Sales", matchedEmployeeCount: 1 },
      ],
    });
    expect(assignedIds()).toEqual(["ops-1", "ops-2", "sales-1"]);
  });

  it("an empty department, or one with only deactivated members, returns a zero result", async () => {
    expect((await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_EMPTY] })).matchedEmployeeCount).toBe(0);
    tables.profiles = tables.profiles.map((row) => (row.department_id === DEPT_OPS ? { ...row, deactivated_at: "2026-11-01" } : row));
    expect((await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS] })).matchedEmployeeCount).toBe(0);
    expect(tables.campaign_participants).toEqual([]);
  });

  it("another company's department is refused, and a stray profile never matches company A's departments", async () => {
    await expect(assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_B] })).rejects.toThrow("One or more selected departments are unavailable.");
    await expect(assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS, DEPT_B] })).rejects.toBeInstanceOf(CampaignManagementError);
    await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS, DEPT_SALES, DEPT_EMPTY] });
    expect(assignedIds()).not.toContain("stray");
  });

  it("repeating a department assignment is idempotent; duplicate ids are collapsed", async () => {
    await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS, DEPT_OPS.toUpperCase()] });
    const again = await assignCampaignAudience("campaign-a", { mode: "departments", departmentIds: [DEPT_OPS] });
    expect(again.newlyAssignedCount).toBe(0);
    expect(assignedIds()).toEqual(["ops-1", "ops-2"]);
  });
});

describe("validation, lifecycle and failures", () => {
  it.each<[string, unknown]>([
    ["no body", null],
    ["an unknown mode", { mode: "everyone" }],
    ["an extra key", { mode: "all_active", companyId: "company-b" }],
    ["client-supplied employee ids", { mode: "all_active", employeeIds: ["b-1"] }],
    ["no departments", { mode: "departments", departmentIds: [] }],
    ["a malformed department id", { mode: "departments", departmentIds: ["ops"] }],
    ["too many departments", { mode: "departments", departmentIds: Array.from({ length: 51 }, () => DEPT_OPS) }],
  ])("refuses %s before any read", async (_label, body) => {
    await expect(assignCampaignAudience("campaign-a", body)).rejects.toBeInstanceOf(CampaignManagementError);
    expect(log).toEqual([]);
  });

  it("another company's campaign is not found; an archived campaign accepts nobody", async () => {
    await expect(assignCampaignAudience("campaign-b", { mode: "all_active" })).rejects.toMatchObject({ code: "not_found" });
    tables.campaigns = [campaign("archived")];
    await expect(assignCampaignAudience("campaign-a", { mode: "all_active" })).rejects.toThrow("This campaign no longer accepts new employees.");
    expect(log.some((entry) => entry.op === "upsert")).toBe(false);
  });

  it("a published campaign is assigned the same way (the database creates the missions)", async () => {
    tables.campaigns = [campaign("published")];
    expect((await assignCampaignAudience("campaign-a", { mode: "all_active" })).newlyAssignedCount).toBe(5);
  });

  it("refuses employees and unauthenticated callers", async () => {
    setProfile("employee");
    await expect(assignCampaignAudience("campaign-a", { mode: "all_active" })).rejects.toBeInstanceOf(employeeManagement.EmployeeAccessError);
    await expect(getCampaignAssignmentOptions("campaign-a")).rejects.toBeInstanceOf(employeeManagement.EmployeeAccessError);
  });

  it("a database refusal mid-way reports what was assigned and that running it again completes it", async () => {
    tables.profiles.push(...Array.from({ length: 700 }, (_, i) => person(`p-${String(i).padStart(4, "0")}`)));
    failInsertAfter = 1;
    const error = await assignCampaignAudience("campaign-a", { mode: "all_active" }).catch((e: unknown) => e) as CampaignManagementError;
    expect(error).toBeInstanceOf(CampaignManagementError);
    expect(error.message).toMatch(/^500 employee\(s\) were assigned before the assignment stopped\. .*nobody is assigned twice\.$/);
    expect(error.message).not.toContain("participant_ineligible");
    failInsertAfter = null;
    expect((await assignCampaignAudience("campaign-a", { mode: "all_active" })).newlyAssignedCount).toBe(205);
  });
});

describe("getCampaignAssignmentOptions (29)", () => {
  it("counts active employees and departments, assigned or not, without returning any employee", async () => {
    await assignEmployeesToCampaign("campaign-a", { employeeIds: ["ops-1"] });
    const options = await getCampaignAssignmentOptions("campaign-a");
    expect(options).toEqual({
      campaignStatus: "draft",
      assignable: true,
      activeEmployeeCount: 5,
      unassignedActiveEmployeeCount: 4,
      departments: [
        { id: DEPT_EMPTY, name: "Empty", activeEmployeeCount: 0, unassignedActiveEmployeeCount: 0 },
        { id: DEPT_OPS, name: "Operations", activeEmployeeCount: 2, unassignedActiveEmployeeCount: 1 },
        { id: DEPT_SALES, name: "Sales", activeEmployeeCount: 1, unassignedActiveEmployeeCount: 1 },
      ],
    });
    expect(JSON.stringify(options)).not.toContain("@a.test");
  });

  it("an archived campaign is reported as not assignable", async () => {
    tables.campaigns = [campaign("archived")];
    expect((await getCampaignAssignmentOptions("campaign-a")).assignable).toBe(false);
  });
});
