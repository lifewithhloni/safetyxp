import { CheckCircle2, History, XCircle } from "lucide-react";
import type { PackageHistory } from "@/services/ai/ai-package-history.service";
import { DECISION_LABELS, formatReviewDateTime } from "@/components/admin/content-review/content-review-labels";
import { contentStatusLabel } from "@/components/admin/content-review/package-detail-labels";

/**
 * Phase 10 Stage R10.3-2C.3: the read-only "Package Review History" section of the package detail page.
 *
 * Renders exactly what readAiPackageHistory returns (migration 038 package decisions, validated by the
 * shared package-decision-events validator): events in the service's order (oldest first), each with
 * its decision, status change, reviewer display name (or a neutral fallback when the service has none),
 * time, rejection reason and grounding acknowledgement. Malformed events are never shown; the service
 * counts them in omittedEventCount, and `truncated` says more events exist than were returned. No ids,
 * hashes or audit metadata exist in the response, and none are rendered. There are no controls.
 */

export type PackageHistoryState =
  | Readonly<{ kind: "found"; history: PackageHistory }>
  /** The history could not be read, or the job was no longer found by the history read. */
  | Readonly<{ kind: "error" }>;

const HEADING_ID = "package-review-history";

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <section aria-labelledby={HEADING_ID} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-start gap-3">
        <div className="rounded-2xl bg-slate-100 p-2 text-slate-600"><History aria-hidden="true" className="h-5 w-5" /></div>
        <div>
          <h3 id={HEADING_ID} className="text-lg font-semibold text-slate-900">Package Review History</h3>
          <p className="mt-1 text-sm text-slate-600">Recorded approval and rejection decisions for this package, oldest first.</p>
        </div>
      </div>
      <div className="mt-4 space-y-3">{children}</div>
    </section>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <p className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">{children}</p>;
}

function GroundingLine({ event }: { event: PackageHistory["events"][number] }) {
  // Migration 038 records an acknowledgement and a warning count for approvals only.
  if (event.decision !== "approved") return null;
  const count = event.groundingWarningCount;
  if (event.groundingAcknowledged) {
    return <p className="text-sm text-slate-700">Grounding warnings acknowledged{count !== null ? ` (${count === 1 ? "1 warning" : `${count} warnings`})` : ""}.</p>;
  }
  return count === 0 ? <p className="text-sm text-slate-700">No grounding warnings needed acknowledging.</p> : null;
}

export function PackageHistorySection({ state }: { state: PackageHistoryState }) {
  if (state.kind === "error") {
    return (
      <Frame>
        <p role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          The review history could not be loaded. The rest of the package is shown above and below. Please try again later.
        </p>
      </Frame>
    );
  }

  const { events, omittedEventCount, truncated } = state.history;
  return (
    <Frame>
      {events.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          {omittedEventCount > 0 ? "No review decisions can be shown for this package." : "No review decisions have been recorded for this package."}
        </p>
      ) : (
        <ol aria-label="Review decisions" className="space-y-3">
          {events.map((event, index) => {
            const approved = event.decision === "approved";
            const Icon = approved ? CheckCircle2 : XCircle;
            return (
              <li key={index} className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${approved ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>
                    <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                    {DECISION_LABELS[event.decision]}
                  </span>
                  <time dateTime={event.decidedAt} className="text-sm text-slate-500">{formatReviewDateTime(event.decidedAt)}</time>
                </div>
                <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Reviewer</dt>
                    <dd className="mt-0.5 break-words text-slate-800">{event.reviewerName ?? "Reviewer not available"}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Status change</dt>
                    <dd className="mt-0.5 text-slate-800">{contentStatusLabel(event.fromStatus)} → {contentStatusLabel(event.toStatus)}</dd>
                  </div>
                </dl>
                {event.rejectionReason !== null ? (
                  <div className="mt-3">
                    <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Rejection reason</p>
                    <p className="mt-0.5 whitespace-pre-line break-words text-sm text-slate-800">{event.rejectionReason}</p>
                  </div>
                ) : null}
                <div className="mt-2"><GroundingLine event={event} /></div>
              </li>
            );
          })}
        </ol>
      )}
      {omittedEventCount > 0 ? (
        <Notice>
          {omittedEventCount === 1 ? "1 recorded event is" : `${omittedEventCount} recorded events are`} not shown because {omittedEventCount === 1 ? "it does" : "they do"} not match the expected decision record format.
        </Notice>
      ) : null}
      {truncated ? (
        <Notice>
          This package has more recorded events than can be shown here. Only the earliest {events.length + omittedEventCount} are included above.
        </Notice>
      ) : null}
    </Frame>
  );
}
