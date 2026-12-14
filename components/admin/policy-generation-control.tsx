"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Sparkles, XCircle } from "lucide-react";
import type { DocumentGenerationStateKind } from "@/services/ai/policy-generation-state.service";
import {
  GENERATION_MESSAGES,
  generationActionFor,
  runGenerationRequest,
  type GenerationAction,
  type GenerationViewState,
} from "@/components/admin/policy-generation-request";

/**
 * Phase 10 Stage R10.3-2C.5: the AI generation control of one policy document. Client component; it
 * imports types and the client-safe request module only. What it offers comes from the server's
 * read-only generation state (policy-generation-state.service.ts); the generation route still decides
 * everything when a request is sent. No provider, worker or cron is ever called from here.
 */

const BUTTON = "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60";
const PRIMARY = `${BUTTON} bg-[#0b3d91] text-white hover:bg-[#0a3480]`;
const SECONDARY = `${BUTTON} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;
const LINK = "inline-flex min-h-9 items-center text-xs font-semibold text-[#0b3d91] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700";

const ACTION_LABELS: Readonly<Record<GenerationAction, string>> = Object.freeze({
  generate: "Generate training content",
  generate_new: "Generate new package",
  request: "Request generation",
});

/** What each state says, without an action. */
const STATE_TEXT: Readonly<Record<DocumentGenerationStateKind, string>> = Object.freeze({
  NO_JOB: "No training content has been generated from this document.",
  HELD: "A generation job is prepared and waiting for a request.",
  REQUESTED: "Generation requested. The job is queued for the background worker.",
  IN_PROGRESS: "Training content is being generated.",
  READY_FOR_REVIEW: "A generated package is waiting for review.",
  REJECTED: "The last package was rejected. A new package can be generated.",
  FAILED: "The last generation attempt failed. A new package can be generated.",
  CANCELLED: "The last generation job was cancelled. A new package can be generated.",
  APPROVED_OR_PUBLISHED: "An approved package already exists for this document, so no new package can be generated.",
  INCONSISTENT: "The generation status could not be determined, so no action is available.",
});

const CONFIRM_TEXT: Readonly<Record<GenerationAction, string>> = Object.freeze({
  generate: "AI will prepare a training package from this document for administrator review.",
  generate_new: "A new package will be created. The previous package and its review history stay unchanged.",
  request: "The job already prepared for this document will be used; no second job is created.",
});

const TONE = {
  success: { className: "text-emerald-800", Icon: CheckCircle2 },
  warning: { className: "text-amber-900", Icon: AlertTriangle },
  error: { className: "text-rose-800", Icon: XCircle },
} as const;

export type PolicyGenerationControlViewProps = Readonly<{
  fileName: string;
  state: DocumentGenerationStateKind;
  jobId: string | null;
  extractionReady: boolean;
  view: GenerationViewState;
  onStart: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}>;

const packageHref = (jobId: string) => `/admin/content-studio/${encodeURIComponent(jobId)}`;

/** Stateless: renders one state of the control. */
export function PolicyGenerationControlView({ fileName, state, jobId, extractionReady, view, onStart, onConfirm, onCancel }: PolicyGenerationControlViewProps) {
  const action = generationActionFor(state, extractionReady);
  const pending = view.status === "pending";
  const done = view.status === "done" ? view : null;
  const blockedByExtraction = !extractionReady && (state === "NO_JOB" || state === "HELD" || state === "FAILED" || state === "CANCELLED" || state === "REJECTED");
  // Once the server confirmed a job, the action stays closed (the refreshed state takes over). After a
  // failure or a lost answer it is offered again only by the refreshed server state, and only on a
  // new, deliberate click: nothing is ever resent automatically.
  const showAction = action !== null && !(done !== null && done.jobId !== null);

  return (
    <div className="space-y-2 text-sm">
      <p className="text-slate-700">{STATE_TEXT[state]}</p>
      {blockedByExtraction ? <p className="text-xs text-slate-500">Text extraction must finish successfully before training content can be generated.</p> : null}

      {jobId && (state === "READY_FOR_REVIEW" || state === "APPROVED_OR_PUBLISHED" || state === "REJECTED") ? (
        <Link href={packageHref(jobId)} className={LINK}>{state === "READY_FOR_REVIEW" ? "Review package" : "View package"}</Link>
      ) : null}
      {state === "REQUESTED" || state === "IN_PROGRESS" ? <Link href="/admin/content-studio?view=in_progress" className={LINK}>View in AI Content Review</Link> : null}

      {showAction && view.status !== "confirming" && !pending ? (
        <button type="button" className={PRIMARY} onClick={onStart} aria-label={`${ACTION_LABELS[action]} for ${fileName}`}>
          <Sparkles aria-hidden="true" className="h-3.5 w-3.5" />
          {ACTION_LABELS[action]}
        </button>
      ) : null}

      {showAction && (view.status === "confirming" || pending) ? (
        <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
          <p className="font-semibold text-slate-900">{ACTION_LABELS[action]} for “{fileName}”?</p>
          <p>{CONFIRM_TEXT[action]}</p>
          <p>Generated content must be reviewed and approved by an administrator. It is not published or assigned to employees automatically.</p>
          {action !== "request" ? <p>Generation uses AI processing capacity and may incur costs.</p> : null}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={PRIMARY} disabled={pending} onClick={onConfirm}>
              {pending ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : null}
              Confirm
            </button>
            <button type="button" className={SECONDARY} disabled={pending} onClick={onCancel}>Cancel</button>
          </div>
        </div>
      ) : null}

      {pending ? <p role="status" aria-live="polite" className="text-xs text-sky-900">{GENERATION_MESSAGES.pending}</p> : null}

      {done ? (() => {
        const tone = TONE[done.tone];
        return (
          <div role={done.tone === "error" ? "alert" : "status"} className={`space-y-1 text-xs ${tone.className}`}>
            <p className="flex items-start gap-1.5"><tone.Icon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{done.message}</span></p>
            {done.jobId ? <Link href={packageHref(done.jobId)} className={LINK}>Open in AI Content Review</Link> : null}
          </div>
        );
      })() : null}
    </div>
  );
}

/** One document's control, with its own confirmation, duplicate-submission guard and round trip. */
export function PolicyGenerationControl({ policyId, documentId, fileName, state, jobId, extractionReady }: {
  policyId: string;
  documentId: string;
  fileName: string;
  state: DocumentGenerationStateKind;
  jobId: string | null;
  extractionReady: boolean;
}) {
  const router = useRouter();
  const pendingRef = useRef(false);
  const [view, setView] = useState<GenerationViewState>({ status: "idle" });

  return (
    <PolicyGenerationControlView
      fileName={fileName}
      state={state}
      jobId={jobId}
      extractionReady={extractionReady}
      view={view}
      onStart={() => setView({ status: "confirming" })}
      onCancel={() => setView({ status: "idle" })}
      onConfirm={() => {
        void runGenerationRequest({
          policyId,
          documentId,
          fetcher: fetch,
          pendingRef,
          setState: setView,
          refresh: () => router.refresh(),
          navigate: (location) => router.push(location),
        });
      }}
    />
  );
}
