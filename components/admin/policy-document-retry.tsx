"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Loader2, RotateCw, XCircle } from "lucide-react";
import { policyLoginLocation } from "@/components/admin/policy-document-upload";
import {
  DOCUMENT_EXTRACTION_FAILURE_MESSAGES,
  isDocumentExtractionFailureCode,
} from "@/lib/uploads/document-extraction-failure";

/**
 * Recovery stage R4c: the "Retry" action of one row of the admin policy document list. It only calls
 * the R4b route, POST /api/policies/{policyId}/documents/{documentId}/retry, with no body: the route
 * takes the company from the verified session and the ids from the path, and its claim decides
 * eligibility. Nothing is generated: a held AI job is at most prepared.
 */

export const RETRY_MESSAGES = {
  pending: "Retrying text extraction…",
  complete: "Text extracted. No AI content has been generated yet.",
  structureFailed: "Text extracted, but the document's layout could not be read. No AI content has been generated yet.",
  notPrepared: "Text extracted, but the document could not be fully prepared for AI content. No AI content has been generated.",
  extractionFailed: "Text extraction failed again. Check that the file is a readable, text-based PDF or DOCX.",
  // Same wording as the route's fixed 409 message (POLICY_DOCUMENT_RETRY_MESSAGES.notEligible).
  notEligible: "This document can't be retried right now. It may still be processing or already extracted.",
  forbidden: "You don't have permission to retry documents of this policy.",
  notFound: "This document could not be found. It may have been removed.",
  rateLimited: "Too many retries. Please wait a minute and try again.",
  failed: "The document could not be retried. Please try again later.",
  incomplete: "The retry response was incomplete. Refresh the page to check the document's status.",
  network: "The retry could not be sent. Check your connection and try again.",
} as const;

export type RetryResultTone = "success" | "warning" | "error";

export type RetryOutcome =
  | { kind: "result"; tone: RetryResultTone; message: string; refresh: boolean }
  | { kind: "login"; location: string }
  | { kind: "busy" };

export function policyDocumentRetryUrl(policyId: string, documentId: string) {
  return `/api/policies/${encodeURIComponent(policyId)}/documents/${encodeURIComponent(documentId)}/retry`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

const result = (tone: RetryResultTone, message: string, refresh: boolean): RetryOutcome => ({ kind: "result", tone, message, refresh });

/**
 * Maps a 200 body of the retry route to feedback. Only the route's documented values are accepted:
 *   { success, documentId, extractionStatus: "failed", failureCode? }
 *   { success, documentId, extractionStatus: "ready", structureStatus, jobId, jobStatus }
 * Anything else is "incomplete" (the page is still refreshed to show the stored status).
 */
function interpretSuccessBody(body: unknown, documentId: string): RetryOutcome {
  if (field(body, "success") !== true || field(body, "documentId") !== documentId) return result("error", RETRY_MESSAGES.incomplete, true);
  const extraction = field(body, "extractionStatus");
  if (extraction === "failed") {
    // Only a known failure code is turned into text; anything else keeps the general message.
    const failureCode = field(body, "failureCode");
    const message = isDocumentExtractionFailureCode(failureCode)
      ? `Text extraction failed again. ${DOCUMENT_EXTRACTION_FAILURE_MESSAGES[failureCode]}`
      : RETRY_MESSAGES.extractionFailed;
    return result("error", message, true);
  }
  if (extraction !== "ready") return result("error", RETRY_MESSAGES.incomplete, true);

  const structure = field(body, "structureStatus");
  const job = field(body, "jobStatus");
  const jobId = field(body, "jobId");
  const held = job === "held" && typeof jobId === "string" && jobId.length > 0;
  if (!held && job !== "not_created") return result("error", RETRY_MESSAGES.incomplete, true);

  // Full success only with a persisted, ready structure row and the held job.
  if (structure === "ready" && held) return result("success", RETRY_MESSAGES.complete, true);
  if (structure === "failed" && held) return result("warning", RETRY_MESSAGES.structureFailed, true);
  // Text saved, but no structure row ("not_persisted") or no held job.
  if (structure === "ready" || structure === "failed" || structure === "not_persisted") return result("warning", RETRY_MESSAGES.notPrepared, true);
  return result("error", RETRY_MESSAGES.incomplete, true);
}

/**
 * Sends one retry request. `pendingRef` is this row's own guard: a second call while one is in flight
 * returns "busy" without a request; other rows have their own guards and stay usable.
 */
export async function retryPolicyDocument({
  fetcher,
  policyId,
  documentId,
  pendingRef,
}: {
  fetcher: typeof fetch;
  policyId: string;
  documentId: string;
  pendingRef: { current: boolean };
}): Promise<RetryOutcome> {
  if (pendingRef.current) return { kind: "busy" };
  pendingRef.current = true;
  try {
    const response = await fetcher(policyDocumentRetryUrl(policyId, documentId), { method: "POST" });
    switch (response.status) {
      case 200:
        return interpretSuccessBody(await readJson(response), documentId);
      case 401:
        return { kind: "login", location: policyLoginLocation(policyId) };
      case 403:
        return result("error", RETRY_MESSAGES.forbidden, false);
      case 404:
        return result("error", RETRY_MESSAGES.notFound, false);
      case 409:
        // Not claimable (already ready, still within its processing window, or being retried): the
        // refreshed list then shows the stored status.
        return result("error", RETRY_MESSAGES.notEligible, true);
      case 429:
        return result("error", RETRY_MESSAGES.rateLimited, false);
      default:
        return result("error", RETRY_MESSAGES.failed, false);
    }
  } catch {
    return result("error", RETRY_MESSAGES.network, false);
  } finally {
    pendingRef.current = false;
  }
}

export type RetryViewState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "done"; tone: RetryResultTone; message: string };

/**
 * What a click does: the pending state, the request, then the result state, a refresh of the
 * server-rendered list (the authoritative status and processing_started_at) and any sign-in
 * navigation. Separate from the component so it can be checked without a browser.
 */
export async function runRetry({
  fetcher,
  policyId,
  documentId,
  pendingRef,
  setState,
  refresh,
  navigate,
}: {
  fetcher: typeof fetch;
  policyId: string;
  documentId: string;
  pendingRef: { current: boolean };
  setState: (state: RetryViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  setState({ status: "pending" });
  const outcome = await retryPolicyDocument({ fetcher, policyId, documentId, pendingRef });
  switch (outcome.kind) {
    case "busy":
      return;
    case "login":
      setState({ status: "idle" });
      navigate(outcome.location);
      return;
    case "result":
      setState({ status: "done", tone: outcome.tone, message: outcome.message });
      if (outcome.refresh) refresh();
  }
}

const FEEDBACK_STYLE: Record<RetryResultTone, { className: string; Icon: typeof CheckCircle2 }> = {
  success: { className: "text-emerald-800", Icon: CheckCircle2 },
  warning: { className: "text-amber-900", Icon: AlertTriangle },
  error: { className: "text-rose-800", Icon: XCircle },
};

/**
 * Stateless row control: the status badge (children), the Retry button when `retryable`, and this
 * row's latest feedback. The feedback stays after the list refreshes, even once the row is no longer
 * retryable, so a completed retry is not silently lost.
 */
export function PolicyDocumentRetryView({
  state,
  retryable,
  fileName,
  onRetry,
  children,
}: {
  state: RetryViewState;
  retryable: boolean;
  fileName: string;
  onRetry: () => void;
  children?: ReactNode;
}) {
  const pending = state.status === "pending";
  const feedback = state.status === "done" ? FEEDBACK_STYLE[state.tone] : null;

  return (
    <div className="flex shrink-0 flex-col gap-2 sm:items-end">
      <div className="flex flex-wrap items-center gap-2">
        {children}
        {retryable || pending ? (
          <button
            type="button"
            onClick={onRetry}
            disabled={pending}
            aria-label={`Retry text extraction for ${fileName}`}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-[#0b3d91] transition hover:border-[#0b3d91] hover:bg-[#eaf2ff] focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <RotateCw aria-hidden="true" className="h-3.5 w-3.5" />}
            {pending ? "Retrying…" : "Retry"}
          </button>
        ) : null}
      </div>
      {pending ? (
        <p role="status" aria-live="polite" className="text-xs text-sky-900">{RETRY_MESSAGES.pending}</p>
      ) : null}
      {state.status === "done" && feedback ? (
        <p role={state.tone === "error" ? "alert" : "status"} className={`flex max-w-xs items-start gap-1.5 text-xs sm:text-right ${feedback.className}`}>
          <feedback.Icon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{state.message}</span>
        </p>
      ) : null}
    </div>
  );
}

/** One row's retry control, with its own pending state and duplicate-click guard. */
export function PolicyDocumentRetry({
  policyId,
  documentId,
  fileName,
  retryable,
  children,
}: {
  policyId: string;
  documentId: string;
  fileName: string;
  retryable: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const pendingRef = useRef(false);
  const [state, setState] = useState<RetryViewState>({ status: "idle" });

  function handleRetry() {
    void runRetry({
      fetcher: fetch,
      policyId,
      documentId,
      pendingRef,
      setState,
      refresh: () => router.refresh(),
      navigate: (location) => router.push(location),
    });
  }

  return (
    <PolicyDocumentRetryView state={state} retryable={retryable} fileName={fileName} onRetry={handleRetry}>
      {children}
    </PolicyDocumentRetryView>
  );
}
