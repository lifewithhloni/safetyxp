/**
 * Phase 10 Stage R10.3-2D.5: the "all active employees" and "departments" assignment requests of the
 * campaign page. Pure and client-safe: no imports, fetch is injected. It speaks only the route's
 * contract (GET/POST /api/admin/campaigns/[campaignId]/assignments/bulk); the server resolves the
 * employees and the database decides eligibility. Nothing optimistic, and repeating a request is safe.
 */

export type BulkAssignmentMode = "all_active" | "departments";

export type AssignmentOptions = Readonly<{
  campaignStatus: string;
  assignable: boolean;
  activeEmployeeCount: number;
  unassignedActiveEmployeeCount: number;
  departments: ReadonlyArray<Readonly<{ id: string; name: string; activeEmployeeCount: number; unassignedActiveEmployeeCount: number }>>;
}>;

export function bulkAssignmentUrl(campaignId: string): string {
  return `/api/admin/campaigns/${encodeURIComponent(campaignId)}/assignments/bulk`;
}

export function buildBulkAssignmentBody(mode: BulkAssignmentMode, departmentIds: string[]) {
  return mode === "all_active" ? { mode } : { mode, departmentIds };
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 400 && !/[<>]/.test(message) ? message : fallback;
}

export function parseAssignmentOptions(body: unknown): AssignmentOptions | null {
  const departments = field(body, "departments");
  if (typeof field(body, "campaignStatus") !== "string" || typeof field(body, "assignable") !== "boolean"
    || !isCount(field(body, "activeEmployeeCount")) || !isCount(field(body, "unassignedActiveEmployeeCount"))
    || !Array.isArray(departments)
    || !departments.every((d) => typeof field(d, "id") === "string" && typeof field(d, "name") === "string"
      && isCount(field(d, "activeEmployeeCount")) && isCount(field(d, "unassignedActiveEmployeeCount")))) {
    return null;
  }
  return body as AssignmentOptions;
}

export async function fetchAssignmentOptions(campaignId: string, fetcher: typeof fetch): Promise<AssignmentOptions> {
  const response = await fetcher(bulkAssignmentUrl(campaignId), { method: "GET" });
  const body: unknown = await response.json().catch(() => null);
  const options = response.ok ? parseAssignmentOptions(body) : null;
  if (!options) throw new Error(serverMessage(body, "Assignment options could not be loaded. Please try again."));
  return options;
}

export type BulkAssignmentOutcome = Readonly<{ tone: "success" | "warning" | "error"; message: string; refresh: boolean }>;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Maps one POST answer to a message; refresh whenever the server may have assigned someone. */
export function interpretBulkAssignmentResponse(status: number, body: unknown): BulkAssignmentOutcome {
  if (status === 200) {
    const matched = field(body, "matchedEmployeeCount");
    const created = field(body, "newlyAssignedCount");
    const already = field(body, "alreadyAssignedCount");
    if (!isCount(matched) || !isCount(created) || !isCount(already)) {
      return { tone: "warning", message: "The answer was incomplete. The assignments have been refreshed; check them before retrying.", refresh: true };
    }
    if (matched === 0) {
      return { tone: "warning", message: "No active employees match this selection, so nobody was assigned.", refresh: false };
    }
    const parts = [created > 0 ? `${plural(created, "employee")} assigned.` : "No new employees were assigned."];
    if (already > 0) parts.push(`${plural(already, "employee")} already assigned.`);
    return { tone: "success", message: parts.join(" "), refresh: true };
  }
  if (status === 400 || status === 403 || status === 404) {
    return { tone: "error", message: serverMessage(body, "The assignment was not accepted."), refresh: false };
  }
  if (status === 401) return { tone: "error", message: "Your session has ended. Sign in again to continue.", refresh: false };
  if (status === 429) return { tone: "error", message: "Too many assignment requests. Please wait a minute and try again.", refresh: false };
  return { tone: "error", message: serverMessage(body, "The assignment could not be completed. Run it again; nobody is assigned twice."), refresh: true };
}

/** Sends one request; a second call while one is in flight does nothing. */
export async function submitBulkAssignment({
  campaignId, mode, departmentIds, fetcher, pendingRef,
}: {
  campaignId: string;
  mode: BulkAssignmentMode;
  departmentIds: string[];
  fetcher: typeof fetch;
  pendingRef: { current: boolean };
}): Promise<BulkAssignmentOutcome | null> {
  if (pendingRef.current) return null;
  if (mode === "departments" && departmentIds.length === 0) {
    return { tone: "error", message: "Select one or more departments.", refresh: false };
  }
  pendingRef.current = true;
  try {
    const response = await fetcher(bulkAssignmentUrl(campaignId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildBulkAssignmentBody(mode, departmentIds)),
    });
    return interpretBulkAssignmentResponse(response.status, await response.json().catch(() => null));
  } catch {
    return { tone: "warning", message: "The outcome could not be confirmed. The assignments have been refreshed; run it again if needed, nobody is assigned twice.", refresh: true };
  } finally {
    pendingRef.current = false;
  }
}
