import type { PackageReviewActions, PackageReviewBlockCode } from "@/services/ai/package-review-actions";

/**
 * Phase 10 Stage R10.3-2C.4: the package decision requests of the admin detail page (approve or reject
 * the whole package). Pure and client-safe: type imports only, and fetch, refresh and navigation are
 * injected so every path can be tested without a browser.
 *
 * It only speaks the existing routes' contracts (POST /api/ai/packages/[jobId]/approve and /reject):
 *   approve { requestId, packageDigest, groundingAcknowledgement? }
 *   reject  { requestId, packageDigest, reason }
 * The digest and the acknowledgement values are the ones the server put in the page; they are passed
 * through unchanged and never computed here. Nothing is validated here beyond "a reason was typed":
 * the review service and migration 038 decide everything, and their fixed messages are shown.
 *
 * Nothing optimistic: the page changes only after the server answers, and a confirmed outcome (or a
 * server-reported stale package) refreshes the server-rendered page, which re-reads the package and
 * its review history. A request whose outcome is unknown (503, or no answer at all) keeps its request
 * id, so retrying it can never apply a decision twice (the database answers a replay with the
 * original outcome).
 */

export type DecisionKind = "approve" | "reject";

export type DecisionTarget = Readonly<{
  jobId: string;
  /** The digest from the server's package read; null when the package offers no decision. */
  packageDigest: string | null;
  /** The server's acknowledgement requirement (readAiPackage groundingAcknowledgement). */
  acknowledgement: Readonly<{ required: boolean; groundingContentSha256: string | null; warningCount: number }>;
}>;

export function decisionUrl(jobId: string, kind: DecisionKind): string {
  return `/api/ai/packages/${encodeURIComponent(jobId)}/${kind}`;
}

export function decisionLoginLocation(jobId: string): string {
  return `/login?redirect=${encodeURIComponent(`/admin/content-studio/${jobId}`)}`;
}

/** The approve body. The acknowledgement is included only when the server requires one. */
export function buildApproveBody(target: DecisionTarget, requestId: string) {
  const { required, groundingContentSha256, warningCount } = target.acknowledgement;
  return {
    requestId,
    packageDigest: target.packageDigest,
    ...(required ? { groundingAcknowledgement: { acknowledged: true as const, groundingContentSha256, warningCount } } : {}),
  };
}

/** The reject body. The reason is sent as typed; the server trims and validates it. */
export function buildRejectBody(target: DecisionTarget, requestId: string, reason: string) {
  return { requestId, packageDigest: target.packageDigest, reason };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export type DecisionTone = "success" | "warning" | "error";

export type DecisionOutcome = Readonly<{
  tone: DecisionTone;
  message: string;
  /** Refresh the server-rendered page (package and history) now. */
  refresh: boolean;
  /** Keep the request id: the outcome is unknown, so a retry must reuse it. */
  keepRequestId: boolean;
  /** The decision was confirmed by the server: the controls close. */
  decided: boolean;
  /** Navigate to sign-in. */
  login?: true;
}>;

export const DECISION_MESSAGES = Object.freeze({
  pendingApprove: "Approving the package…",
  pendingReject: "Rejecting the package…",
  approved: "Package approved. The server recorded the decision and the page now shows its current state.",
  rejected: "Package rejected. The server recorded the decision and the page now shows its current state.",
  replayed: "This decision had already been recorded. The page now shows the package's current state.",
  differentDecision: "A different decision is already recorded for this package. The page now shows its current state.",
  stale: "The package changed since this page was loaded. The page now shows its current state; review it again before deciding.",
  refused: "The server refused this decision. The page now shows the package's current state.",
  invalid: "The decision request was not accepted. Check the form and try again.",
  retry: "The outcome could not be confirmed. Retry the same decision; it will not be applied twice.",
  network: "The decision could not be sent or confirmed. Check your connection and retry; it will not be applied twice.",
  failed: "The decision could not be completed. Nothing was changed. Please try again.",
  incomplete: "The server's answer was incomplete. The page now shows the package's current state.",
  forbidden: "You do not have permission to decide on this package.",
  notFound: "This package could not be found. It may no longer be available.",
  rateLimited: "Too many decision requests. Please wait a minute and try again.",
  login: "Your session has ended. Sign in again to continue.",
  reasonRequired: "Enter a reason for rejecting the package.",
  acknowledgementRequired: "Confirm that you have reviewed the grounding warnings before approving.",
});

/** Server outcome codes after which the page no longer reflects the package: refresh and review again. */
const STALE_CODES: ReadonlySet<string> = new Set([
  "package_changed", "content_changed", "package_not_reviewable", "package_invalid", "request_id_conflict",
  "grounding_acknowledgement_mismatch", "grounding_acknowledgement_required", "grounding_acknowledgement_unexpected",
]);

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

/** The route's own fixed message when it sent one; otherwise the fallback. Never echoes anything long. */
function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 300 && !/[<>]/.test(message) ? message : fallback;
}

const outcome = (tone: DecisionTone, message: string, flags: Partial<Omit<DecisionOutcome, "tone" | "message">> = {}): DecisionOutcome =>
  ({ tone, message, refresh: false, keepRequestId: false, decided: false, ...flags });

/** Maps one route answer to what the page does. Only the routes' documented shapes count as success. */
export function interpretDecisionResponse(kind: DecisionKind, status: number, body: unknown): DecisionOutcome {
  const expected = kind === "approve" ? "approved" : "rejected";
  if (status === 200) {
    const result = field(body, "result");
    const decision = field(result, "decision");
    if (field(body, "success") !== true || (decision !== "approved" && decision !== "rejected")) {
      return outcome("warning", DECISION_MESSAGES.incomplete, { refresh: true });
    }
    if (decision !== expected) return outcome("warning", DECISION_MESSAGES.differentDecision, { refresh: true, decided: true });
    if (field(result, "replayed") === true) return outcome("success", DECISION_MESSAGES.replayed, { refresh: true, decided: true });
    return outcome("success", kind === "approve" ? DECISION_MESSAGES.approved : DECISION_MESSAGES.rejected, { refresh: true, decided: true });
  }
  const code = field(body, "outcome");
  switch (status) {
    case 400:
      return outcome("error", serverMessage(body, DECISION_MESSAGES.invalid));
    case 401:
      return outcome("error", DECISION_MESSAGES.login, { login: true });
    case 403:
      return outcome("error", DECISION_MESSAGES.forbidden);
    case 404:
      return outcome("error", DECISION_MESSAGES.notFound, { refresh: true });
    case 409:
      return typeof code === "string" && STALE_CODES.has(code)
        ? outcome("warning", `${serverMessage(body, DECISION_MESSAGES.stale)} The page has been refreshed.`, { refresh: true })
        : outcome("error", `${serverMessage(body, DECISION_MESSAGES.refused)} The page has been refreshed.`, { refresh: true });
    case 429:
      return outcome("error", DECISION_MESSAGES.rateLimited, { keepRequestId: true });
    case 503:
      return outcome("warning", serverMessage(body, DECISION_MESSAGES.retry), { keepRequestId: true });
    default:
      return outcome("error", serverMessage(body, DECISION_MESSAGES.failed));
  }
}

// ---------------------------------------------------------------------------
// One decision attempt
// ---------------------------------------------------------------------------

export type DecisionViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "pending"; kind: DecisionKind }>
  | Readonly<{ status: "done"; kind: DecisionKind; tone: DecisionTone; message: string; decided: boolean; retryable: boolean }>;

/** The request id of an attempt whose outcome is unknown, per action, so only that action reuses it. */
export type PendingRequestId = { current: Readonly<{ kind: DecisionKind; id: string }> | null };

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Sends one decision. A second call while one is in flight does nothing. The state goes to pending,
 * then to the server's outcome; refresh and navigation happen only after the server answered.
 */
export async function runDecision({
  kind, target, reason, fetcher, createRequestId, requestIdRef, pendingRef, setState, refresh, navigate,
}: {
  kind: DecisionKind;
  target: DecisionTarget;
  reason?: string;
  fetcher: typeof fetch;
  createRequestId: () => string;
  requestIdRef: PendingRequestId;
  pendingRef: { current: boolean };
  setState: (state: DecisionViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  if (target.packageDigest === null) return;
  pendingRef.current = true;
  const reused = requestIdRef.current?.kind === kind ? requestIdRef.current.id : null;
  const requestId = reused ?? createRequestId();
  requestIdRef.current = { kind, id: requestId };
  setState({ status: "pending", kind });

  let result: DecisionOutcome;
  try {
    const body = kind === "approve" ? buildApproveBody(target, requestId) : buildRejectBody(target, requestId, reason ?? "");
    const response = await fetcher(decisionUrl(target.jobId, kind), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    result = interpretDecisionResponse(kind, response.status, await readJson(response));
  } catch {
    // No answer: the decision may or may not have been recorded. Keep the id for a safe retry.
    result = outcome("warning", DECISION_MESSAGES.network, { keepRequestId: true });
  } finally {
    pendingRef.current = false;
  }

  if (!result.keepRequestId) requestIdRef.current = null;
  setState({ status: "done", kind, tone: result.tone, message: result.message, decided: result.decided, retryable: result.keepRequestId });
  if (result.refresh) refresh();
  if (result.login) navigate(decisionLoginLocation(target.jobId));
}

// ---------------------------------------------------------------------------
// Why a decision is unavailable (the server's advisory `actions` codes)
// ---------------------------------------------------------------------------

export const ACTION_BLOCK_LABELS: Readonly<Record<PackageReviewBlockCode, string>> = Object.freeze({
  package_not_reviewable: "This package is not awaiting review.",
  package_invalid: "This package is incomplete or inconsistent, so it cannot be reviewed.",
  package_changed: "This package has changed. Refresh the page and review it again.",
  policy_unavailable: "The policy for this package is unavailable.",
  policy_not_approvable: "The policy for this package is archived, so the package cannot be approved.",
  source_pin_missing: "The source of this package cannot be verified, so it cannot be approved.",
  provenance_mismatch: "The package's link to its source does not match, so it cannot be approved.",
  source_unavailable: "The source document is unavailable, so the package cannot be approved.",
  source_not_ready: "The source document is not ready, so the package cannot be approved.",
  source_pin_mismatch: "The source document changed after the package was generated, so it cannot be approved.",
  grounding_blocked: "The automated grounding check blocks approval of this package.",
});

export function actionBlockLabel(action: PackageReviewActions["approve"]): string | null {
  if (action.available || action.code === "available") return null;
  return Object.hasOwn(ACTION_BLOCK_LABELS, action.code) ? ACTION_BLOCK_LABELS[action.code] : "This decision is not available.";
}
