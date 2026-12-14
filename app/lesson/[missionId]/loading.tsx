import { AppShell } from "@/components/layout/app-shell";

/** Employee Integration Phase 3: shown while the lesson loads (the Phase 2 Today pattern). */
export default function LessonLoading() {
  return (
    <AppShell title="Lesson" description="Your safety training">
      <div
        role="status"
        aria-live="polite"
        className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-6 text-sm text-slate-600 shadow-sm sm:p-8"
      >
        Loading your lesson…
      </div>
    </AppShell>
  );
}
