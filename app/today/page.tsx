import { AppShell } from "@/components/layout/app-shell";
import { TodayEmptyState, TodayTaskCard } from "@/components/employee/today-task-card";
import { TodayStatus } from "@/components/employee/today-status";
import { requireEmployeePage } from "@/lib/auth/employee-session";
import { getTodayTask } from "@/services/employee/training-read.service";

/**
 * Employee Integration Phase 2: the Today screen.
 *
 * requireEmployeePage() verifies the session (signed-out or deactivated -> /login, not an employee -> /)
 * and opts the page out of caching; getTodayTask() is the only data source. Neither call is wrapped in
 * try/catch: redirects must reach Next.js, and an unexpected failure (already reported by the service
 * with a fixed message) is shown by app/today/error.tsx.
 */
export default async function TodayPage() {
  const ctx = await requireEmployeePage();
  const today = await getTodayTask(ctx);

  return (
    <AppShell title="Home" description="Your safety training">
      <div className="mx-auto max-w-3xl space-y-5">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">Today</h1>
        {today.state === "ok" ? (
          <TodayTaskCard task={today.task} completionPercentage={today.completionPercentage} />
        ) : (
          <TodayEmptyState />
        )}
        <TodayStatus completionPercentage={today.completionPercentage} certificateIssued={today.certificateIssued} />
      </div>
    </AppShell>
  );
}
