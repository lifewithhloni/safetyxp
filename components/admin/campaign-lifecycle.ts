/**
 * Phase 10 Stage R10.3-2D.4: the publish and archive requests of the admin campaign page. Pure and
 * client-safe: no imports, and fetch, refresh and navigation are injected so every path can be tested
 * without a browser. It only speaks the routes' contracts (POST .../publish and .../archive, no body);
 * the lifecycle service and migration 043 decide everything. Nothing optimistic: the page changes only
 * after the server answers. Both actions are idempotent, so retrying is always safe.
 */

export type LifecycleAction = "publish" | "archive";

export function lifecycleUrl(campaignId: string, action: LifecycleAction): string {
  return `/api/admin/campaigns/${encodeURIComponent(campaignId)}/${action}`;
}

export function lifecycleLoginLocation(campaignId: string): string {
  return `/login?redirect=${encodeURIComponent(`/admin/learning-campaigns/${campaignId}`)}`;
}

export type LifecycleTone = "success" | "warning" | "error";
export type LifecycleOutcome = Readonly<{ tone: LifecycleTone; message: string; refresh: boolean; done: boolean; login?: true }>;

export const LIFECYCLE_MESSAGES = Object.freeze({
  pendingPublish: "Publishing the campaign…",
  pendingArchive: "Archiving the campaign…",
  published: "The campaign is published. Assigned employees can now see it, and their missions were created.",
  alreadyPublished: "The campaign was already published. Nothing was changed.",
  archived: "The campaign is archived. Its training records are kept, and it cannot be published again.",
  alreadyArchived: "The campaign was already archived. Nothing was changed.",
  refused: "The server refused this action. The page now shows the campaign's current state.",
  invalid: "The request was not accepted.",
  retry: "The outcome could not be confirmed. Try again; it will not be applied twice.",
  network: "The request could not be sent or confirmed. Check your connection and try again; it will not be applied twice.",
  failed: "The campaign could not be updated. Nothing was changed. Please try again.",
  incomplete: "The server's answer was incomplete. The page now shows the campaign's current state.",
  forbidden: "You do not have permission to change this campaign.",
  notFound: "This campaign could not be found.",
  rateLimited: "Too many requests. Please wait a minute and try again.",
  login: "Your session has ended. Sign in again to continue.",
});

function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined;
}

function serverMessage(body: unknown, fallback: string): string {
  const message = field(body, "error");
  return typeof message === "string" && message.length > 0 && message.length <= 300 && !/[<>]/.test(message) ? message : fallback;
}

const outcome = (tone: LifecycleTone, message: string, flags: Partial<Omit<LifecycleOutcome, "tone" | "message">> = {}): LifecycleOutcome =>
  ({ tone, message, refresh: false, done: false, ...flags });

/** Maps one route answer to what the page does. Only the routes' documented shapes count as success. */
export function interpretLifecycleResponse(action: LifecycleAction, status: number, body: unknown, campaignId: string): LifecycleOutcome {
  if (status === 200) {
    const result = field(body, "result");
    const expected = action === "publish" ? "published" : "archived";
    const already = field(result, action === "publish" ? "alreadyPublished" : "alreadyArchived");
    if (field(body, "success") !== true || field(result, "campaignId") !== campaignId || field(result, "status") !== expected || typeof already !== "boolean") {
      return outcome("warning", LIFECYCLE_MESSAGES.incomplete, { refresh: true });
    }
    const message = action === "publish"
      ? (already ? LIFECYCLE_MESSAGES.alreadyPublished : LIFECYCLE_MESSAGES.published)
      : (already ? LIFECYCLE_MESSAGES.alreadyArchived : LIFECYCLE_MESSAGES.archived);
    return outcome("success", message, { refresh: true, done: true });
  }
  switch (status) {
    case 400:
      return outcome("error", serverMessage(body, LIFECYCLE_MESSAGES.invalid));
    case 401:
      return outcome("error", LIFECYCLE_MESSAGES.login, { login: true });
    case 403:
      return outcome("error", LIFECYCLE_MESSAGES.forbidden);
    case 404:
      return outcome("error", LIFECYCLE_MESSAGES.notFound, { refresh: true });
    case 409:
      return outcome("error", `${serverMessage(body, LIFECYCLE_MESSAGES.refused)} The page has been refreshed.`, { refresh: true });
    case 429:
      return outcome("error", LIFECYCLE_MESSAGES.rateLimited);
    case 503:
      return outcome("warning", serverMessage(body, LIFECYCLE_MESSAGES.retry));
    default:
      return outcome("error", serverMessage(body, LIFECYCLE_MESSAGES.failed));
  }
}

export type LifecycleViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "pending"; action: LifecycleAction }>
  | Readonly<{ status: "done"; tone: LifecycleTone; message: string; done: boolean }>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Sends one lifecycle request. A second call while one is in flight does nothing. */
export async function runLifecycleAction({
  action, campaignId, fetcher, pendingRef, setState, refresh, navigate,
}: {
  action: LifecycleAction;
  campaignId: string;
  fetcher: typeof fetch;
  pendingRef: { current: boolean };
  setState: (state: LifecycleViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  pendingRef.current = true;
  setState({ status: "pending", action });

  let result: LifecycleOutcome;
  try {
    const response = await fetcher(lifecycleUrl(campaignId, action), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    result = interpretLifecycleResponse(action, response.status, await readJson(response), campaignId);
  } catch {
    result = outcome("warning", LIFECYCLE_MESSAGES.network);
  } finally {
    pendingRef.current = false;
  }

  setState({ status: "done", tone: result.tone, message: result.message, done: result.done });
  if (result.login) navigate(lifecycleLoginLocation(campaignId));
  else if (result.refresh) refresh();
}
