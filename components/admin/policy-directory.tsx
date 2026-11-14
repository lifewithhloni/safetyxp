import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { EmptyState } from "@/components/admin/empty-state";
import type { PolicyListItem } from "@/services/admin/policy-management.service";

const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  active: "Active",
  archived: "Archived",
};

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700",
  active: "bg-emerald-50 text-emerald-700",
  archived: "bg-amber-50 text-amber-800",
};

export function formatPolicyStatus(status: string) {
  return STATUS_LABELS[status] ?? status.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function formatPolicyDate(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(value));
}

export function policyDetailHref(policyId: string) {
  return `/admin/policies/${encodeURIComponent(policyId)}`;
}

export function PolicyStatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-flex shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${STATUS_STYLES[status] ?? "bg-slate-100 text-slate-700"}`}>
      {formatPolicyStatus(status)}
    </span>
  );
}

/** The admin policy directory. Renders only the records it is given; it never invents counts or metrics. */
export function PolicyDirectory({ policies }: { policies: PolicyListItem[] }) {
  if (policies.length === 0) {
    return (
      <EmptyState
        title="No policies yet"
        description="Create a policy to get started. You will upload its document on the next step."
      />
    );
  }

  return (
    <section aria-label="Company policies">
      <ul className="space-y-4">
        {policies.map((policy) => (
          <li key={policy.id} className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="break-words text-lg font-semibold text-slate-900">{policy.title}</h3>
                {policy.description ? (
                  <p className="mt-1 whitespace-pre-line break-words text-sm text-slate-600">{policy.description}</p>
                ) : null}
              </div>
              <PolicyStatusBadge status={policy.status} />
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm">
              <p className="text-slate-500">
                Created <time dateTime={policy.created_at}>{formatPolicyDate(policy.created_at)}</time>
              </p>
              <Link
                href={policyDetailHref(policy.id)}
                className="inline-flex min-h-10 items-center rounded-lg px-1 font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700"
              >
                View policy
                <ArrowRight aria-hidden="true" className="ml-2 h-4 w-4" />
              </Link>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
