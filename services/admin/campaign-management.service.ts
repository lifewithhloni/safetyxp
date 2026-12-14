import "server-only";
import { isAdminRole } from "@/lib/auth-utils";
import { EmployeeAccessError, getCompanyAdminSupabase } from "@/services/admin/employee-management.service";
import type { DatabaseSchema } from "@/types/database";

type CampaignRow = DatabaseSchema["campaigns"];
type LearningModuleRow = DatabaseSchema["learning_modules"];
type CampaignParticipantRow = DatabaseSchema["campaign_participants"];
type EmployeeProfileRow = Pick<
  DatabaseSchema["profiles"],
  "id" | "company_id" | "role" | "first_name" | "last_name" | "email" | "employee_number"
> & { deactivated_at?: string | null };

/** Campaign statuses that accept new participants (migration 043 enforces the same in the database). */
const ASSIGNABLE_CAMPAIGN_STATUSES: readonly string[] = Object.freeze(["draft", "published"]);

export type CreateCampaignInput = {
  name: string;
  description?: string;
  officialDeadline: string;
  bufferDays?: number;
};

export type CreateLearningModuleInput = {
  title: string;
  description?: string | null;
  content?: string | null;
  estimatedMinutes?: number | null;
  orderIndex?: number;
};

export type CampaignRecord = Pick<
  CampaignRow,
  | "id"
  | "company_id"
  | "name"
  | "description"
  | "official_deadline"
  | "learning_deadline"
  | "buffer_days"
  | "status"
  | "created_by"
  | "published_at"
  | "created_at"
  | "updated_at"
>;

export type LearningModuleRecord = Pick<
  LearningModuleRow,
  | "id"
  | "campaign_id"
  | "title"
  | "description"
  | "content"
  | "estimated_minutes"
  | "order_index"
  | "status"
  | "created_at"
>;

export type CampaignEligibleEmployee = Pick<
  EmployeeProfileRow,
  "id" | "first_name" | "last_name" | "email" | "employee_number"
>;

export type CampaignAssignedParticipant = Pick<
  CampaignParticipantRow,
  "id" | "campaign_id" | "employee_id" | "assigned_at" | "status" | "completion_percentage" | "completed_at"
> & {
  employee: CampaignEligibleEmployee;
};

export type CampaignAssignmentData = {
  eligibleEmployees: CampaignEligibleEmployee[];
  participants: CampaignAssignedParticipant[];
};

export type AssignCampaignEmployeesResult = CampaignAssignmentData & {
  newlyAssignedEmployeeIds: string[];
  alreadyAssignedEmployeeIds: string[];
};

export type AssignCampaignEmployeesInput = {
  employeeIds: string[];
};

export class CampaignManagementError extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "database",
    message: string
  ) {
    super(message);
    this.name = "CampaignManagementError";
  }
}

const campaignColumns =
  "id, company_id, name, description, official_deadline, learning_deadline, buffer_days, status, created_by, published_at, created_at, updated_at";
const learningModuleColumns =
  "id, campaign_id, title, description, content, estimated_minutes, order_index, status, created_at";

function parseDeadline(value: string) {
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let timestamp: number;

  if (dateOnlyMatch) {
    const [, yearText, monthText, dayText] = dateOnlyMatch;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    timestamp = Date.UTC(year, month - 1, day);
    const parsed = new Date(timestamp);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return null;
    }
  } else {
    if (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
      return null;
    }
    timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) {
      return null;
    }
    const datePrefix = value.slice(0, 10);
    const [year, month, day] = datePrefix.split("-").map(Number);
    const parsedPrefix = new Date(Date.UTC(year, month - 1, day));
    if (
      parsedPrefix.getUTCFullYear() !== year ||
      parsedPrefix.getUTCMonth() !== month - 1 ||
      parsedPrefix.getUTCDate() !== day
    ) {
      return null;
    }
  }

  return new Date(timestamp);
}

function requireCompanyAdmin(profile: { id: string; company_id: string | null; role: string }) {
  if (!profile.company_id || !isAdminRole(profile.role)) {
    throw new EmployeeAccessError("forbidden");
  }
  return { id: profile.id, companyId: profile.company_id };
}

function validateEmployeeIds(employeeIds: unknown): string[] {
  if (
    !Array.isArray(employeeIds) ||
    employeeIds.length === 0 ||
    employeeIds.length > 100 ||
    employeeIds.some((employeeId) => typeof employeeId !== "string" || !employeeId.trim())
  ) {
    throw new CampaignManagementError("invalid", "Select at least one valid employee to assign.");
  }

  const uniqueIds = [...new Set(employeeIds.map((employeeId) => employeeId.trim()))];
  if (uniqueIds.length === 0) {
    throw new CampaignManagementError("invalid", "Select at least one valid employee to assign.");
  }
  return uniqueIds;
}

async function getCampaignForCompany(
  supabase: Awaited<ReturnType<typeof getCompanyAdminSupabase>>["supabase"],
  companyId: string,
  campaignId: string
): Promise<CampaignRecord> {
  const { data, error } = await supabase
    .from("campaigns")
    .select(campaignColumns)
    .eq("id", campaignId)
    .eq("company_id", companyId)
    .maybeSingle<CampaignRecord>();

  if (error) {
    throw new CampaignManagementError("database", "Could not load the campaign.");
  }
  if (!data) {
    throw new CampaignManagementError("not_found", "Campaign not found.");
  }
  return data;
}

async function getCampaignAssignmentDataForCompany(
  supabase: Awaited<ReturnType<typeof getCompanyAdminSupabase>>["supabase"],
  companyId: string,
  campaignId: string
): Promise<CampaignAssignmentData> {
  await getCampaignForCompany(supabase, companyId, campaignId);

  const { data: employeeRows, error: employeesError } = await supabase
    .from("profiles")
    .select("id, company_id, role, first_name, last_name, email, employee_number, deactivated_at")
    .eq("company_id", companyId)
    .eq("role", "employee")
    .order("last_name", { ascending: true })
    .order("first_name", { ascending: true });

  if (employeesError) {
    throw new CampaignManagementError("database", "Could not load eligible employees.");
  }

  const employees = (employeeRows ?? []) as EmployeeProfileRow[];
  const { data: participantRows, error: participantsError } = await supabase
    .from("campaign_participants")
    .select("id, campaign_id, employee_id, assigned_at, status, completion_percentage, completed_at")
    .eq("campaign_id", campaignId)
    .order("assigned_at", { ascending: false });

  if (participantsError) {
    throw new CampaignManagementError("database", "Could not load campaign assignments.");
  }

  const employeesById = new Map(employees.map((employee) => [employee.id, employee]));
  const participants = ((participantRows ?? []) as CampaignParticipantRow[])
    .flatMap((participant): CampaignAssignedParticipant[] => {
      const employee = employeesById.get(participant.employee_id);
      if (!employee) {
        return [];
      }
      return [{
        id: participant.id,
        campaign_id: participant.campaign_id,
        employee_id: participant.employee_id,
        assigned_at: participant.assigned_at,
        status: participant.status,
        completion_percentage: participant.completion_percentage,
        completed_at: participant.completed_at,
        employee: {
          id: employee.id,
          first_name: employee.first_name,
          last_name: employee.last_name,
          email: employee.email,
          employee_number: employee.employee_number,
        },
      }];
    });
  const assignedEmployeeIds = new Set(participants.map((participant) => participant.employee_id));

  return {
    // R10.3-2D.4: deactivated employees are never offered (the database refuses them too, migration 043).
    eligibleEmployees: employees
      .filter((employee) => !assignedEmployeeIds.has(employee.id) && !employee.deactivated_at)
      .map(({ id, first_name, last_name, email, employee_number }) => ({
        id,
        first_name,
        last_name,
        email,
        employee_number,
      })),
    participants,
  };
}

export async function getCampaignAssignmentData(campaignId: string): Promise<CampaignAssignmentData> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  return getCampaignAssignmentDataForCompany(supabase, admin.companyId, campaignId);
}

export async function assignEmployeesToCampaign(
  campaignId: string,
  input: AssignCampaignEmployeesInput
): Promise<AssignCampaignEmployeesResult> {
  const employeeIds = validateEmployeeIds(input.employeeIds);
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  const campaign = await getCampaignForCompany(supabase, admin.companyId, campaignId);
  // R10.3-2D.4: an archived (or legacy closed) campaign accepts no new employees. Assigning to a
  // published campaign creates the employee's missions in the same database statement (migration 043).
  if (!ASSIGNABLE_CAMPAIGN_STATUSES.includes(campaign.status)) {
    throw new CampaignManagementError("invalid", "This campaign no longer accepts new employees.");
  }

  const { data: employeeRows, error: employeesError } = await supabase
    .from("profiles")
    .select("id, deactivated_at")
    .eq("company_id", admin.companyId)
    .eq("role", "employee")
    .in("id", employeeIds);

  if (employeesError) {
    throw new CampaignManagementError("database", "Could not verify the selected employees.");
  }

  const validEmployeeIds = new Set(
    ((employeeRows ?? []) as Array<{ id: string; deactivated_at?: string | null }>)
      .filter((employee) => !employee.deactivated_at)
      .map((employee) => employee.id)
  );
  if (validEmployeeIds.size !== employeeIds.length) {
    throw new CampaignManagementError("invalid", "One or more selected employees are unavailable.");
  }

  const { data: existingRows, error: existingError } = await supabase
    .from("campaign_participants")
    .select("employee_id")
    .eq("campaign_id", campaignId)
    .in("employee_id", employeeIds);

  if (existingError) {
    throw new CampaignManagementError("database", "Could not check existing campaign assignments.");
  }

  const alreadyAssigned = new Set((existingRows ?? []).map((participant) => participant.employee_id));
  const rowsToInsert = employeeIds
    .filter((employeeId) => !alreadyAssigned.has(employeeId))
    .map((employeeId) => ({
      campaign_id: campaignId,
      employee_id: employeeId,
    }));

  let newlyAssignedEmployeeIds: string[] = [];
  if (rowsToInsert.length > 0) {
    const { data: insertedRows, error: insertError } = await supabase
      .from("campaign_participants")
      .upsert(rowsToInsert, {
        onConflict: "campaign_id,employee_id",
        ignoreDuplicates: true,
      })
      .select("employee_id");

    if (insertError) {
      throw new CampaignManagementError("database", "Could not save campaign assignments. Refresh and retry.");
    }

    newlyAssignedEmployeeIds = (insertedRows ?? []).map((participant) => participant.employee_id);
  }

  const assignmentData = await getCampaignAssignmentDataForCompany(
    supabase,
    admin.companyId,
    campaignId
  );
  const newlyAssigned = new Set(newlyAssignedEmployeeIds);

  return {
    ...assignmentData,
    newlyAssignedEmployeeIds,
    alreadyAssignedEmployeeIds: employeeIds.filter((employeeId) => !newlyAssigned.has(employeeId)),
  };
}

function validateCampaignInput(input: CreateCampaignInput) {
  if (typeof input.name !== "string" || !input.name.trim()) {
    throw new CampaignManagementError("invalid", "Campaign name is required.");
  }
  if (input.description !== undefined && typeof input.description !== "string") {
    throw new CampaignManagementError("invalid", "Campaign description is invalid.");
  }

  const officialDeadline = parseDeadline(input.officialDeadline);
  if (!officialDeadline) {
    throw new CampaignManagementError("invalid", "A valid official deadline is required.");
  }

  const bufferDays = input.bufferDays ?? 2;
  if (!Number.isSafeInteger(bufferDays) || bufferDays < 0 || bufferDays > 2_147_483_647) {
    throw new CampaignManagementError("invalid", "Buffer days must be a non-negative whole number.");
  }

  const learningDeadline = new Date(officialDeadline.getTime() - bufferDays * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(learningDeadline.getTime())) {
    throw new CampaignManagementError("invalid", "The learning deadline is outside the supported date range.");
  }

  return {
    name: input.name.trim(),
    description: input.description?.trim() || null,
    officialDeadline: officialDeadline.toISOString(),
    learningDeadline: learningDeadline.toISOString(),
    bufferDays,
  };
}

function validateLearningModules(modules: CreateLearningModuleInput[]) {
  if (!Array.isArray(modules)) {
    throw new CampaignManagementError("invalid", "Learning modules must be provided as a list.");
  }

  return modules.map((module, index) => {
    if (!module || typeof module.title !== "string" || !module.title.trim()) {
      throw new CampaignManagementError("invalid", `Learning module ${index + 1} requires a title.`);
    }
    if (
      module.description !== undefined &&
      module.description !== null &&
      typeof module.description !== "string"
    ) {
      throw new CampaignManagementError("invalid", `Learning module ${index + 1} has an invalid description.`);
    }
    if (
      module.content !== undefined &&
      module.content !== null &&
      typeof module.content !== "string"
    ) {
      throw new CampaignManagementError("invalid", `Learning module ${index + 1} has invalid content.`);
    }
    if (
      module.estimatedMinutes !== undefined &&
      module.estimatedMinutes !== null &&
      (!Number.isSafeInteger(module.estimatedMinutes) || module.estimatedMinutes < 0)
    ) {
      throw new CampaignManagementError("invalid", `Learning module ${index + 1} has an invalid duration.`);
    }
    const orderIndex = module.orderIndex ?? index;
    if (!Number.isSafeInteger(orderIndex) || orderIndex < 0 || orderIndex > 2_147_483_647) {
      throw new CampaignManagementError("invalid", `Learning module ${index + 1} has an invalid order.`);
    }

    return {
      title: module.title.trim(),
      description: module.description?.trim() || null,
      content: module.content ?? null,
      estimated_minutes: module.estimatedMinutes ?? null,
      order_index: orderIndex,
      status: "draft" as const,
    };
  });
}

export async function createCompanyCampaign(input: CreateCampaignInput): Promise<CampaignRecord> {
  const campaign = validateCampaignInput(input);
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);

  const { data, error } = await supabase
    .from("campaigns")
    .insert({
      company_id: admin.companyId,
      name: campaign.name,
      description: campaign.description,
      official_deadline: campaign.officialDeadline,
      learning_deadline: campaign.learningDeadline,
      buffer_days: campaign.bufferDays,
      status: "draft",
      created_by: admin.id,
    })
    .select(campaignColumns)
    .single<CampaignRecord>();

  if (error || !data) {
    throw new CampaignManagementError("database", "Could not create the campaign.");
  }
  return data;
}

export async function getCompanyCampaigns(): Promise<CampaignRecord[]> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  const { data, error } = await supabase
    .from("campaigns")
    .select(campaignColumns)
    .eq("company_id", admin.companyId)
    .order("created_at", { ascending: false });

  if (error) {
    throw new CampaignManagementError("database", "Could not load company campaigns.");
  }
  return data ?? [];
}

export async function getCompanyCampaignById(campaignId: string): Promise<CampaignRecord> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  return getCampaignForCompany(supabase, admin.companyId, campaignId);
}

/**
 * R10.3-2D.4.1: the campaign's assessment configuration (migration 003). These six values are frozen
 * by the database (migration 044) once the campaign is published or archived; read-only here.
 */
export type CampaignAssessmentSettings = Pick<
  CampaignRow,
  | "required_lesson_completion"
  | "required_quiz_completion"
  | "required_scenario_completion"
  | "requires_final_assessment"
  | "minimum_quiz_score"
  | "minimum_final_assessment_score"
>;

export async function getCompanyCampaignAssessmentSettings(campaignId: string): Promise<CampaignAssessmentSettings> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  const { data, error } = await supabase
    .from("campaigns")
    .select("required_lesson_completion, required_quiz_completion, required_scenario_completion, requires_final_assessment, minimum_quiz_score, minimum_final_assessment_score")
    .eq("id", campaignId)
    .eq("company_id", admin.companyId)
    .maybeSingle<CampaignAssessmentSettings>();

  if (error) {
    throw new CampaignManagementError("database", "Could not load the campaign's assessment settings.");
  }
  if (!data) {
    throw new CampaignManagementError("not_found", "Campaign not found.");
  }
  return data;
}

export async function createLearningModules(
  campaignId: string,
  modules: CreateLearningModuleInput[]
): Promise<LearningModuleRecord[]> {
  const rows = validateLearningModules(modules);
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  await getCampaignForCompany(supabase, admin.companyId, campaignId);

  if (rows.length === 0) {
    return [];
  }

  const { data, error } = await supabase
    .from("learning_modules")
    .insert(rows.map((row) => ({ ...row, campaign_id: campaignId })))
    .select(learningModuleColumns);

  if (error || !data) {
    throw new CampaignManagementError("database", "Could not create learning modules.");
  }
  return data;
}

export async function getCampaignLearningModules(campaignId: string): Promise<LearningModuleRecord[]> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  await getCampaignForCompany(supabase, admin.companyId, campaignId);

  const { data, error } = await supabase
    .from("learning_modules")
    .select(learningModuleColumns)
    .eq("campaign_id", campaignId)
    .order("order_index", { ascending: true });

  if (error) {
    throw new CampaignManagementError("database", "Could not load campaign learning modules.");
  }
  return data ?? [];
}

// ---------------------------------------------------------------------------
// R10.3-2D.5: assignment to all active employees or to selected departments
// ---------------------------------------------------------------------------
//
// The eligible set is resolved here on the server, never taken from the client: active employees
// (role employee, not deactivated) of the verified company, optionally in departments of that company.
// Each employee has at most one department (profiles.department_id, migration 001), so several selected
// departments can never yield the same employee twice. Rows are read in pages and inserted in chunks
// through the administrator's own RLS session, so migration 024's assignment policy and migration 043's
// participant triggers (eligibility re-checked per row; missions created when the campaign is published)
// remain the authority. Repeating a request assigns nobody twice (unique campaign/employee, ON CONFLICT
// DO NOTHING).

export type BulkAssignmentInput =
  | { mode: "all_active" }
  | { mode: "departments"; departmentIds: string[] };

export type BulkAssignmentResult = {
  mode: BulkAssignmentInput["mode"];
  /** Active employees the selection covers (assigned before or now). */
  matchedEmployeeCount: number;
  newlyAssignedCount: number;
  alreadyAssignedCount: number;
  /** For a department assignment: per selected department, its matched active employees. */
  departments?: Array<{ id: string; name: string; matchedEmployeeCount: number }>;
};

export type CampaignAssignmentOptions = {
  campaignStatus: string;
  assignable: boolean;
  activeEmployeeCount: number;
  unassignedActiveEmployeeCount: number;
  departments: Array<{ id: string; name: string; activeEmployeeCount: number; unassignedActiveEmployeeCount: number }>;
};

/** Read page size (PostgREST's default row limit is 1000) and insert chunk size. */
const BULK_READ_PAGE_SIZE = 1000;
const BULK_INSERT_CHUNK_SIZE = 500;
/** Upper bound of one bulk request; larger selections must be split (for example by department). */
export const BULK_ASSIGNMENT_MAX_EMPLOYEES = 20_000;
export const BULK_ASSIGNMENT_MAX_DEPARTMENTS = 50;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type AdminSupabase = Awaited<ReturnType<typeof getCompanyAdminSupabase>>["supabase"];
type ActiveEmployeeRow = { id: string; department_id: string | null };

function validateBulkAssignmentInput(input: unknown): BulkAssignmentInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CampaignManagementError("invalid", "Choose how to assign this campaign.");
  }
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body).sort().join(",");
  if (body.mode === "all_active" && keys === "mode") {
    return { mode: "all_active" };
  }
  if (body.mode === "departments" && keys === "departmentIds,mode" && Array.isArray(body.departmentIds)) {
    const ids = body.departmentIds;
    if (ids.length === 0 || ids.length > BULK_ASSIGNMENT_MAX_DEPARTMENTS
      || ids.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id.trim()))) {
      throw new CampaignManagementError("invalid", `Select between 1 and ${BULK_ASSIGNMENT_MAX_DEPARTMENTS} valid departments.`);
    }
    return { mode: "departments", departmentIds: [...new Set(ids.map((id) => (id as string).trim().toLowerCase()))] };
  }
  throw new CampaignManagementError("invalid", "Choose how to assign this campaign.");
}

/** Reads every row of a query in pages ordered by a unique key. */
async function readAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
  limit: number,
  errorMessage: string
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += BULK_READ_PAGE_SIZE) {
    const { data, error } = await page(from, from + BULK_READ_PAGE_SIZE - 1);
    if (error || !Array.isArray(data)) {
      throw new CampaignManagementError("database", errorMessage);
    }
    rows.push(...(data as T[]));
    if (rows.length > limit) {
      throw new CampaignManagementError(
        "invalid",
        `This selection covers more than ${limit.toLocaleString("en-GB")} employees. Assign it in smaller parts, for example by department.`
      );
    }
    if (data.length < BULK_READ_PAGE_SIZE) return rows;
  }
}

/** Active employees of the company (optionally in the given departments): the one eligibility query. */
function readActiveEmployees(supabase: AdminSupabase, companyId: string, departmentIds?: string[]) {
  return readAllPages<ActiveEmployeeRow>((from, to) => {
    let query = supabase
      .from("profiles")
      .select("id, department_id")
      .eq("company_id", companyId)
      .eq("role", "employee")
      .is("deactivated_at", null);
    if (departmentIds) query = query.in("department_id", departmentIds);
    return query.order("id", { ascending: true }).range(from, to);
  }, BULK_ASSIGNMENT_MAX_EMPLOYEES, "Could not load the company's active employees.");
}

function readParticipantIds(supabase: AdminSupabase, campaignId: string) {
  return readAllPages<{ employee_id: string }>((from, to) => supabase
    .from("campaign_participants")
    .select("employee_id")
    .eq("campaign_id", campaignId)
    .order("employee_id", { ascending: true })
    .range(from, to), Number.MAX_SAFE_INTEGER, "Could not load campaign assignments.");
}

async function readCompanyDepartments(supabase: AdminSupabase, companyId: string) {
  const { data, error } = await supabase
    .from("departments")
    .select("id, name")
    .eq("company_id", companyId)
    .order("name", { ascending: true });
  if (error || !Array.isArray(data)) {
    throw new CampaignManagementError("database", "Could not load company departments.");
  }
  return data as Array<{ id: string; name: string }>;
}

/** Counts for the assignment card: active employees and departments, assigned or not. */
export async function getCampaignAssignmentOptions(campaignId: string): Promise<CampaignAssignmentOptions> {
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  const campaign = await getCampaignForCompany(supabase, admin.companyId, campaignId);
  const [employees, participants, departments] = await Promise.all([
    readActiveEmployees(supabase, admin.companyId),
    readParticipantIds(supabase, campaignId),
    readCompanyDepartments(supabase, admin.companyId),
  ]);
  const assigned = new Set(participants.map((row) => row.employee_id));
  return {
    campaignStatus: campaign.status,
    assignable: ASSIGNABLE_CAMPAIGN_STATUSES.includes(campaign.status),
    activeEmployeeCount: employees.length,
    unassignedActiveEmployeeCount: employees.filter((employee) => !assigned.has(employee.id)).length,
    departments: departments.map((department) => {
      const members = employees.filter((employee) => employee.department_id === department.id);
      return {
        id: department.id,
        name: department.name,
        activeEmployeeCount: members.length,
        unassignedActiveEmployeeCount: members.filter((employee) => !assigned.has(employee.id)).length,
      };
    }),
  };
}

/** Assigns all active employees, or those in the selected departments, of the verified company. */
export async function assignCampaignAudience(campaignId: string, input: unknown): Promise<BulkAssignmentResult> {
  const selection = validateBulkAssignmentInput(input);
  const { supabase, profile } = await getCompanyAdminSupabase();
  const admin = requireCompanyAdmin(profile);
  const campaign = await getCampaignForCompany(supabase, admin.companyId, campaignId);
  if (!ASSIGNABLE_CAMPAIGN_STATUSES.includes(campaign.status)) {
    throw new CampaignManagementError("invalid", "This campaign no longer accepts new employees.");
  }

  let selectedDepartments: Array<{ id: string; name: string }> | undefined;
  if (selection.mode === "departments") {
    const companyDepartments = await readCompanyDepartments(supabase, admin.companyId);
    selectedDepartments = companyDepartments.filter((department) => selection.departmentIds.includes(department.id));
    if (selectedDepartments.length !== selection.departmentIds.length) {
      throw new CampaignManagementError("invalid", "One or more selected departments are unavailable.");
    }
  }

  const employees = await readActiveEmployees(
    supabase,
    admin.companyId,
    selectedDepartments?.map((department) => department.id)
  );
  const assigned = new Set((await readParticipantIds(supabase, campaignId)).map((row) => row.employee_id));
  const toAssign = employees.map((employee) => employee.id).filter((id) => !assigned.has(id));

  let newlyAssignedCount = 0;
  for (let index = 0; index < toAssign.length; index += BULK_INSERT_CHUNK_SIZE) {
    const chunk = toAssign.slice(index, index + BULK_INSERT_CHUNK_SIZE);
    const { data, error } = await supabase
      .from("campaign_participants")
      .upsert(chunk.map((employeeId) => ({ campaign_id: campaignId, employee_id: employeeId })), {
        onConflict: "campaign_id,employee_id",
        ignoreDuplicates: true,
      })
      .select("employee_id");
    if (error) {
      // Earlier chunks are committed; the request is idempotent, so running it again completes it.
      const prefix = newlyAssignedCount > 0 ? `${newlyAssignedCount} employee(s) were assigned before the assignment stopped. ` : "";
      throw new CampaignManagementError(
        "database",
        `${prefix}An employee's status changed during the assignment, or the campaign could not be updated. Run the assignment again to finish; nobody is assigned twice.`
      );
    }
    newlyAssignedCount += Array.isArray(data) ? data.length : 0;
  }

  return {
    mode: selection.mode,
    matchedEmployeeCount: employees.length,
    newlyAssignedCount,
    alreadyAssignedCount: employees.length - newlyAssignedCount,
    ...(selectedDepartments
      ? {
          departments: selectedDepartments.map((department) => ({
            id: department.id,
            name: department.name,
            matchedEmployeeCount: employees.filter((employee) => employee.department_id === department.id).length,
          })),
        }
      : {}),
  };
}
