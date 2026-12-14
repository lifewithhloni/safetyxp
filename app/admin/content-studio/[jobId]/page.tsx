import { notFound } from "next/navigation";
import { AdminShell } from "@/features/admin/admin-shell";
import { PageContainer } from "@/components/admin/page-container";
import { BackToContentReview, PackageHeader, PackageOverview } from "@/components/admin/content-review/package-overview";
import { EmployeeTrainingContent } from "@/components/admin/content-review/employee-training-content";
import { InternalReviewPanel } from "@/components/admin/content-review/internal-review-panel";
import { PackageHistorySection, type PackageHistoryState } from "@/components/admin/content-review/package-history";
import { PackageDecisionPanel } from "@/components/admin/content-review/package-decision-panel";
import type { DecisionTarget } from "@/components/admin/content-review/package-decision";
import { EmployeeAccessError, getCompanyAdminSupabase, redirectForEmployeeAccessError } from "@/services/admin/employee-management.service";
import { readAiPackage, type AiPackageView } from "@/services/ai/ai-package-read.service";
import { readAiPackageHistory } from "@/services/ai/ai-package-history.service";
import { readPackageMaterializationState, type PackageMaterializationState } from "@/services/ai/ai-package-materialization.service";
import { PackageMaterializationPanel } from "@/components/admin/content-review/package-materialization-panel";

/**
 * Phase 10 Stage R10.3-2C.2: /admin/content-studio/[jobId], the read-only package detail page.
 *
 * Server-rendered. The caller is verified as a company administrator first (getCompanyAdminSupabase);
 * anyone else is redirected before any package data is read. The company id comes only from that
 * verified profile. The existing read service is called directly: it validates the id, reads the job
 * through the administrator's RLS session filtered by that company, and answers not_found for a
 * malformed id, a missing job and another company's job alike, which this page turns into the same
 * 404. Nothing is written; there are no review, generation or editing controls.
 *
 * R10.3-2C.3: the package's review history (readAiPackageHistory, the same company-scoped RLS reads)
 * is read in parallel with the package. It is supplementary: its failure becomes a section-level
 * message and never affects the package, whose own not-found and failure behaviour is unchanged.
 *
 * R10.3-2C.4: the Review Decision panel (a client component) sends approve or reject to the existing
 * POST routes with the server's own package digest and grounding acknowledgement values. Those are
 * handed to the browser only while a decision is actually available (they are what the request must
 * carry) and are never rendered. The routes' review service re-checks everything; after its answer the
 * panel refreshes this page, which re-reads the package and its history from the server.
 *
 * R10.3-2D.3: for an APPROVED package only, the "Use in a campaign" panel offers the company's
 * eligible draft campaigns (read through the administrator's RLS session, never the service role) and
 * sends the materialisation request. Its read is supplementary and contained like the history: a
 * failure becomes a section-level message and never affects the package. It never publishes anything.
 */

/** The panel's request inputs: the digest and the acknowledgement hash only when they can be used. */
function decisionTargetOf(view: AiPackageView): DecisionTarget {
  const anyAvailable = view.actions.approve.available || view.actions.reject.available;
  const ack = view.groundingAcknowledgement;
  const ackUsable = view.actions.approve.available && ack.required;
  return {
    jobId: view.package.jobId,
    packageDigest: anyAvailable ? view.packageDigest : null,
    acknowledgement: {
      required: ackUsable,
      groundingContentSha256: ackUsable ? ack.groundingContentSha256 : null,
      warningCount: ack.warningCount,
    },
  };
}

type PageProps = { params: Promise<{ jobId: string }> };

const SHELL = { title: "AI Content Review", description: "Review an AI-generated training package." };

type MaterializationLoad = { kind: "not_applicable" } | { kind: "found"; state: PackageMaterializationState } | { kind: "error" };

type LoadResult =
  | { kind: "found"; view: AiPackageView; history: PackageHistoryState; materialization: MaterializationLoad }
  | { kind: "not_found" }
  | { kind: "error" };

type AdminSupabase = Awaited<ReturnType<typeof getCompanyAdminSupabase>>["supabase"];

/** Only an approved package with content can be used in a campaign; the read is contained. */
async function loadMaterialization(supabase: AdminSupabase, companyId: string, view: AiPackageView): Promise<MaterializationLoad> {
  if (view.package.jobStatus !== "APPROVED" || view.content === null) return { kind: "not_applicable" };
  try {
    const state = await readPackageMaterializationState({
      supabase, companyId, jobId: view.package.jobId, policyId: view.package.policy?.id ?? null,
    });
    return { kind: "found", state };
  } catch {
    return { kind: "error" };
  }
}

/** The history read, contained: any failure (or a job the history read no longer finds) is "error". */
async function loadHistory(jobId: string, companyId: string): Promise<PackageHistoryState> {
  try {
    const result = await readAiPackageHistory({ jobId, verifiedCompanyId: companyId });
    return result.kind === "found" ? { kind: "found", history: result.history } : { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}

async function loadPackage(jobId: string): Promise<LoadResult> {
  let companyId: string;
  let supabase: AdminSupabase;
  try {
    const admin = await getCompanyAdminSupabase();
    companyId = admin.profile.company_id;
    supabase = admin.supabase;
  } catch (error) {
    if (error instanceof EmployeeAccessError) redirectForEmployeeAccessError(error);
    return { kind: "error" };
  }
  const historyRead = loadHistory(jobId, companyId);
  let view: AiPackageView;
  try {
    const result = await readAiPackage({ jobId, verifiedCompanyId: companyId });
    if (result.kind !== "found") return { kind: "not_found" };
    view = result.view;
  } catch {
    return { kind: "error" };
  }
  const [history, materialization] = await Promise.all([historyRead, loadMaterialization(supabase, companyId, view)]);
  return { kind: "found", view, history, materialization };
}

function PackageLoadError() {
  return (
    <div role="alert" className="rounded-3xl border border-rose-200 bg-white p-5 text-sm text-rose-800 shadow-sm">
      <h2 className="font-semibold">The package could not be loaded</h2>
      <p className="mt-1">Please try again. The package has not been changed.</p>
    </div>
  );
}

function MaterializationLoadError() {
  return (
    <div role="alert" className="rounded-3xl border border-amber-200 bg-white p-5 text-sm text-amber-900 shadow-sm">
      <h3 className="font-semibold">Campaign options could not be loaded</h3>
      <p className="mt-1">Refresh the page to try again. The package has not been changed.</p>
    </div>
  );
}

function NotGeneratedNotice() {
  return (
    <div role="status" className="rounded-3xl border border-slate-200 bg-white p-5 text-sm text-slate-700 shadow-sm">
      <h3 className="font-semibold text-slate-900">No training content to review</h3>
      <p className="mt-1">This generation job has not produced a package, so there is no content to show. Its status is shown above.</p>
    </div>
  );
}

export default async function PackageDetailPage({ params }: PageProps) {
  const { jobId } = await params;
  const result = await loadPackage(jobId);
  if (result.kind === "not_found") notFound();

  if (result.kind === "error") {
    return (
      <AdminShell {...SHELL} breadcrumb={["Admin", "AI Content Review", "Package"]}>
        <PageContainer>
          <div className="space-y-6">
            <BackToContentReview />
            <PackageLoadError />
          </div>
        </PageContainer>
      </AdminShell>
    );
  }

  const { view, history, materialization } = result;
  return (
    <AdminShell {...SHELL} breadcrumb={["Admin", "AI Content Review", view.package.policy?.title ?? "Package"]}>
      <PageContainer>
        <div className="space-y-6">
          <BackToContentReview />
          <PackageHeader view={view} />
          <PackageOverview view={view} />
          {view.content === null ? null : <PackageDecisionPanel target={decisionTargetOf(view)} actions={view.actions} />}
          {materialization.kind === "found" ? (
            <PackageMaterializationPanel
              jobId={view.package.jobId}
              materializedInto={materialization.state.materializedInto}
              campaigns={materialization.state.availableCampaigns}
            />
          ) : materialization.kind === "error" ? <MaterializationLoadError /> : null}
          <PackageHistorySection state={history} />
          {view.content === null ? <NotGeneratedNotice /> : (
            <>
              <EmployeeTrainingContent content={view.content} />
              <InternalReviewPanel content={view.content} grounding={view.grounding} acknowledgementRequired={view.groundingAcknowledgement.required} />
            </>
          )}
        </div>
      </PageContainer>
    </AdminShell>
  );
}
