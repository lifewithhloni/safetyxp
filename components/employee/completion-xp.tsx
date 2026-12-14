import type { CompletionXpValues } from "@/types/employee-training";

/**
 * Employee Integration Phase 6: the XP lines of a completed lesson, passed quiz or completed scenario.
 *
 * Presentation only. The values are read and validated on the server after completion
 * (services/employee/training-read.service.ts); nothing is calculated here, and a null value is omitted
 * rather than shown as zero. The wording states what is recorded, so it stays true on every later visit.
 */
export function CompletionXp({ xpEarned, totalXp }: CompletionXpValues) {
  if (xpEarned === null && totalXp === null) return null;
  return (
    <div className="mb-4 space-y-1 rounded-2xl border border-slate-200 bg-slate-50 px-5 py-4 text-sm text-slate-800">
      {xpEarned !== null ? <p className="font-semibold text-slate-900">{`XP for this activity: ${xpEarned}`}</p> : null}
      {totalXp !== null ? <p>{`Your total XP: ${totalXp}`}</p> : null}
    </div>
  );
}
