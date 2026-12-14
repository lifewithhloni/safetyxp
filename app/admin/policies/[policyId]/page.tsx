import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { AdminShell } from "@/features/admin/admin-shell";
import { PageContainer } from "@/components/admin/page-container";
import { formatPolicyDate, PolicyStatusBadge } from "@/components/admin/policy-directory";
import { PolicyDocumentList } from "@/components/admin/policy-document-list";
import { PolicyDocumentUpload } from "@/components/admin/policy-document-upload";
import {
  getCompanyPolicyDetail,
  PolicyManagementError,
  type PolicyDetail,
} from "@/services/admin/policy-management.service";
import {
  EmployeeAccessError,
  getCompanyAdminSupabase,
  redirectForEmployeeAccessError,
} from "@/services/admin/employee-management.service";
import { PolicyGenerationPanel, type PolicyGenerationStatesState } from "@/components/admin/policy-generation-panel";
import { readPolicyGenerationStates } from "@/services/ai/policy-generation-state.service";

type PageProps = {
  params: Promise<{ policyId: string }>;
};

function BackToPolicies() {
  return (
    <Link
      href="/admin/policies"
      className="inline-flex min-h-10 items-center gap-2 rounded-lg px-1 text-sm font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700"
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      Back to policies
    </Link>
  );
}

function PolicyLoadError() {
  return (
    <div role="alert" className="rounded-3xl border border-rose-200 bg-white p-5 text-sm text-rose-800 shadow-sm">
      <h2 className="font-semibold">Policy details could not be loaded</h2>
      <p className="mt-1">Please try again. The policy and its documents have not been changed.</p>
    </div>
  );
}

/**
 * Reads the policy and records the server time at which its documents' stored status was read, so
 * every row's "Extraction interrupted" decision (display only) uses that one instant.
 */
async function readPolicyDetail(policyId: string): Promise<{ detail: PolicyDetail; readAt: number }> {
  const detail = await getCompanyPolicyDetail(policyId);
  return { detail, readAt: Date.now() };
}

/**
 * Phase 10 Stage R10.3-2C.5: the AI generation state of the policy's documents (read-only service,
 * company from the verified profile). Contained: any failure is a section-level "error" that offers
 * no generation action, and never affects the rest of the policy page.
 */
async function readGenerationStates(detail: PolicyDetail): Promise<PolicyGenerationStatesState> {
  try {
    const { profile } = await getCompanyAdminSupabase();
    const result = await readPolicyGenerationStates({
      verifiedCompanyId: profile.company_id,
      policyId: detail.policy.id,
      documentIds: detail.documents.map((document) => document.id),
    });
    return result.kind === "found" ? { kind: "found", states: result.documents } : { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}

export default async function PolicyDetailPage({ params }: PageProps) {
  const { policyId } = await params;
  let detail: PolicyDetail | null = null;
  let readAt: number | undefined;
  let notFoundResult = false;

  try {
    ({ detail, readAt } = await readPolicyDetail(policyId));
  } catch (error) {
    if (error instanceof EmployeeAccessError) {
      redirectForEmployeeAccessError(error);
    }
    if (error instanceof PolicyManagementError && error.code === "not_found") {
      notFoundResult = true;
    }
  }

  if (notFoundResult) {
    notFound();
  }

  if (!detail) {
    return (
      <AdminShell title="Policy" description="Policy details and documents." breadcrumb={["Admin", "Policies"]}>
        <PageContainer>
          <div className="space-y-6">
            <BackToPolicies />
            <PolicyLoadError />
          </div>
        </PageContainer>
      </AdminShell>
    );
  }

  const { policy, documents } = detail;
  const generationStates = await readGenerationStates(detail);

  return (
    <AdminShell title={policy.title} description="Policy details and documents." breadcrumb={["Admin", "Policies", policy.title]}>
      <PageContainer>
        <div className="space-y-6">
          <BackToPolicies />

          <header className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#315a12]">Policy</p>
                <h2 className="mt-1 break-words text-2xl font-bold tracking-tight text-[#102a43] sm:text-3xl">{policy.title}</h2>
              </div>
              <PolicyStatusBadge status={policy.status} />
            </div>
            {policy.description ? (
              <p className="mt-3 whitespace-pre-line break-words text-sm leading-6 text-slate-600">{policy.description}</p>
            ) : null}
            <p className="mt-4 text-sm text-slate-500">
              Created <time dateTime={policy.created_at}>{formatPolicyDate(policy.created_at)}</time>
            </p>
          </header>

          <PolicyDocumentUpload policyId={policy.id} existingFileNames={documents.map((document) => document.file_name)} />

          <section aria-labelledby="policy-documents-heading" className="space-y-3">
            <h3 id="policy-documents-heading" className="text-lg font-semibold text-slate-900">Documents</h3>
            <PolicyDocumentList documents={documents} now={readAt} policyId={policy.id} />
          </section>

          <PolicyGenerationPanel policyId={policy.id} documents={documents} states={generationStates} />
        </div>
      </PageContainer>
    </AdminShell>
  );
}
