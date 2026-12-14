"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderPlus, Loader2, XCircle } from "lucide-react";
import {
  MATERIALIZATION_MESSAGES,
  runMaterialization,
  type MaterializationViewState,
} from "@/components/admin/content-review/package-materialization";

/**
 * Phase 10 Stage R10.3-2D.3: the "Use in a campaign" panel of the package detail page, shown only for
 * an APPROVED package. Client component; it imports the client-safe package-materialization module
 * only (no service, no database client). The campaign list is the server's advisory read; the server
 * re-checks everything when the request is sent. Materialisation never publishes the campaign.
 */

export type MaterializationCampaignOption = Readonly<{ id: string; name: string; officialDeadline: string | null }>;
export type MaterializedCampaign = Readonly<{ id: string; name: string; status: string; materializedAt: string }>;

const BUTTON = "inline-flex min-h-10 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60";
const PRIMARY = `${BUTTON} bg-[#0b3d91] text-white hover:bg-[#0a3480]`;
const SECONDARY = `${BUTTON} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;

const TONE = {
  success: { className: "border-emerald-200 bg-emerald-50 text-emerald-900", Icon: CheckCircle2 },
  warning: { className: "border-amber-200 bg-amber-50 text-amber-900", Icon: AlertTriangle },
  error: { className: "border-rose-200 bg-rose-50 text-rose-800", Icon: XCircle },
} as const;

const formatDate = (value: string | null) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
};

const STATUS_LABEL: Readonly<Record<string, string>> = { draft: "Draft", published: "Published", active: "Active", completed: "Completed", archived: "Archived" };

export type PackageMaterializationViewProps = Readonly<{
  materializedInto: ReadonlyArray<MaterializedCampaign>;
  campaigns: ReadonlyArray<MaterializationCampaignOption>;
  selectedCampaignId: string;
  confirming: boolean;
  state: MaterializationViewState;
  formError: string | null;
  onSelect: (campaignId: string) => void;
  onStart: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}>;

/** Stateless: renders one state of the panel. */
export function PackageMaterializationView(props: PackageMaterializationViewProps) {
  const { materializedInto, campaigns, selectedCampaignId, confirming, state, formError } = props;
  const pending = state.status === "pending";
  const selected = campaigns.find((campaign) => campaign.id === selectedCampaignId) ?? null;

  return (
    <section aria-labelledby="use-in-campaign" className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-start gap-3">
        <div className="rounded-2xl bg-[#eff5ff] p-2 text-[#0b3d91]"><FolderPlus aria-hidden="true" className="h-5 w-5" /></div>
        <div>
          <h3 id="use-in-campaign" className="text-lg font-semibold text-slate-900">Use in a campaign</h3>
          <p className="mt-1 text-sm text-slate-600">
            Copy this approved package&apos;s lessons, quiz questions, scenarios and flashcards into a draft campaign. The campaign stays a draft and is not visible to employees; publishing a campaign is a separate step that is not available yet.
          </p>
        </div>
      </div>

      {materializedInto.length > 0 ? (
        <div className="mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <p className="font-semibold">This package is already in {materializedInto.length === 1 ? "a campaign" : `${materializedInto.length} campaigns`}:</p>
          <ul className="mt-1 list-disc pl-5">
            {materializedInto.map((campaign) => (
              <li key={campaign.id}>
                {campaign.name} <span className="text-emerald-800">({STATUS_LABEL[campaign.status] ?? "Unknown status"}{formatDate(campaign.materializedAt) ? `, added ${formatDate(campaign.materializedAt)}` : ""})</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {campaigns.length === 0 ? (
        <p className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
          No draft campaign can receive this package. A campaign must be a draft, must not already contain an AI package, and must not belong to a different policy. Create a draft campaign under Learning Campaigns first.
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          <label className="block text-sm font-medium text-slate-800" htmlFor="materialization-campaign">Draft campaign</label>
          <select
            id="materialization-campaign"
            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
            value={selectedCampaignId}
            disabled={pending || confirming}
            onChange={(event) => props.onSelect(event.target.value)}
          >
            <option value="">Select a draft campaign…</option>
            {campaigns.map((campaign) => (
              <option key={campaign.id} value={campaign.id}>
                {campaign.name}{formatDate(campaign.officialDeadline) ? ` (deadline ${formatDate(campaign.officialDeadline)})` : ""}
              </option>
            ))}
          </select>
          {formError ? <p role="alert" className="text-sm text-rose-700">{formError}</p> : null}

          {confirming && selected ? (
            <div role="group" aria-label="Confirm adding the package" className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <p className="font-semibold">Add this package to &quot;{selected.name}&quot;?</p>
              <p className="mt-1">The employee training content is copied into the draft campaign. The original approved package is not changed. A campaign can contain only one AI package, and nothing becomes visible to employees.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className={PRIMARY} disabled={pending} onClick={props.onConfirm}>
                  {pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : null}
                  {pending ? "Adding…" : "Add to campaign"}
                </button>
                <button type="button" className={SECONDARY} disabled={pending} onClick={props.onCancel}>Cancel</button>
              </div>
            </div>
          ) : (
            <button type="button" className={PRIMARY} disabled={pending} onClick={props.onStart}>Add to draft campaign</button>
          )}
        </div>
      )}

      {state.status === "pending" ? (
        <p role="status" className="mt-4 text-sm text-slate-600">{MATERIALIZATION_MESSAGES.pending}</p>
      ) : null}
      {state.status === "done" ? (
        <div role={state.tone === "error" ? "alert" : "status"} className={`mt-4 flex items-start gap-2 rounded-2xl border px-4 py-3 text-sm ${TONE[state.tone].className}`}>
          {(() => { const Icon = TONE[state.tone].Icon; return <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />; })()}
          <p>{state.message}</p>
        </div>
      ) : null}
    </section>
  );
}

export type PackageMaterializationPanelProps = Readonly<{
  jobId: string;
  materializedInto: ReadonlyArray<MaterializedCampaign>;
  campaigns: ReadonlyArray<MaterializationCampaignOption>;
}>;

/** Stateful: one request at a time, confirmation before sending, refresh after the server answers. */
export function PackageMaterializationPanel({ jobId, materializedInto, campaigns }: PackageMaterializationPanelProps) {
  const router = useRouter();
  const pendingRef = useRef(false);
  const [selectedCampaignId, setSelectedCampaignId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [state, setState] = useState<MaterializationViewState>({ status: "idle" });

  return (
    <PackageMaterializationView
      materializedInto={materializedInto}
      campaigns={campaigns}
      selectedCampaignId={selectedCampaignId}
      confirming={confirming}
      state={state}
      formError={formError}
      onSelect={(campaignId) => { setSelectedCampaignId(campaignId); setFormError(null); }}
      onStart={() => {
        if (!campaigns.some((campaign) => campaign.id === selectedCampaignId)) {
          setFormError(MATERIALIZATION_MESSAGES.selectCampaign);
          return;
        }
        setFormError(null);
        setConfirming(true);
      }}
      onCancel={() => setConfirming(false)}
      onConfirm={() => {
        void runMaterialization({
          jobId,
          campaignId: selectedCampaignId,
          fetcher: fetch,
          pendingRef,
          setState: (next) => {
            setState(next);
            if (next.status === "done") {
              setConfirming(false);
              if (next.done) setSelectedCampaignId("");
            }
          },
          refresh: () => router.refresh(),
          navigate: (location) => router.push(location),
        });
      }}
    />
  );
}
