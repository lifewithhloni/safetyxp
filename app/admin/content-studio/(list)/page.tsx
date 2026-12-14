import { AdminShell } from "@/features/admin/admin-shell";
import { PageContainer } from "@/components/admin/page-container";
import {
  ContentReviewNotice,
  ContentReviewPagination,
  ContentReviewViewTabs,
  FailedJobList,
  PackageReviewList,
} from "@/components/admin/content-review/content-review-list";
import {
  CONTENT_REVIEW_DEFAULT_VIEW,
  CONTENT_REVIEW_VIEW_LABELS,
  contentReviewListHref,
  type ContentReviewView,
} from "@/components/admin/content-review/content-review-labels";
import { parseContentReviewQuery, type ContentReviewSearchParams } from "@/components/admin/content-review/content-review-query";
import { EmployeeAccessError, getCompanyAdminSupabase, redirectForEmployeeAccessError } from "@/services/admin/employee-management.service";
import { PackageListInputError, readAiPackageList, type PackageListItem } from "@/services/ai/ai-package-list.service";
import { FailedJobsInputError, readFailedAiJobs, type FailedJobView } from "@/services/ai/ai-failed-jobs.service";

/**
 * Phase 10 Stage R10.3-2C.1: /admin/content-studio, the administrator AI Content Review list.
 *
 * Server-rendered and read-only. The caller is verified as a company administrator first
 * (getCompanyAdminSupabase: authenticated, admin or super_admin, with a company); anyone else is
 * redirected before any package data is read. The company id comes only from that verified profile;
 * no search parameter other than `view` and `cursor` is read. The existing list services are called
 * directly (no HTTP request to the app's own routes): readAiPackageList for the review, in-progress and
 * decided views and readFailedAiJobs for failed jobs, each with its default page size. Errors are shown
 * as fixed messages only.
 */

type PageProps = { searchParams: Promise<ContentReviewSearchParams> };

type ListState =
  | { kind: "packages"; view: Exclude<ContentReviewView, "failed">; cursor: string | null; packages: readonly PackageListItem[]; nextCursor: string | null }
  | { kind: "failed"; cursor: string | null; jobs: readonly FailedJobView[]; nextCursor: string | null }
  | { kind: "invalid_view" }
  | { kind: "invalid_cursor"; view: ContentReviewView }
  | { kind: "load_error"; view: ContentReviewView };

async function loadList(searchParams: ContentReviewSearchParams): Promise<ListState> {
  let companyId: string;
  try {
    const { profile } = await getCompanyAdminSupabase();
    companyId = profile.company_id;
  } catch (error) {
    if (error instanceof EmployeeAccessError) redirectForEmployeeAccessError(error);
    return { kind: "load_error", view: CONTENT_REVIEW_DEFAULT_VIEW };
  }

  const query = parseContentReviewQuery(searchParams);
  if (query.kind !== "ok") return query;
  const { view, cursor } = query;

  try {
    if (view === "failed") {
      const page = await readFailedAiJobs({ verifiedCompanyId: companyId, cursor });
      return { kind: "failed", cursor, jobs: page.jobs, nextCursor: page.pagination.nextCursor };
    }
    const page = await readAiPackageList({ verifiedCompanyId: companyId, view, cursor });
    return { kind: "packages", view, cursor, packages: page.packages, nextCursor: page.pagination.nextCursor };
  } catch (error) {
    if ((error instanceof PackageListInputError || error instanceof FailedJobsInputError) && error.code === "invalid_cursor") {
      return { kind: "invalid_cursor", view };
    }
    return { kind: "load_error", view };
  }
}

function activeView(state: ListState): ContentReviewView | null {
  if (state.kind === "invalid_view") return null;
  if (state.kind === "failed") return "failed";
  return state.view;
}

function ListBody({ state }: { state: ListState }) {
  switch (state.kind) {
    case "packages":
      return (
        <>
          <PackageReviewList view={state.view} packages={state.packages} />
          <ContentReviewPagination view={state.view} cursor={state.cursor} nextCursor={state.nextCursor} />
        </>
      );
    case "failed":
      return (
        <>
          <FailedJobList jobs={state.jobs} />
          <ContentReviewPagination view="failed" cursor={state.cursor} nextCursor={state.nextCursor} />
        </>
      );
    case "invalid_view":
      return (
        <ContentReviewNotice
          tone="warning"
          title="This view does not exist"
          message="Choose one of the package views above."
          action={{ href: contentReviewListHref(CONTENT_REVIEW_DEFAULT_VIEW), label: "Go to packages that need review" }}
        />
      );
    case "invalid_cursor":
      return (
        <ContentReviewNotice
          tone="warning"
          title="This page link is no longer valid"
          message="Start again from the first page of this view."
          action={{ href: contentReviewListHref(state.view), label: "Back to first page" }}
        />
      );
    case "load_error":
      return (
        <ContentReviewNotice
          tone="error"
          title="Packages could not be loaded"
          message="Please try again. No packages have been changed."
        />
      );
  }
}

export default async function ContentReviewPage({ searchParams }: PageProps) {
  const state = await loadList(await searchParams);
  const view = activeView(state);

  return (
    <AdminShell title="AI Content Review" description="Review AI-generated training packages." breadcrumb={["Admin", "AI Content Review"]}>
      <PageContainer>
        <div className="space-y-6">
          <header>
            <p className="text-sm font-semibold text-[#315a12]">Training content</p>
            <h2 className="mt-2 text-3xl font-bold tracking-tight text-[#102a43] sm:text-4xl">AI Content Review</h2>
            <p className="mt-2 max-w-3xl text-sm text-slate-600">
              AI-generated training packages for your company&apos;s policies. Each package is reviewed and decided as a whole.
            </p>
          </header>

          <ContentReviewViewTabs active={view} />
          {view ? <p className="text-sm text-slate-600">{CONTENT_REVIEW_VIEW_LABELS[view].description}</p> : null}

          <section aria-label="Packages" className="space-y-4">
            <ListBody state={state} />
          </section>
        </div>
      </PageContainer>
    </AdminShell>
  );
}
