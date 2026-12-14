"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, ShieldCheck, XCircle } from "lucide-react";
import type { PackageReviewActions } from "@/services/ai/package-review-actions";
import {
  DECISION_MESSAGES,
  actionBlockLabel,
  runDecision,
  type DecisionKind,
  type DecisionTarget,
  type DecisionViewState,
  type PendingRequestId,
} from "@/components/admin/content-review/package-decision";

/**
 * Phase 10 Stage R10.3-2C.4: the "Review Decision" panel of the package detail page. Client component;
 * it imports types and the client-safe package-decision module only (no service, no database client).
 *
 * Availability comes from the server's advisory `actions`; the server re-checks everything when a
 * decision is sent. Approval needs an explicit confirmation, plus the grounding acknowledgement when
 * the server requires one; rejection needs a reason. While a request is in flight the controls are
 * disabled, and nothing changes until the server answers.
 */

export type DecisionMode = "idle" | "confirm-approve" | "reject-form";

const BUTTON = "inline-flex min-h-10 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-60";
const PRIMARY = `${BUTTON} bg-[#0b3d91] text-white hover:bg-[#0a3480]`;
const DANGER = `${BUTTON} bg-rose-700 text-white hover:bg-rose-800`;
const SECONDARY = `${BUTTON} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;

const TONE = {
  success: { className: "border-emerald-200 bg-emerald-50 text-emerald-900", Icon: CheckCircle2 },
  warning: { className: "border-amber-200 bg-amber-50 text-amber-900", Icon: AlertTriangle },
  error: { className: "border-rose-200 bg-rose-50 text-rose-800", Icon: XCircle },
} as const;

const warnings = (count: number) => (count === 1 ? "1 grounding warning" : `${count} grounding warnings`);

export type PackageDecisionViewProps = Readonly<{
  actions: PackageReviewActions;
  acknowledgementRequired: boolean;
  warningCount: number;
  state: DecisionViewState;
  mode: DecisionMode;
  acknowledged: boolean;
  reason: string;
  formError: string | null;
  onAcknowledgedChange: (value: boolean) => void;
  onReasonChange: (value: string) => void;
  onStartApprove: () => void;
  onConfirmApprove: () => void;
  onStartReject: () => void;
  onConfirmReject: () => void;
  onCancel: () => void;
  onRetry: () => void;
}>;

/** Stateless: renders one state of the panel. */
export function PackageDecisionView(props: PackageDecisionViewProps) {
  const { actions, acknowledgementRequired, warningCount, state, mode, acknowledged, reason, formError } = props;
  const pending = state.status === "pending";
  const decided = state.status === "done" && state.decided;
  const approveBlock = actionBlockLabel(actions.approve);
  const rejectBlock = actionBlockLabel(actions.reject);
  const noDecision = !actions.approve.available && !actions.reject.available;
  const showControls = !decided && !noDecision;

  return (
    <section aria-labelledby="review-decision" className="rounded-3xl border-2 border-[#0b3d91]/20 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-start gap-3">
        <div className="rounded-2xl bg-[#eff5ff] p-2 text-[#0b3d91]"><ShieldCheck aria-hidden="true" className="h-5 w-5" /></div>
        <div>
          <h3 id="review-decision" className="text-lg font-semibold text-slate-900">Review Decision</h3>
          <p className="mt-1 text-sm text-slate-600">
            Approve or reject the whole package. All nine content types are decided together, and the server checks the package again before recording the decision.
          </p>
        </div>
      </div>

      {noDecision && !decided ? (
        <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
          <p className="font-semibold text-slate-900">No decision can be made on this package.</p>
          <p className="mt-1">{approveBlock ?? rejectBlock}</p>
        </div>
      ) : null}

      {showControls ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-200 p-4">
            <h4 className="text-sm font-semibold text-slate-900">Approve</h4>
            {actions.approve.available ? (
              <div className="mt-2 space-y-3">
                {acknowledgementRequired ? (
                  <label className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    <input
                      type="checkbox"
                      className="mt-1 h-4 w-4 shrink-0"
                      checked={acknowledged}
                      disabled={pending}
                      onChange={(event) => props.onAcknowledgedChange(event.target.checked)}
                    />
                    <span>I have reviewed the {warnings(warningCount)} shown under Grounding Information and accept {warningCount === 1 ? "it" : "them"} for this package.</span>
                  </label>
                ) : null}
                {mode === "confirm-approve" ? (
                  <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
                    <p>Approve the whole package? All nine content types will be approved together.</p>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={PRIMARY} disabled={pending} onClick={props.onConfirmApprove}>
                        {pending && state.status === "pending" && state.kind === "approve" ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : null}
                        Confirm approval
                      </button>
                      <button type="button" className={SECONDARY} disabled={pending} onClick={props.onCancel}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={PRIMARY}
                    disabled={pending || mode !== "idle" || (acknowledgementRequired && !acknowledged)}
                    onClick={props.onStartApprove}
                  >
                    Approve package
                  </button>
                )}
              </div>
            ) : (
              <p className="mt-2 text-sm text-slate-600">{approveBlock}</p>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 p-4">
            <h4 className="text-sm font-semibold text-slate-900">Reject</h4>
            {actions.reject.available ? (
              mode === "reject-form" ? (
                <div className="mt-2 space-y-2 text-sm text-slate-700">
                  <label htmlFor="rejection-reason" className="block font-medium text-slate-800">Reason for rejection</label>
                  <textarea
                    id="rejection-reason"
                    rows={4}
                    value={reason}
                    disabled={pending}
                    aria-describedby="rejection-reason-help"
                    onChange={(event) => props.onReasonChange(event.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700"
                  />
                  <p id="rejection-reason-help" className="text-xs text-slate-500">Between 10 and 2,000 characters. It is recorded in the package&apos;s review history.</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={DANGER} disabled={pending} onClick={props.onConfirmReject}>
                      {pending && state.status === "pending" && state.kind === "reject" ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : null}
                      Confirm rejection
                    </button>
                    <button type="button" className={SECONDARY} disabled={pending} onClick={props.onCancel}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="mt-2">
                  <button type="button" className={SECONDARY} disabled={pending || mode !== "idle"} onClick={props.onStartReject}>Reject package</button>
                </div>
              )
            ) : (
              <p className="mt-2 text-sm text-slate-600">{rejectBlock}</p>
            )}
          </div>
        </div>
      ) : null}

      {formError ? <p role="alert" className="mt-4 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">{formError}</p> : null}

      {pending ? (
        <p role="status" aria-live="polite" className="mt-4 flex items-center gap-2 rounded-2xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
          {state.kind === "approve" ? DECISION_MESSAGES.pendingApprove : DECISION_MESSAGES.pendingReject}
        </p>
      ) : null}

      {state.status === "done" ? (() => {
        const tone = TONE[state.tone];
        return (
          <div role={state.tone === "error" ? "alert" : "status"} aria-live="polite" className={`mt-4 rounded-2xl border px-4 py-3 text-sm ${tone.className}`}>
            <p className="flex items-start gap-2">
              <tone.Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{state.message}</span>
            </p>
            {state.retryable ? (
              <button type="button" className={`mt-2 ${SECONDARY}`} onClick={props.onRetry}>
                Retry {state.kind === "approve" ? "approval" : "rejection"}
              </button>
            ) : null}
          </div>
        );
      })() : null}
    </section>
  );
}

/** The panel with its state, duplicate-submission guard and the server round trip. */
export function PackageDecisionPanel({ target, actions }: { target: DecisionTarget; actions: PackageReviewActions }) {
  const router = useRouter();
  const pendingRef = useRef(false);
  const requestIdRef = useRef<PendingRequestId["current"]>(null);
  const [state, setState] = useState<DecisionViewState>({ status: "idle" });
  const [mode, setMode] = useState<DecisionMode>("idle");
  const [acknowledged, setAcknowledged] = useState(false);
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  function send(kind: DecisionKind) {
    setFormError(null);
    void runDecision({
      kind,
      target,
      reason,
      fetcher: fetch,
      createRequestId: () => crypto.randomUUID(),
      requestIdRef,
      pendingRef,
      setState: (next) => {
        setState(next);
        if (next.status === "done" && !next.retryable) setMode("idle");
      },
      refresh: () => router.refresh(),
      navigate: (location) => router.push(location),
    });
  }

  return (
    <PackageDecisionView
      actions={actions}
      acknowledgementRequired={target.acknowledgement.required}
      warningCount={target.acknowledgement.warningCount}
      state={state}
      mode={mode}
      acknowledged={acknowledged}
      reason={reason}
      formError={formError}
      onAcknowledgedChange={setAcknowledged}
      onReasonChange={setReason}
      onStartApprove={() => { setFormError(null); setMode("confirm-approve"); }}
      onConfirmApprove={() => {
        if (target.acknowledgement.required && !acknowledged) {
          setFormError(DECISION_MESSAGES.acknowledgementRequired);
          return;
        }
        send("approve");
      }}
      onStartReject={() => { setFormError(null); setMode("reject-form"); }}
      onConfirmReject={() => {
        if (reason.trim().length === 0) {
          setFormError(DECISION_MESSAGES.reasonRequired);
          return;
        }
        send("reject");
      }}
      onCancel={() => { setFormError(null); setMode("idle"); }}
      onRetry={() => send(state.status === "done" ? state.kind : "approve")}
    />
  );
}
