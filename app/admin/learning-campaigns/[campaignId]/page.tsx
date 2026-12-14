import { notFound } from "next/navigation";
import { AdminShell } from "@/features/admin/admin-shell";
import { CampaignDetail, type CampaignLifecycleLoad } from "@/components/admin/campaign-detail";
import { CAMPAIGN_PUBLICATION_ISSUE_MESSAGES, getCampaignLifecycleState } from "@/services/admin/campaign-lifecycle.service";
import {
  CampaignManagementError,
  getCampaignLearningModules,
  getCompanyCampaignAssessmentSettings,
  type CampaignAssessmentSettings,
  getCompanyCampaignById,
  type CampaignRecord,
  type LearningModuleRecord,
} from "@/services/admin/campaign-management.service";
import {
  EmployeeAccessError,
  getCompanyAdminSupabase,
  redirectForEmployeeAccessError,
} from "@/services/admin/employee-management.service";

/**
 * R10.3-2D.4: the publication readiness (migration 043 check_campaign_publication) for the verified
 * administrator. Supplementary and contained: a failure becomes a section-level message.
 */
async function loadLifecycle(campaignId: string): Promise<CampaignLifecycleLoad> {
  try {
    const { profile } = await getCompanyAdminSupabase();
    const state = await getCampaignLifecycleState({
      actor: { actorId: profile.id, companyId: profile.company_id, role: profile.role },
      campaignId,
    });
    return {
      kind: "found",
      status: state.status,
      publishedAt: state.publishedAt,
      publishable: state.publishable,
      archivable: state.archivable,
      issues: state.issues.map((code) => ({ code, message: CAMPAIGN_PUBLICATION_ISSUE_MESSAGES[code] })),
    };
  } catch {
    return { kind: "error" };
  }
}

/** R10.3-2D.4.1: read-only assessment settings; a failure simply omits the section. */
async function loadAssessment(campaignId: string): Promise<CampaignAssessmentSettings | null> {
  try {
    return await getCompanyCampaignAssessmentSettings(campaignId);
  } catch {
    return null;
  }
}

type PageProps = {
  params: Promise<{ campaignId: string }>;
};

function CampaignLoadError() {
  return (
    <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
      <h2 className="font-semibold">Campaign details could not be loaded</h2>
      <p className="mt-1">Please try again. Campaign data has not been changed.</p>
    </div>
  );
}

export default async function CampaignDetailPage({ params }: PageProps) {
  const { campaignId } = await params;
  let campaign: CampaignRecord | null = null;
  let modules: LearningModuleRecord[] = [];
  let failedToLoad = false;

  try {
    campaign = await getCompanyCampaignById(campaignId);
    modules = await getCampaignLearningModules(campaign.id);
  } catch (error) {
    if (error instanceof EmployeeAccessError) {
      redirectForEmployeeAccessError(error);
    }
    if (error instanceof CampaignManagementError && error.code === "not_found") {
      notFound();
    }
    failedToLoad = true;
  }

  if (failedToLoad || !campaign) {
    return (
      <AdminShell
        title="Campaign"
        description="Campaign details and learning modules."
        breadcrumb={["Admin", "Learning Campaigns"]}
      >
        <CampaignLoadError />
      </AdminShell>
    );
  }

  return (
    <AdminShell
      title={campaign.name}
      description="Campaign details and learning modules."
      breadcrumb={["Admin", "Learning Campaigns", campaign.name]}
    >
      <CampaignDetail
        campaign={campaign}
        modules={modules}
        lifecycle={await loadLifecycle(campaign.id)}
        assessment={await loadAssessment(campaign.id)}
      />
    </AdminShell>
  );
}
