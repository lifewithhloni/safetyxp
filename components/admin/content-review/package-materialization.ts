/**
 * Phase 10 Stage R10.3-2D.3: the "Add to a draft campaign" request of the admin package detail page.
 * Pure and client-safe: no imports, and fetch and refresh are injected so every path can be tested
 * without a browser.
 *
 * It only speaks the route's contract: POST /api/ai/packages/[jobId]/materialize { campaignId }.
 * The server copies the approved package itself; nothing about the package is sent from here, and the
 * materialisation service and migration 042 decide everything. Nothing optimistic: the page changes
 * only after the server answers, and a confirmed outcome refreshes the server-rendered page. Retrying
 * is always safe because the same package and campaign are never copied twice.
 */

export function materializationUrl(jobId: string): string {
  return `/api/ai/packages/${encodeURIComponent(jobId)}/materialize`;
}

export function materializationLoginLocation(jobId: string): string {
  return `/login?redirect=${encodeURIComponent(`/admin/content-studio/${jobId}`)}`;
}

export function buildMaterializationBody(campaignId: string) {
  return { campaignId };
}

export type MaterializationTone = "success" | "warning" | "error";

export type MaterializationOutcome = Readonly<{
  tone: MaterializationTone;
  message: string;
  /** Refresh the server-rendered page (materialisation state) now. */
  refresh: boolean;
  /** The copy is confirmed (new or already present): the form closes. */
  done: boolean;
  /** Navigate to sign-in. */
  login?: true;
}>;

export const MATERIALIZATION_MESSAGES = Object.freeze({
  pending: "Adding the package to the draft campaign…",
  created: "The package content was copied into the draft campaign. The campaign is still a draft and is not visible to employees.",
  alreadyMaterialized: "This package was already in that draft campaign. Nothing was copied again.",
  refused: "The server refused to add the package. The page now shows the current state.",
  invalid: "The request was not accepted. Select a draft campaign and try again.",
  retry: "The outcome could not be confirmed. Try again; the content will not be copied twice.",
  network: "The request could not be sent or confirmed. Check your connection and try again; the content will not be copied twice.",
  failed: "The package could not be added to the campaign. Nothing was changed. Please try again.",
  incomplete: "The server's answer was incomplete. The page now shows the current state.",
  forbidden: "You do not have permission to add this package to a campaign.",
  notFound: "The package or the campaign could not be found. The page now shows the current state.",
  rateLimited: "Too many requests. Please wait a minute and try again.",
  login: "Your session has ended. Sign in again to continue.",
  selectCampaign: "Select a draft campaign first.",
});

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

/** The route's own fixed message when it sent one; otherwise the fallback. Never echoes anything long. */
function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 300 && !/[<>]/.test(message) ? message : fallback;
}

const outcome = (tone: MaterializationTone, message: string, flags: Partial<Omit<MaterializationOutcome, "tone" | "message">> = {}): MaterializationOutcome =>
  ({ tone, message, refresh: false, done: false, ...flags });

/** Maps one route answer to what the page does. Only the route's documented shapes count as success. */
export function interpretMaterializationResponse(status: number, body: unknown, campaignId: string): MaterializationOutcome {
  if (status === 200 || status === 201) {
    const result = field(body, "result");
    const created = field(result, "created");
    if (field(body, "success") !== true || field(result, "campaignId") !== campaignId || typeof created !== "boolean") {
      return outcome("warning", MATERIALIZATION_MESSAGES.incomplete, { refresh: true });
    }
    return created
      ? outcome("success", MATERIALIZATION_MESSAGES.created, { refresh: true, done: true })
      : outcome("success", MATERIALIZATION_MESSAGES.alreadyMaterialized, { refresh: true, done: true });
  }
  switch (status) {
    case 400:
      return outcome("error", serverMessage(body, MATERIALIZATION_MESSAGES.invalid));
    case 401:
      return outcome("error", MATERIALIZATION_MESSAGES.login, { login: true });
    case 403:
      return outcome("error", MATERIALIZATION_MESSAGES.forbidden);
    case 404:
      return outcome("error", MATERIALIZATION_MESSAGES.notFound, { refresh: true });
    case 409:
      return outcome("error", `${serverMessage(body, MATERIALIZATION_MESSAGES.refused)} The page has been refreshed.`, { refresh: true });
    case 429:
      return outcome("error", MATERIALIZATION_MESSAGES.rateLimited);
    case 503:
      return outcome("warning", serverMessage(body, MATERIALIZATION_MESSAGES.retry));
    default:
      return outcome("error", serverMessage(body, MATERIALIZATION_MESSAGES.failed));
  }
}

export type MaterializationViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "done"; tone: MaterializationTone; message: string; done: boolean }>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Sends one materialisation request. A second call while one is in flight does nothing. The state goes
 * to pending, then to the server's outcome; refresh and navigation happen only after the answer.
 */
export async function runMaterialization({
  jobId, campaignId, fetcher, pendingRef, setState, refresh, navigate,
}: {
  jobId: string;
  campaignId: string;
  fetcher: typeof fetch;
  pendingRef: { current: boolean };
  setState: (state: MaterializationViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current || !campaignId) return;
  pendingRef.current = true;
  setState({ status: "pending" });

  let result: MaterializationOutcome;
  try {
    const response = await fetcher(materializationUrl(jobId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildMaterializationBody(campaignId)),
    });
    result = interpretMaterializationResponse(response.status, await readJson(response), campaignId);
  } catch {
    result = outcome("warning", MATERIALIZATION_MESSAGES.network);
  } finally {
    pendingRef.current = false;
  }

  setState({ status: "done", tone: result.tone, message: result.message, done: result.done });
  if (result.login) navigate(materializationLoginLocation(jobId));
  else if (result.refresh) refresh();
}
