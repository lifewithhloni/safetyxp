import Link from "next/link";
import { ArrowRight, Award, ShieldCheck } from "lucide-react";
import { formatCompletionPercentage } from "@/components/employee/today-task-card";

/**
 * Employee Integration Phase 2: the Today screen's compact compliance and certificate status.
 *
 * completionPercentage is campaign_participants.completion_percentage from getTodayTask(), the same
 * value as the task card's progress bar; null (no published campaign) hides the compliance line rather
 * than showing an invented figure. certificateIssued is the service's existing certificate status.
 */
export function TodayStatus({
  completionPercentage,
  certificateIssued,
}: {
  completionPercentage: number | null;
  certificateIssued: boolean;
}) {
  return (
    <section
      id="progress"
      aria-label="Training status"
      className="scroll-mt-28 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
    >
      <ul className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        {completionPercentage !== null ? (
          <li className="flex items-center gap-3">
            <ShieldCheck size={18} aria-hidden="true" className="shrink-0 text-[#315a12]" />
            <p className="text-sm text-slate-700">
              <span className="font-semibold text-slate-900">Compliance: {formatCompletionPercentage(completionPercentage)}</span>{" "}
              of assigned training complete
            </p>
          </li>
        ) : null}
        <li className="flex items-center justify-between gap-3 sm:justify-end">
          <span className="flex items-center gap-3">
            <Award size={18} aria-hidden="true" className="shrink-0 text-[#315a12]" />
            <span className="text-sm font-semibold text-slate-900">
              {certificateIssued ? "Certificate issued" : "No certificate issued yet"}
            </span>
          </span>
          <Link
            href="/certificates"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-[#315a12] hover:text-[#203b0c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#315a12]"
          >
            View certificates
            <ArrowRight size={15} aria-hidden="true" />
          </Link>
        </li>
      </ul>
    </section>
  );
}
