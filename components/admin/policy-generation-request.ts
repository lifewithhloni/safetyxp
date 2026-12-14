import type { DocumentGenerationStateKind } from "@/services/ai/policy-generation-state.service";

/**
 * Phase 10 Stage R10.3-2C.5: the AI generation request of the admin policy page. Pure and client-safe
 * (type imports only; fetch, refresh and navigation are injected).
 *
 * It speaks only the existing route's contract: POST /api/ai/generate { policyId, policyDocumentId }
 * → 202 { success, jobId, status }. The route decides everything (kill switch, permissions, source
 * readiness and pin, size budget, job reuse); this module only maps its documented answers to fixed
 * messages. A 202 means a job was created or an existing one returned or released; it does NOT mean a
 * provider has started: the scheduled worker runs jobs, within its own quotas.
 *
 * The route has no idempotency key, so a request whose answer is lost is never sent again
 * automatically: the page is refreshed (a read) so the administrator sees whether a job now exists.
 */

export const GENERATE_URL = "/api/ai/generate";

/** Which action a document's state offers; null when the state offers none. */
export type GenerationAction = "generate" | "generate_new" | "request";

export function generationActionFor(state: DocumentGenerationStateKind, extractionReady: boolean): GenerationAction | null {
  switch (state) {
    case "NO_JOB":
      return extractionReady ? "generate" : null;
    case "FAILED":
    case "CANCELLED":
    case "REJECTED":
      return extractionReady ? "generate_new" : null;
    case "HELD":
      return extractionReady ? "request" : null;
    default:
      // REQUESTED, IN_PROGRESS, READY_FOR_REVIEW, APPROVED_OR_PUBLISHED, INCONSISTENT: no new request.
      return null;
  }
}

export function buildGenerateBody(policyId: string, documentId: string) {
  return { policyId, policyDocumentId: documentId };
}

export const GENERATION_MESSAGES = Object.freeze({
  pending: "Sending the generation request…",
  queued: "Generation requested. The job is queued; the background worker will prepare the package, which can take some time. Nothing has been published or assigned.",
  alreadyActive: "This document already has a generation job in progress, so no new job was created.",
  alreadyReady: "This document already has a package awaiting review, so no new job was created.",
  incomplete: "The server's answer was incomplete. The page has been refreshed to show the document's current status.",
  invalid: "The request was not accepted. Refresh the page and try again.",
  login: "Your session has ended. Sign in again to continue.",
  forbidden: "You do not have permission to request generation for this policy.",
  notFound: "This policy or document could not be found. It may have been removed.",
  notReady: "This document is not ready for AI generation. Its text must be extracted successfully first.",
  pinConflict: "This document's existing generation job is not tied to the document's current text, so it cannot be used.",
  approvedExists: "Generation is unavailable because an approved or published package already exists for this document.",
  tooLarge: "This document is too long for AI generation.",
  rateLimited: "Too many generation requests. Please wait a minute and try again.",
  disabled: "AI generation is currently turned off. No job was created or released.",
  failed: "Generation could not be requested. Please try again later.",
  network: "The request could not be confirmed. The page has been refreshed: check the document's status before trying again.",
});

const KNOWN_STATUSES: ReadonlySet<string> = new Set(["QUEUED", "ANALYZING", "GENERATING", "VALIDATING", "READY_FOR_REVIEW"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GenerationOutcome = Readonly<{
  tone: "success" | "warning" | "error";
  message: string;
  /** The job the server confirmed, for the review link. */
  jobId: string | null;
  refresh: boolean;
  login?: true;
}>;

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

/** The route's own fixed message when it is short and plain; otherwise the fallback. */
function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 400 && !/[<>]/.test(message) ? message : fallback;
}

const result = (tone: GenerationOutcome["tone"], message: string, refresh: boolean, jobId: string | null = null, login?: true): GenerationOutcome =>
  ({ tone, message, jobId, refresh, ...(login ? { login } : {}) });

/** Maps one answer of POST /api/ai/generate. Only its documented 202 body counts as success. */
export function interpretGenerateResponse(status: number, body: unknown): GenerationOutcome {
  if (status === 202) {
    const jobId = field(body, "jobId");
    const jobStatus = field(body, "status");
    if (field(body, "success") !== true || typeof jobId !== "string" || !UUID_PATTERN.test(jobId) || typeof jobStatus !== "string" || !KNOWN_STATUSES.has(jobStatus)) {
      return result("warning", GENERATION_MESSAGES.incomplete, true);
    }
    const id = jobId.toLowerCase();
    if (jobStatus === "QUEUED") return result("success", GENERATION_MESSAGES.queued, true, id);
    if (jobStatus === "READY_FOR_REVIEW") return result("warning", GENERATION_MESSAGES.alreadyReady, true, id);
    return result("warning", GENERATION_MESSAGES.alreadyActive, true, id);
  }
  const code = field(body, "code");
  switch (status) {
    case 400:
      return result("error", GENERATION_MESSAGES.invalid, false);
    case 401:
      return result("error", GENERATION_MESSAGES.login, false, null, true);
    case 403:
      return result("error", GENERATION_MESSAGES.forbidden, false);
    case 404:
      return result("error", GENERATION_MESSAGES.notFound, true);
    case 409:
      if (code === "SOURCE_NOT_READY") return result("error", GENERATION_MESSAGES.notReady, true);
      // R10.3-2C.5.1: refused atomically by the admission; fixed text, never the server's.
      if (code === "APPROVED_PACKAGE_EXISTS") return result("error", GENERATION_MESSAGES.approvedExists, true);
      if (code === "source_pin_missing" || code === "source_pin_mismatch") return result("error", serverMessage(body, GENERATION_MESSAGES.pinConflict), true);
      return result("error", GENERATION_MESSAGES.failed, true);
    case 422:
      return result("error", code === "SOURCE_TEXT_TOO_LARGE" ? serverMessage(body, GENERATION_MESSAGES.tooLarge) : GENERATION_MESSAGES.tooLarge, false);
    case 429:
      return result("error", GENERATION_MESSAGES.rateLimited, false);
    case 503:
      return result("error", GENERATION_MESSAGES.disabled, false);
    default:
      return result("error", GENERATION_MESSAGES.failed, false);
  }
}

export type GenerationViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "confirming" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "done"; tone: GenerationOutcome["tone"]; message: string; jobId: string | null }>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function generationLoginLocation(policyId: string): string {
  return `/login?redirect=${encodeURIComponent(`/admin/policies/${policyId}`)}`;
}

/**
 * Sends one generation request. A second call while one is in flight sends nothing. The state goes to
 * pending, then to the server's outcome; refresh and navigation happen only after the answer (or after
 * a lost answer, when the refresh is how the administrator learns what happened). Never retries.
 */
export async function runGenerationRequest({ policyId, documentId, fetcher, pendingRef, setState, refresh, navigate }: {
  policyId: string;
  documentId: string;
  fetcher: typeof fetch;
  pendingRef: { current: boolean };
  setState: (state: GenerationViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  pendingRef.current = true;
  setState({ status: "pending" });
  let outcome: GenerationOutcome;
  try {
    const response = await fetcher(GENERATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildGenerateBody(policyId, documentId)),
      cache: "no-store",
    });
    outcome = interpretGenerateResponse(response.status, await readJson(response));
  } catch {
    outcome = result("warning", GENERATION_MESSAGES.network, true);
  } finally {
    pendingRef.current = false;
  }
  setState({ status: "done", tone: outcome.tone, message: outcome.message, jobId: outcome.jobId });
  if (outcome.refresh) refresh();
  if (outcome.login) navigate(generationLoginLocation(policyId));
}
