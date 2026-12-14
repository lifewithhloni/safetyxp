import { beforeEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Employee Integration Phase 1: requireEmployeePage().
 *
 * The session profile (getCurrentProfile, which reads through the RLS-limited client and returns null
 * for a deactivated user under migration 022), Next.js redirect() and connection() are replaced.
 * redirect() throws, as the real one does, so nothing after it runs.
 */

const mockState: { profile: Record<string, unknown> | null } = { profile: null };

class RedirectSignal extends Error {
  constructor(readonly target: string) {
    super(`redirect:${target}`);
  }
}

jest.mock("server-only", () => ({}));
jest.mock("next/navigation", () => ({
  redirect: jest.fn((target: string) => {
    throw new RedirectSignal(target);
  }),
}));
jest.mock("next/server", () => ({ connection: jest.fn(async () => undefined) }));
jest.mock("@/lib/supabase/server", () => ({
  getCurrentProfile: jest.fn(async () => mockState.profile),
  createServerSupabaseClient: jest.fn(async () => {
    throw new Error("the guard must not query directly");
  }),
}));

import { connection } from "next/server";
import { getCurrentProfile } from "@/lib/supabase/server";
import { requireEmployeePage } from "./employee-session";

const EMPLOYEE = "e1000000-0000-4000-8000-0000000000e1";
const COMPANY = "c1000000-0000-4000-8000-0000000000c1";

function profile(overrides: Record<string, unknown> = {}) {
  return { id: EMPLOYEE, company_id: COMPANY, email: "e@e.test", first_name: "E", last_name: "Mployee", role: "employee", ...overrides };
}

async function redirectTarget(): Promise<string | null> {
  try {
    await requireEmployeePage();
    return null;
  } catch (error) {
    if (error instanceof RedirectSignal) return error.target;
    throw error;
  }
}

beforeEach(() => {
  mockState.profile = profile();
  jest.clearAllMocks();
});

describe("requireEmployeePage", () => {
  it("returns only the verified profile id and company id for an active employee", async () => {
    await expect(requireEmployeePage()).resolves.toEqual({ profileId: EMPLOYEE, companyId: COMPANY });
    expect(getCurrentProfile).toHaveBeenCalledTimes(1);
  });

  it("opts the page out of prerendering and caching before reading the session", async () => {
    await requireEmployeePage();
    expect(connection).toHaveBeenCalledTimes(1);
  });

  it("sends a signed-out user to /login", async () => {
    mockState.profile = null;
    expect(await redirectTarget()).toBe("/login");
  });

  it("sends a deactivated employee (profile hidden by RLS, so null) to /login", async () => {
    mockState.profile = null;
    expect(await redirectTarget()).toBe("/login");
  });

  it("sends a profile without a valid id to /login", async () => {
    mockState.profile = profile({ id: "not-a-uuid" });
    expect(await redirectTarget()).toBe("/login");
  });

  it.each(["admin", "super_admin", "manager", "", null])("sends role %p to /", async (role) => {
    mockState.profile = profile({ role });
    expect(await redirectTarget()).toBe("/");
  });

  it.each([null, "", "not-a-uuid", undefined])("sends an employee with company_id %p to /", async (companyId) => {
    mockState.profile = profile({ company_id: companyId });
    expect(await redirectTarget()).toBe("/");
  });

  it("takes nothing from the request: the guard has no parameters", () => {
    expect(requireEmployeePage.length).toBe(0);
  });

  it("normalises the identity to lower case and freezes it", async () => {
    mockState.profile = profile({ id: EMPLOYEE.toUpperCase(), company_id: COMPANY.toUpperCase() });
    const ctx = await requireEmployeePage();
    expect(ctx).toEqual({ profileId: EMPLOYEE, companyId: COMPANY });
    expect(Object.isFrozen(ctx)).toBe(true);
  });
});
