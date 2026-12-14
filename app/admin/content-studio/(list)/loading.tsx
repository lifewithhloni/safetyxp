import { AdminShell } from "@/features/admin/admin-shell";
import { PageContainer } from "@/components/admin/page-container";

export default function ContentReviewLoading() {
  return (
    <AdminShell title="AI Content Review" description="Review AI-generated training packages." breadcrumb={["Admin", "AI Content Review"]}>
      <PageContainer>
        <div role="status" aria-label="Loading packages" className="space-y-5">
          <div className="h-24 animate-pulse rounded-3xl bg-white shadow-sm" />
          <div className="flex flex-wrap gap-2">
            {[0, 1, 2, 3].map((tab) => <div key={tab} className="h-10 w-32 animate-pulse rounded-full bg-white shadow-sm" />)}
          </div>
          {[0, 1, 2].map((row) => <div key={row} className="h-36 animate-pulse rounded-3xl border border-slate-200 bg-white shadow-sm" />)}
          <span className="sr-only">Loading packages…</span>
        </div>
      </PageContainer>
    </AdminShell>
  );
}
