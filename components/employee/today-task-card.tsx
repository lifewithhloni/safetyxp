import Link from "next/link";
import { ArrowRight, Clock3, Flag } from "lucide-react";
import type { EmployeeActivityType, TodayTask } from "@/types/employee-training";

/**
 * Employee Integration Phase 2: the Today screen's one primary task card and its empty state.
 *
 * Server components with no client JavaScript. Everything shown comes from getTodayTask()
 * (services/employee/training-read.service.ts): the link is the service's own task.href, and the
 * percentage is campaign_participants.completion_percentage exactly as stored.
 */

export const ACTIVITY_LABELS: Readonly<Record<EmployeeActivityType, string>> = Object.freeze({
  lesson: "Lesson",
  quiz: "Knowledge check",
  scenario: "Scenario",
});

const percentFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

/** The stored value (046 keeps at most two decimals), never rounded to a whole number. */
export function formatCompletionPercentage(value: number) {
  return `${percentFormat.format(value)}%`;
}

export function TodayTaskCard({ task, completionPercentage }: { task: TodayTask; completionPercentage: number }) {
  const activity = ACTIVITY_LABELS[task.type];
  const percentage = formatCompletionPercentage(completionPercentage);
  const barWidth = Math.min(100, Math.max(0, completionPercentage));

  return (
    <section
      id="mission"
      aria-labelledby="today-task-title"
      className="scroll-mt-28 rounded-3xl bg-[#102a43] p-6 text-white shadow-[0_16px_50px_rgba(16,42,67,0.14)] sm:p-8"
    >
      <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.19em] text-[#b6eb6f]">
        <Flag size={16} aria-hidden="true" />
        {activity}
      </p>
      <h2 id="today-task-title" className="mt-3 break-words text-2xl font-semibold tracking-tight sm:text-3xl">
        {task.title}
      </h2>
      {task.estimatedMinutes !== null ? (
        <p className="mt-3 inline-flex items-center gap-2 text-sm text-slate-200">
          <Clock3 size={15} aria-hidden="true" />
          About {task.estimatedMinutes} min
        </p>
      ) : null}

      <div className="mt-6">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <span id="today-progress-label" className="text-slate-200">
            Training progress
          </span>
          <span className="font-semibold text-white">{percentage}</span>
        </div>
        <div
          role="progressbar"
          aria-labelledby="today-progress-label"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={completionPercentage}
          aria-valuetext={`${percentage} of assigned training complete`}
          className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-white/15"
        >
          <div className="h-full rounded-full bg-[#9bdc28]" style={{ width: `${barWidth}%` }} />
        </div>
      </div>

      <Link
        href={task.href}
        aria-label={`Continue ${activity.toLowerCase()}: ${task.title}`}
        className="mt-7 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#9bdc28] px-5 py-3 text-sm font-bold text-[#102a43] transition-colors hover:bg-[#b6eb6f] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#b6eb6f]/60 sm:w-auto"
      >
        Continue
        <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </section>
  );
}

export function TodayEmptyState() {
  return (
    <section
      id="mission"
      aria-labelledby="today-empty-title"
      className="scroll-mt-28 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8"
    >
      <h2 id="today-empty-title" className="text-xl font-semibold tracking-tight text-slate-900 sm:text-2xl">
        You&apos;re all caught up
      </h2>
      <p className="mt-2 text-sm leading-6 text-slate-600 sm:text-base">
        There&apos;s no training for you to do right now. New training will appear here when it&apos;s assigned to you.
      </p>
    </section>
  );
}
