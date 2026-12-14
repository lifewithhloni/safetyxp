import { AppShell } from "@/components/layout/app-shell";

/** Employee Integration Phase 2: shown while the Today task loads (same pattern as app/certificates/loading.tsx). */
export default function TodayLoading() {
  return (
    <AppShell title="Home" description="Your safety training">
      <div className="mx-auto max-w-3xl space-y-5">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">Today</h1>
        <div
          role="status"
          aria-live="polite"
          className="rounded-3xl border border-slate-200 bg-white p-6 text-sm text-slate-600 shadow-sm sm:p-8"
        >
          Loading your training…
        </div>
      </div>
    </AppShell>
  );
}
