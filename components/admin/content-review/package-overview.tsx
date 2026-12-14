import Link from "next/link";
import { ArrowLeft, FileText, Info } from "lucide-react";
import type { AiPackageView } from "@/services/ai/ai-package-read.service";
import { formatExtractionStatus } from "@/components/admin/policy-document-list";
import {
  CONTENT_REVIEW_BASE_PATH,
  PACKAGE_CONTENT_TYPE_COUNT,
  SOURCE_CHECK_LABELS,
  formatReviewDate,
  formatReviewDateTime,
} from "@/components/admin/content-review/content-review-labels";
import {
  CLASSIFICATION_LABELS,
  CONTENT_TYPE_LABELS,
  DECIDED_JOB_STATUSES,
  ELIGIBILITY_REASON_LABELS,
  SOURCE_INTEGRITY_LABELS,
  TONE_CLASSES,
  detailJobStatusDisplay,
  type Tone,
} from "@/components/admin/content-review/package-detail-labels";

/**
 * Phase 10 Stage R10.3-2C.2: the header and overview of the package detail page. Every status here is
 * the server's (readAiPackage and its evaluator); the page translates it into words and never decides
 * eligibility itself. No hash, digest or internal database id is rendered.
 */

export function BackToContentReview() {
  return (
    <Link
      href={CONTENT_REVIEW_BASE_PATH}
      className="inline-flex min-h-10 items-center gap-2 rounded-lg px-1 text-sm font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700"
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      Back to AI Content Review
    </Link>
  );
}

function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={`inline-flex shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${TONE_CLASSES[tone]}`}>{children}</span>;
}

/** The time the package content was generated: the present rows' shared envelope timestamp. */
function generatedAtOf(view: Pick<AiPackageView, "content">): string | null {
  if (!view.content) return null;
  for (const entry of Object.values(view.content)) {
    if (entry.state === "present" && entry.generatedAt && Number.isFinite(Date.parse(entry.generatedAt))) return entry.generatedAt;
  }
  return null;
}

export function PackageHeader({ view }: { view: Pick<AiPackageView, "package" | "content"> }) {
  const status = detailJobStatusDisplay(view.package.jobStatus);
  const generatedAt = generatedAtOf(view);
  return (
    <header className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-[#315a12]">Training package review</p>
          <h2 className="mt-1 break-words text-2xl font-bold tracking-tight text-[#102a43] sm:text-3xl">{view.package.policy?.title ?? "Policy unavailable"}</h2>
          <p className="mt-2 flex min-w-0 items-center gap-1.5 text-sm text-slate-600">
            <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
            <span className="break-all">{view.package.sourceDocument?.fileName ?? "Source document unavailable"}</span>
          </p>
        </div>
        <span className={`inline-flex shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${status.className}`}>{status.label}</span>
      </div>
      <p className="mt-3 max-w-3xl text-sm text-slate-600">
        An administrative review of AI-generated training material. The package is decided as a whole; this page does not change it.
      </p>
      <p className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm text-slate-500">
        {view.package.createdAt ? <span>Created <time dateTime={view.package.createdAt}>{formatReviewDate(view.package.createdAt)}</time></span> : null}
        {generatedAt ? <span>Generated <time dateTime={generatedAt}>{formatReviewDateTime(generatedAt)}</time></span> : null}
      </p>
    </header>
  );
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 border-b border-slate-100 py-3 last:border-b-0 sm:grid-cols-[12rem_1fr] sm:gap-4">
      <dt className="text-sm font-semibold text-slate-600">{term}</dt>
      <dd className="min-w-0 text-sm text-slate-800">{children}</dd>
    </div>
  );
}

type OverviewView = Pick<AiPackageView, "package" | "source" | "completeness" | "eligibility" | "grounding" | "approvalConstraints" | "content">;

export function PackageOverview({ view }: { view: OverviewView }) {
  const document = view.package.sourceDocument;
  const integrity = SOURCE_INTEGRITY_LABELS[view.source.status] ?? { label: "Unknown", tone: "neutral" as Tone };
  const sourceCode = view.source.code !== null && Object.hasOwn(SOURCE_CHECK_LABELS, view.source.code) ? SOURCE_CHECK_LABELS[view.source.code] : null;
  const presentCount = view.content ? Object.values(view.content).filter((entry) => entry.state === "present").length : 0;
  const decided = DECIDED_JOB_STATUSES.includes(view.package.jobStatus);
  const decision = view.grounding.status === "evaluated" ? view.grounding.decision : null;
  const { completeness, eligibility } = view;

  return (
    <section aria-labelledby="package-overview" className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <h3 id="package-overview" className="text-lg font-semibold text-slate-900">Package overview</h3>
      <dl className="mt-3">
        <Row term="Generation status">
          {view.package.state === "generated" ? "Training content has been generated." : "No training content has been generated for this job."}
          {view.package.attemptCount !== null ? <span className="ml-2 text-slate-500">({view.package.attemptCount === 1 ? "1 attempt" : `${view.package.attemptCount} attempts`})</span> : null}
        </Row>
        <Row term="Source document">
          {document ? (
            <span>
              {formatExtractionStatus(document.processingStatus ?? "")}
              {document.pageCount !== null ? <span className="ml-2 text-slate-500">({document.pageCount === 1 ? "1 page" : `${document.pageCount} pages`})</span> : null}
            </span>
          ) : "The source document could not be found."}
        </Row>
        <Row term="Source integrity">
          <Badge tone={integrity.tone}>{integrity.label}</Badge>
          {sourceCode ? <p className="mt-1 text-slate-600">{sourceCode}</p> : null}
        </Row>
        <Row term="Content completeness">
          {view.content === null ? "Not applicable: no content was generated." : (
            <div className="space-y-1">
              <p>
                {presentCount}/{PACKAGE_CONTENT_TYPE_COUNT} content types present{" "}
                <Badge tone={completeness.complete ? "success" : "warning"}>{completeness.complete ? "Complete" : "Incomplete"}</Badge>
              </p>
              {completeness.missingTypes.length > 0 ? <p className="text-slate-600">Missing: {completeness.missingTypes.map((type) => CONTENT_TYPE_LABELS[type]).join(", ")}</p> : null}
              {completeness.duplicateTypes.length > 0 ? <p className="text-slate-600">Appears more than once: {completeness.duplicateTypes.map((type) => CONTENT_TYPE_LABELS[type]).join(", ")}</p> : null}
              {completeness.unexpectedTypes.length > 0 ? <p className="text-slate-600">{completeness.unexpectedTypes.length === 1 ? "1 unexpected content type" : `${completeness.unexpectedTypes.length} unexpected content types`} found.</p> : null}
              {completeness.excludedRowCount > 0 ? <p className="text-slate-600">{completeness.excludedRowCount === 1 ? "1 content row is" : `${completeness.excludedRowCount} content rows are`} not shown because {completeness.excludedRowCount === 1 ? "it does" : "they do"} not belong to this package.</p> : null}
            </div>
          )}
        </Row>
        <Row term="Grounding outcome">
          {decision === null ? <Badge tone="warning">Not evaluated</Badge>
            : decision.outcome === "blocked" ? <Badge tone="danger">Blocked</Badge>
              : <Badge tone="success">Passed{decision.warningIssueCount > 0 ? ` with ${decision.warningIssueCount === 1 ? "1 warning" : `${decision.warningIssueCount} warnings`}` : ""}</Badge>}
        </Row>
        <Row term="Review eligibility">
          {decided ? (
            <p>This package has already been decided. It is no longer awaiting review.</p>
          ) : (
            <div className="space-y-2">
              <Badge tone={eligibility.eligible ? "success" : "danger"}>
                {eligibility.eligible ? "Eligible for review" : `Not eligible: ${CLASSIFICATION_LABELS[eligibility.classification] ?? "Unknown reason"}`}
              </Badge>
              {eligibility.reasons.length > 0 ? (
                <ul className="list-disc space-y-0.5 pl-5 text-slate-700">
                  {eligibility.reasons.map((reason) => <li key={reason}>{ELIGIBILITY_REASON_LABELS[reason] ?? "Unrecognised reason"}</li>)}
                </ul>
              ) : null}
              {view.approvalConstraints.policyAllowsApproval ? null : (
                <p className="text-slate-700">The policy is archived or unavailable, so this package cannot be approved.</p>
              )}
              <p className="flex items-start gap-1.5 text-xs text-slate-500">
                <Info aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Eligibility is decided by the server and is checked again when a decision is made. It cannot be overridden here.
              </p>
            </div>
          )}
        </Row>
      </dl>
    </section>
  );
}
