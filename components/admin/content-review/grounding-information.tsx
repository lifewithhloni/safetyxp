import { AlertTriangle, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { AiPackageContentEntry, AiPackageView } from "@/services/ai/ai-package-read.service";
import { GROUNDING_REASON_LABELS } from "@/components/admin/content-review/content-review-labels";
import { readSourceReference, type SourceReferenceView } from "@/components/admin/content-review/content-shapes";
import { ContentTypeSection, SourceReferenceList } from "@/components/admin/content-review/content-blocks";
import { percentLabel } from "@/components/admin/content-review/package-detail-labels";

/**
 * Phase 10 Stage R10.3-2C.2: the read-only grounding panel. It shows the server's R9.5 decision as
 * computed by the package read service: outcome, reason codes, the model's self-reported confidence
 * against the threshold, counts, issues (errors and warnings kept apart, severities unchanged) and
 * source references. It offers no acknowledgement or override.
 */

type Grounding = AiPackageView["grounding"];

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white px-3 py-2">
      <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-lg font-semibold text-slate-900">{value}</dd>
    </div>
  );
}

function IssueList({ title, issues, tone }: { title: string; issues: Grounding["errors"]; tone: "error" | "warning" }) {
  if (issues.length === 0) return null;
  const style = tone === "error" ? "border-rose-200 bg-rose-50 text-rose-900" : "border-amber-200 bg-amber-50 text-amber-900";
  const Icon = tone === "error" ? XCircle : AlertTriangle;
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title} ({issues.length})</p>
      <ul className="mt-1 space-y-1">
        {issues.map((issue, index) => (
          <li key={index} className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-sm ${style}`}>
            <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="sr-only">{issue.severity === "error" ? "Error:" : "Warning:"}</span>
            <span className="whitespace-pre-line break-words">{issue.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The service's references are already field-by-field strings or null; re-read for display only. */
function references(grounding: Grounding): SourceReferenceView[] {
  return grounding.sourceReferences
    .map((reference) => readSourceReference(reference))
    .filter((reference): reference is SourceReferenceView => reference !== null);
}

export function GroundingInformation({ grounding, entry, acknowledgementRequired }: {
  grounding: Grounding;
  entry: AiPackageContentEntry | undefined;
  acknowledgementRequired: boolean;
}) {
  const decision = grounding.status === "evaluated" ? grounding.decision : null;
  return (
    <ContentTypeSection type="grounding" entry={entry}>
      {decision === null ? (
        <p className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Grounding information is unavailable for this package, so it could not be evaluated. A package without an evaluated grounding check cannot be approved.
        </p>
      ) : (
        <div className="space-y-4">
          {decision.outcome === "blocked" ? (
            <div role="status" className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
              <p className="flex items-center gap-2 font-semibold"><ShieldAlert aria-hidden="true" className="h-4 w-4" />Blocked by the automated grounding check</p>
              <p className="mt-1">This blocks approval of the package and cannot be overridden.</p>
              {decision.reasons.length > 0 ? (
                <ul className="mt-2 space-y-1">
                  {decision.reasons.map((reason) => (
                    <li key={reason}>
                      {GROUNDING_REASON_LABELS[reason] ? `${GROUNDING_REASON_LABELS[reason][0].toUpperCase()}${GROUNDING_REASON_LABELS[reason].slice(1)}` : "Unrecognised reason"}{" "}
                      <code className="rounded bg-white/70 px-1 text-xs">{reason}</code>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : (
            <div role="status" className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
              <p className="flex items-center gap-2 font-semibold"><ShieldCheck aria-hidden="true" className="h-4 w-4" />Passed the automated grounding check</p>
              {decision.warningIssueCount > 0 ? (
                <p className="mt-1">
                  {decision.warningIssueCount === 1 ? "1 warning was" : `${decision.warningIssueCount} warnings were`} reported.
                  {acknowledgementRequired ? " The reviewer must acknowledge the warnings when approving the package." : ""}
                </p>
              ) : <p className="mt-1">No warnings were reported.</p>}
            </div>
          )}

          <dl className="grid gap-2 sm:grid-cols-4">
            <Count label="Errors" value={decision.errorIssueCount} />
            <Count label="Warnings" value={decision.warningIssueCount} />
            <Count label="References" value={decision.referenceCount} />
            <div className="rounded-2xl border border-slate-200 bg-white px-3 py-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Model confidence</dt>
              <dd className="mt-0.5 text-lg font-semibold text-slate-900">{percentLabel(decision.confidence) ?? "Not reported"}</dd>
              <dd className="text-xs text-slate-500">Required: {percentLabel(decision.threshold) ?? "unknown"}</dd>
            </div>
          </dl>
          <p className="text-xs text-slate-500">
            Confidence is the AI model&apos;s own estimate. It is not evidence that the content is accurate.
            {grounding.grounded === null ? null : grounding.grounded ? " The model judged the content to be grounded in the policy." : " The model judged the content not to be grounded in the policy."}
            {decision.documentIdMismatchCount > 0 ? ` ${decision.documentIdMismatchCount} reference(s) named a different document; the trusted source document was used.` : null}
          </p>

          <IssueList title="Errors" issues={grounding.errors} tone="error" />
          <IssueList title="Warnings" issues={grounding.warnings} tone="warning" />
          <SourceReferenceList references={references(grounding)} label="Grounding source references" />
        </div>
      )}
      <p className="mt-3 text-xs italic text-slate-500">{grounding.notice}</p>
    </ContentTypeSection>
  );
}
