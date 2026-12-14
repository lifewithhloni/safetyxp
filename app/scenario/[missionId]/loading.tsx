import { AppShell } from "@/components/layout/app-shell";

/** Employee Integration Phase 5: shown while the scenario loads (the Phase 2-4 pattern). */
export default function ScenarioLoading() {
  return (
    <AppShell title="Scenario" description="Your safety training">
      <div
        role="status"
        aria-live="polite"
        className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 text-sm text-slate-600 shadow-sm sm:p-8"
      >
        Loading your scenario…
      </div>
    </AppShell>
  );
}
