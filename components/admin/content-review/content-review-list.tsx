import Link from "next/link";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, ClipboardList, FileText, Loader2 } from "lucide-react";
import { EmptyState } from "@/components/admin/empty-state";
import type { PackageListItem } from "@/services/ai/ai-package-list.service";
import type { FailedJobView } from "@/services/ai/ai-failed-jobs.service";
import {
  CONTENT_REVIEW_EMPTY_STATES,
  CONTENT_REVIEW_VIEW_LABELS,
  CONTENT_REVIEW_VIEWS,
  DECISION_LABELS,
  QUEUE_STATE_LABELS,
  completenessLabel,
  contentReviewListHref,
  contentReviewPackageHref,
  failedJobExplanation,
  formatReviewDate,
  formatReviewDateTime,
  jobStatusDisplay,
  type ContentReviewView,
} from "@/components/admin/content-review/content-review-labels";

/**
 * Phase 10 Stage R10.3-2C.1: the presentational parts of the AI Content Review list. Server-renderable
 * (no client state); they render only the allowlisted fields the list services return. Read-only: the
 * single action is a link to the package detail route.
 */

const VIEW_ICONS = {
  review: ClipboardList,
  in_progress: Loader2,
  decided: CheckCircle2,
  failed: AlertTriangle,
} as const;

const LINK_CLASS =
  "inline-flex min-h-10 items-center rounded-lg px-1 text-sm font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700";

export function ContentReviewViewTabs({ active }: { active: ContentReviewView | null }) {
  return (
    <nav aria-label="Package views" className="flex flex-wrap gap-2">
      {CONTENT_REVIEW_VIEWS.map((view) => {
        const Icon = VIEW_ICONS[view];
        const current = view === active;
        return (
          <Link
            key={view}
            href={contentReviewListHref(view)}
            aria-current={current ? "page" : undefined}
            className={`inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 ${
              current ? "bg-[#0b3d91] text-white shadow-sm" : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Icon aria-hidden="true" className="h-4 w-4" />
            {CONTENT_REVIEW_VIEW_LABELS[view].label}
          </Link>
        );
      })}
    </nav>
  );
}

export function JobStatusBadge({ status }: { status: string }) {
  const display = jobStatusDisplay(status);
  return <span className={`inline-flex shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${display.className}`}>{display.label}</span>;
}

function SourceLine({ policyTitle, documentFileName }: { policyTitle: string | null; documentFileName: string | null }) {
  return (
    <div className="min-w-0">
      <h3 className="break-words text-lg font-semibold text-slate-900">{policyTitle ?? "Policy unavailable"}</h3>
      <p className="mt-1 flex min-w-0 items-center gap-1.5 text-sm text-slate-600">
        <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
        <span className="break-all">{documentFileName ?? "Document unavailable"}</span>
      </p>
    </div>
  );
}

function PackageDetails({ item }: { item: PackageListItem }) {
  const details: Array<{ key: string; term: string; value: React.ReactNode }> = [
    { key: "created", term: "Created", value: <time dateTime={item.createdAt}>{formatReviewDate(item.createdAt)}</time> },
  ];
  if (item.queueState) {
    details.push({ key: "queue", term: "Generation", value: QUEUE_STATE_LABELS[item.queueState] });
  }
  if (item.status !== "QUEUED" && item.status !== "ANALYZING" && item.status !== "GENERATING" && item.status !== "VALIDATING") {
    details.push({
      key: "content",
      term: "Content",
      value: (
        <span>
          {completenessLabel(item.content.canonicalTypeCount)}
          {item.content.complete ? null : <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">Incomplete</span>}
        </span>
      ),
    });
  }
  if (item.latestDecision) {
    const decision = item.latestDecision;
    details.push({
      key: "decision",
      term: "Decision",
      value: (
        <span>
          {DECISION_LABELS[decision.decision]} by {decision.reviewerName ?? "an unknown reviewer"} on{" "}
          <time dateTime={decision.decidedAt}>{formatReviewDateTime(decision.decidedAt)}</time>
        </span>
      ),
    });
  }
  return (
    <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
      {details.map((detail) => (
        <div key={detail.key} className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">{detail.term}</dt>
          <dd className="mt-0.5 break-words text-slate-700">{detail.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Packages with generated content can be opened; jobs still generating have nothing to review yet. */
const OPENABLE_STATUSES: ReadonlySet<string> = new Set(["READY_FOR_REVIEW", "APPROVED", "REJECTED", "PUBLISHED"]);

export function PackageReviewList({ view, packages }: { view: Exclude<ContentReviewView, "failed">; packages: readonly PackageListItem[] }) {
  if (packages.length === 0) {
    const empty = CONTENT_REVIEW_EMPTY_STATES[view];
    return <EmptyState title={empty.title} description={empty.description} />;
  }
  return (
    <ul aria-label={`${CONTENT_REVIEW_VIEW_LABELS[view].label} packages`} className="space-y-4">
      {packages.map((item) => (
        <li key={item.jobId} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SourceLine policyTitle={item.policyTitle} documentFileName={item.documentFileName} />
            <JobStatusBadge status={item.status} />
          </div>
          <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
            <PackageDetails item={item} />
            {OPENABLE_STATUSES.has(item.status) ? (
              <Link href={contentReviewPackageHref(item.jobId)} className={LINK_CLASS}>
                Review package
                <ArrowRight aria-hidden="true" className="ml-2 h-4 w-4" />
              </Link>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function FailedJobList({ jobs }: { jobs: readonly FailedJobView[] }) {
  if (jobs.length === 0) {
    const empty = CONTENT_REVIEW_EMPTY_STATES.failed;
    return <EmptyState title={empty.title} description={empty.description} />;
  }
  return (
    <ul aria-label="Failed generation jobs" className="space-y-4">
      {jobs.map((job) => (
        <li key={job.id} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SourceLine policyTitle={job.policyTitle} documentFileName={job.documentFileName} />
            <JobStatusBadge status={job.status} />
          </div>
          <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Created</dt>
              <dd className="mt-0.5 text-slate-700"><time dateTime={job.createdAt}>{formatReviewDate(job.createdAt)}</time></dd>
            </div>
            <div>
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Failed</dt>
              <dd className="mt-0.5 text-slate-700"><time dateTime={job.updatedAt}>{formatReviewDateTime(job.updatedAt)}</time></dd>
            </div>
            {job.attemptCount !== null ? (
              <div>
                <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Attempts</dt>
                <dd className="mt-0.5 text-slate-700">{job.attemptCount}</dd>
              </div>
            ) : null}
          </dl>
          <div className="mt-4 rounded-2xl border border-rose-100 bg-rose-50/60 px-4 py-3 text-sm text-rose-900">
            {/* lastMessage is one of the service's fixed messages, or null. */}
            {job.lastMessage ? <p className="font-medium">{job.lastMessage}</p> : null}
            <ul className={`${job.lastMessage ? "mt-1 " : ""}list-disc space-y-0.5 pl-5`}>
              {failedJobExplanation(job.diagnostics).map((line) => <li key={line}>{line}</li>)}
            </ul>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ContentReviewPagination({ view, cursor, nextCursor }: { view: ContentReviewView; cursor: string | null; nextCursor: string | null }) {
  if (!cursor && !nextCursor) return null;
  return (
    <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-3">
      {cursor ? (
        <Link href={contentReviewListHref(view)} className={LINK_CLASS}>
          <ArrowLeft aria-hidden="true" className="mr-2 h-4 w-4" />
          Back to first page
        </Link>
      ) : <span />}
      {nextCursor ? (
        <Link href={contentReviewListHref(view, nextCursor)} className={LINK_CLASS}>
          Next page
          <ArrowRight aria-hidden="true" className="ml-2 h-4 w-4" />
        </Link>
      ) : null}
    </nav>
  );
}

/** A fixed, safe notice; never contains backend error text. */
export function ContentReviewNotice({ tone, title, message, action }: {
  tone: "error" | "warning";
  title: string;
  message: string;
  action?: { href: string; label: string };
}) {
  const style = tone === "error" ? "border-rose-200 text-rose-800" : "border-amber-200 text-amber-900";
  return (
    <div role="alert" className={`rounded-3xl border bg-white p-5 text-sm shadow-sm ${style}`}>
      <h3 className="font-semibold">{title}</h3>
      <p className="mt-1">{message}</p>
      {action ? (
        <Link href={action.href} className={`mt-2 ${LINK_CLASS}`}>
          {action.label}
        </Link>
      ) : null}
    </div>
  );
}
