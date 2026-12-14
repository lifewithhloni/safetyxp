import { AppShell } from "@/components/layout/app-shell";

/** Employee Integration Phase 4: shown while the knowledge check loads (the Phase 2/3 pattern). */
export default function QuickCheckLoading() {
  return (
    <AppShell title="Knowledge check" description="Your safety training">
      <div
        role="status"
        aria-live="polite"
        className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 text-sm text-slate-600 shadow-sm sm:p-8"
      >
        Loading your knowledge check…
      </div>
    </AppShell>
  );
}
