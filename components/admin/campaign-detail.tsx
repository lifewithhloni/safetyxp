import Link from "next/link";
import type {
  CampaignAssessmentSettings,
  CampaignRecord,
  LearningModuleRecord,
} from "@/services/admin/campaign-management.service";
import { CampaignModuleManager } from "@/components/admin/campaign-module-manager";
import { CampaignAssignmentManager } from "@/components/admin/campaign-assignment-manager";
import { CampaignLifecyclePanel, type CampaignLifecycleIssue } from "@/components/admin/campaign-lifecycle-panel";

/** R10.3-2D.4: the server's publication readiness read (check_campaign_publication), or its contained failure. */
export type CampaignLifecycleLoad =
  | { kind: "found"; status: string; publishedAt: string | null; publishable: boolean; archivable: boolean; issues: CampaignLifecycleIssue[] }
  | { kind: "error" };

function formatDate(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function formatStatus(status: string) {
  return status.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

const FROZEN_STATUSES: readonly string[] = ["published", "archived"];
const yesNo = (value: boolean) => (value ? "Required" : "Not required");

/** R10.3-2D.4.1: read-only assessment settings; frozen by the database once published (migration 044). */
function AssessmentSettings({ settings, status }: { settings: CampaignAssessmentSettings; status: string }) {
  const frozen = FROZEN_STATUSES.includes(status);
  const rows: Array<[string, string]> = [
    ["Lessons", yesNo(settings.required_lesson_completion)],
    ["Knowledge check", yesNo(settings.required_quiz_completion)],
    ["Scenarios", yesNo(settings.required_scenario_completion)],
    ["Final assessment", yesNo(settings.requires_final_assessment)],
    ["Knowledge check pass mark", `${Number(settings.minimum_quiz_score)}%`],
  ];
  if (settings.requires_final_assessment) {
    rows.push(["Final assessment pass mark", `${Number(settings.minimum_final_assessment_score)}%`]);
  }
  return (
    <section aria-labelledby="assessment-settings" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
      <h3 id="assessment-settings" className="text-lg font-semibold text-slate-950">Assessment requirements</h3>
      <p className="mt-1 text-sm text-slate-600">
        {frozen
          ? "Locked. A published campaign keeps the assessment requirements and pass marks its employees were assigned under. Use a new campaign for different requirements."
          : "These requirements decide when an employee has completed the campaign. They are locked when the campaign is published."}
      </p>
      <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</dt>
            <dd className="mt-1 text-sm font-medium text-slate-900">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function CampaignDetail({
  campaign,
  modules,
  lifecycle,
  assessment,
}: {
  campaign: CampaignRecord;
  modules: LearningModuleRecord[];
  lifecycle?: CampaignLifecycleLoad;
  assessment?: CampaignAssessmentSettings | null;
}) {
  return (
    <div className="space-y-6">
      <Link
        href="/admin/learning-campaigns"
        className="inline-flex min-h-10 items-center rounded-lg pr-3 text-sm font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700"
      >
        <span aria-hidden="true" className="mr-2 text-lg">←</span>
        All campaigns
      </Link>

      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#0b3d91]">Campaign details</p>
            <h2 className="mt-1 break-words text-2xl font-semibold tracking-tight text-slate-950">{campaign.name}</h2>
            {campaign.description ? (
              <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-600">{campaign.description}</p>
            ) : null}
          </div>
          <span className="inline-flex rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
            {formatStatus(campaign.status)}
          </span>
        </div>

        <dl className="mt-7 grid gap-x-8 gap-y-5 border-t border-slate-100 pt-6 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Official deadline</dt>
            <dd className="mt-1 text-sm font-medium text-slate-900">{formatDate(campaign.official_deadline)}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Learning deadline</dt>
            <dd className="mt-1 text-sm font-medium text-slate-900">{formatDate(campaign.learning_deadline)}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Buffer</dt>
            <dd className="mt-1 text-sm font-medium text-slate-900">
              {campaign.buffer_days} {campaign.buffer_days === 1 ? "day" : "days"}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Created</dt>
            <dd className="mt-1 text-sm font-medium text-slate-900">{formatDate(campaign.created_at)}</dd>
          </div>
          {campaign.published_at ? (
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">Published</dt>
              <dd className="mt-1 text-sm font-medium text-slate-900">{formatDate(campaign.published_at)}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      {assessment ? <AssessmentSettings settings={assessment} status={campaign.status} /> : null}

      {lifecycle?.kind === "found" ? (
        <CampaignLifecyclePanel
          campaignId={campaign.id}
          status={lifecycle.status}
          publishedAt={lifecycle.publishedAt}
          publishable={lifecycle.publishable}
          archivable={lifecycle.archivable}
          issues={lifecycle.issues}
        />
      ) : lifecycle?.kind === "error" ? (
        <div role="alert" className="rounded-2xl border border-amber-200 bg-white p-5 text-sm text-amber-900 shadow-sm">
          <h3 className="font-semibold">Publication status could not be loaded</h3>
          <p className="mt-1">Refresh the page to try again. The campaign has not been changed.</p>
        </div>
      ) : null}

      <CampaignAssignmentManager campaignId={campaign.id} />
      <CampaignModuleManager campaignId={campaign.id} initialModules={modules} />
    </div>
  );
}
