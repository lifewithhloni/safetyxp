import "server-only";

import { redirect } from "next/navigation";
import { connection } from "next/server";
import { getCurrentProfile } from "@/lib/supabase/server";
import type { EmployeeContext } from "@/types/employee-training";

/**
 * Employee Integration Phase 1: the page guard for employee training pages.
 *
 * Identity comes only from the verified Supabase session: getCurrentProfile() calls auth.getUser() and
 * then reads the caller's own profile through the RLS-limited client. Migration 022's restrictive
 * "Active users only" policy hides a deactivated user's profile, so a deactivated employee gets null and
 * is sent to /login like a signed-out user. Nothing is read from the URL, the request body or any other
 * cookie.
 *
 *   no session / deactivated profile     -> /login
 *   role other than employee, no company -> /
 *
 * connection() opts the page out of prerendering, so employee data is never cached between requests.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function requireEmployeePage(): Promise<EmployeeContext> {
  await connection();

  const profile = await getCurrentProfile();

  if (!profile || typeof profile.id !== "string" || !UUID.test(profile.id)) {
    redirect("/login");
  }

  if (profile.role !== "employee" || typeof profile.company_id !== "string" || !UUID.test(profile.company_id)) {
    redirect("/");
  }

  return Object.freeze({ profileId: profile.id.toLowerCase(), companyId: profile.company_id.toLowerCase() });
}
