"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, Archive, CheckCircle2, Loader2, Send, XCircle } from "lucide-react";
import { LIFECYCLE_MESSAGES, runLifecycleAction, type LifecycleAction, type LifecycleViewState } from "@/components/admin/campaign-lifecycle";

/**
 * Phase 10 Stage R10.3-2D.4: the "Publication" panel of the admin campaign page. Client component; it
 * imports the client-safe campaign-lifecycle module only. Readiness (status, issues) is the server's
 * read through check_campaign_publication; the server re-checks everything when an action is sent.
 * Publishing and archiving each need an explicit confirmation.
 */

export type CampaignLifecycleIssue = Readonly<{ code: string; message: string }>;

const BUTTON = "inline-flex min-h-10 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60";
const PRIMARY = `${BUTTON} bg-[#0b3d91] text-white hover:bg-[#0a3480]`;
const DANGER = `${BUTTON} bg-rose-700 text-white hover:bg-rose-800`;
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

export type CampaignLifecycleViewProps = Readonly<{
  status: string;
  publishedAt: string | null;
  publishable: boolean;
  archivable: boolean;
  issues: ReadonlyArray<CampaignLifecycleIssue>;
  confirming: LifecycleAction | null;
  state: LifecycleViewState;
  onStart: (action: LifecycleAction) => void;
  onConfirm: () => void;
  onCancel: () => void;
}>;

/** Stateless: renders one state of the panel. */
export function CampaignLifecycleView(props: CampaignLifecycleViewProps) {
  const { status, publishedAt, publishable, archivable, issues, confirming, state } = props;
  const pending = state.status === "pending";
  const published = formatDate(publishedAt);

  return (
    <section aria-labelledby="campaign-publication" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
      <h3 id="campaign-publication" className="text-lg font-semibold text-slate-950">Publication</h3>

      {status === "draft" ? (
        <>
          <p className="mt-1 text-sm text-slate-600">This campaign is a draft and is not visible to employees. Publishing makes it available to its assigned employees and creates their training missions.</p>
          {issues.length > 0 ? (
            <div role="status" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <p className="font-semibold">Before this campaign can be published:</p>
              <ul className="mt-1 list-disc pl-5">
                {issues.map((issue) => <li key={issue.code}>{issue.message}</li>)}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
      {status === "published" ? (
        <p className="mt-1 text-sm text-slate-600">
          Published{published ? ` on ${published}` : ""}. Assigned employees can see this campaign. Employees assigned from now on receive their missions immediately. AI-generated content can no longer be edited.
        </p>
      ) : null}
      {status === "archived" ? (
        <p className="mt-1 text-sm text-slate-600">
          Archived{published ? ` (published on ${published})` : ""}. Its training records are kept, it accepts no new employees, and it cannot be published again.
        </p>
      ) : null}
      {status !== "draft" && status !== "published" && status !== "archived" ? (
        <p className="mt-1 text-sm text-slate-600">This campaign has a status that the publication workflow does not manage.</p>
      ) : null}

      {confirming === "publish" ? (
        <div role="group" aria-label="Confirm publication" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <p className="font-semibold">Publish this campaign?</p>
          <p className="mt-1">Assigned employees will see it and receive their missions. Once published, AI-generated content cannot be edited, and the campaign cannot be returned to draft.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={PRIMARY} disabled={pending} onClick={props.onConfirm}>
              {pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Send aria-hidden="true" className="h-4 w-4" />}
              {pending ? "Publishing…" : "Publish campaign"}
            </button>
            <button type="button" className={SECONDARY} disabled={pending} onClick={props.onCancel}>Cancel</button>
          </div>
        </div>
      ) : null}
      {confirming === "archive" ? (
        <div role="group" aria-label="Confirm archive" className="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          <p className="font-semibold">Archive this campaign?</p>
          <p className="mt-1">It will accept no new employees and can never be published again. Participants, missions, answers and certificates are kept.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={DANGER} disabled={pending} onClick={props.onConfirm}>
              {pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Archive aria-hidden="true" className="h-4 w-4" />}
              {pending ? "Archiving…" : "Archive campaign"}
            </button>
            <button type="button" className={SECONDARY} disabled={pending} onClick={props.onCancel}>Cancel</button>
          </div>
        </div>
      ) : null}

      {confirming === null && (publishable || archivable) ? (
        <div className="mt-4">
          {publishable ? <button type="button" className={PRIMARY} disabled={pending} onClick={() => props.onStart("publish")}>Publish…</button> : null}
          {archivable ? <button type="button" className={SECONDARY} disabled={pending} onClick={() => props.onStart("archive")}>Archive…</button> : null}
        </div>
      ) : null}

      {state.status === "pending" ? (
        <p role="status" className="mt-4 text-sm text-slate-600">{state.action === "publish" ? LIFECYCLE_MESSAGES.pendingPublish : LIFECYCLE_MESSAGES.pendingArchive}</p>
      ) : null}
      {state.status === "done" ? (
        <div role={state.tone === "error" ? "alert" : "status"} className={`mt-4 flex items-start gap-2 rounded-xl border px-4 py-3 text-sm ${TONE[state.tone].className}`}>
          {(() => { const Icon = TONE[state.tone].Icon; return <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />; })()}
          <p>{state.message}</p>
        </div>
      ) : null}
    </section>
  );
}

export type CampaignLifecyclePanelProps = Readonly<{
  campaignId: string;
  status: string;
  publishedAt: string | null;
  publishable: boolean;
  archivable: boolean;
  issues: ReadonlyArray<CampaignLifecycleIssue>;
}>;

/** Stateful: confirmation before sending, one request at a time, refresh after the server answers. */
export function CampaignLifecyclePanel(props: CampaignLifecyclePanelProps) {
  const router = useRouter();
  const pendingRef = useRef(false);
  const [confirming, setConfirming] = useState<LifecycleAction | null>(null);
  const [state, setState] = useState<LifecycleViewState>({ status: "idle" });

  return (
    <CampaignLifecycleView
      {...props}
      confirming={confirming}
      state={state}
      onStart={(action) => setConfirming(action)}
      onCancel={() => setConfirming(null)}
      onConfirm={() => {
        if (!confirming) return;
        void runLifecycleAction({
          action: confirming,
          campaignId: props.campaignId,
          fetcher: fetch,
          pendingRef,
          setState: (next) => {
            setState(next);
            if (next.status === "done") setConfirming(null);
          },
          refresh: () => router.refresh(),
          navigate: (location) => router.push(location),
        });
      }}
    />
  );
}
