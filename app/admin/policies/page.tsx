import { AdminShell } from "@/features/admin/admin-shell";
import { PageContainer } from "@/components/admin/page-container";
import { PolicyDirectory } from "@/components/admin/policy-directory";
import { CreatePolicyDialog } from "@/components/admin/create-policy-dialog";
import { listCompanyPolicies, type PolicyListItem } from "@/services/admin/policy-management.service";
import {
  EmployeeAccessError,
  redirectForEmployeeAccessError,
} from "@/services/admin/employee-management.service";

function PoliciesLoadError() {
  return (
    <div role="alert" className="rounded-3xl border border-rose-200 bg-white p-5 text-sm text-rose-800 shadow-sm">
      <h2 className="font-semibold">Policies could not be loaded</h2>
      <p className="mt-1">Please try again. Your policies have not been changed.</p>
    </div>
  );
}

export default async function AdminPoliciesPage() {
  let policies: PolicyListItem[] | null = null;

  try {
    policies = await listCompanyPolicies();
  } catch (error) {
    if (error instanceof EmployeeAccessError) {
      redirectForEmployeeAccessError(error);
    }
  }

  return (
    <AdminShell title="Policies" description="Your company's safety policies." breadcrumb={["Admin", "Policies"]}>
      <PageContainer>
        <div className="space-y-6">
          <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-sm font-semibold text-[#315a12]">Governance</p>
              <h2 className="mt-2 text-3xl font-bold tracking-tight text-[#102a43] sm:text-4xl">Policies</h2>
              <p className="mt-2 text-sm text-slate-600">Policies belonging to your company.</p>
            </div>
            <CreatePolicyDialog />
          </header>

          {policies ? <PolicyDirectory policies={policies} /> : <PoliciesLoadError />}
        </div>
      </PageContainer>
    </AdminShell>
  );
}
