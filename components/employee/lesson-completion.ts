/**
 * Employee Integration Phase 3: the lesson completion request. Pure and client-safe (its only import is
 * the shared helper module training-request.ts, Phase 4 D5), with fetch, the request-ID source, refresh
 * and navigation injected so every path is testable.
 *
 * It speaks only the route's contract: POST /api/training/missions/[missionId]/lesson with exactly
 * { requestId }. The browser sends nothing else (no employee, no XP); the database decides everything.
 *
 * Request IDs: a new attempt gets a new UUID. When the outcome is unknown (no answer, an unexpected
 * success body, 429 or any 5xx), the ID is kept, so a retry is answered by the database as a replay of
 * the same request and can never complete the lesson twice. A definitive answer clears it.
 */

import { field, readJson, serverMessage } from "@/components/employee/training-request";

export type LessonCompletionTone = "success" | "warning" | "error";

export type LessonCompletionViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "done"; tone: LessonCompletionTone; message: string; completed: boolean; retryable: boolean }>;

export const LESSON_COMPLETION_MESSAGES = Object.freeze({
  pending: "Saving…",
  completed: "Lesson complete.",
  alreadyCompleted: "You've completed this lesson.",
  unconfirmed: "We could not confirm whether your progress was saved. Please try again; it will not be counted twice.",
  network: "We could not reach SafetyXP. Please check your connection and try again; it will not be counted twice.",
  rateLimited: "Too many attempts. Please wait a moment and try again.",
  invalid: "The request is invalid.",
  forbidden: "You can't complete this lesson.",
  notFound: "We couldn't find this lesson.",
  refused: "This lesson can't be completed right now.",
  retry: "Your progress could not be saved. Please try again; it will not be counted twice.",
  login: "Your session has ended. Please sign in again.",
});

export type LessonCompletionOutcome = Readonly<{
  tone: LessonCompletionTone;
  message: string;
  completed: boolean;
  refresh: boolean;
  keepRequestId: boolean;
  login: boolean;
}>;

export function lessonCompletionUrl(missionId: string) {
  return `/api/training/missions/${encodeURIComponent(missionId)}/lesson`;
}

export function lessonLoginLocation(missionId: string) {
  return `/login?redirect=${encodeURIComponent(`/lesson/${missionId}`)}`;
}

export function buildLessonCompletionBody(requestId: string) {
  return { requestId };
}

const outcome = (tone: LessonCompletionTone, message: string, flags: Partial<Omit<LessonCompletionOutcome, "tone" | "message">> = {}): LessonCompletionOutcome =>
  ({ tone, message, completed: false, refresh: false, keepRequestId: false, login: false, ...flags });

/** Maps one route answer to what the page does. Only the route's documented success shape counts. */
export function interpretLessonCompletionResponse(missionId: string, status: number, body: unknown): LessonCompletionOutcome {
  if (status === 200) {
    const result = field(body, "result");
    const alreadyCompleted = field(result, "alreadyCompleted");
    if (field(body, "success") !== true || field(result, "missionId") !== missionId
      || typeof alreadyCompleted !== "boolean" || typeof field(result, "replayed") !== "boolean") {
      return outcome("warning", LESSON_COMPLETION_MESSAGES.unconfirmed, { refresh: true, keepRequestId: true });
    }
    return outcome(
      "success",
      alreadyCompleted ? LESSON_COMPLETION_MESSAGES.alreadyCompleted : LESSON_COMPLETION_MESSAGES.completed,
      { completed: true, refresh: true },
    );
  }
  switch (status) {
    case 400:
      return outcome("error", serverMessage(body, LESSON_COMPLETION_MESSAGES.invalid));
    case 401:
      return outcome("error", LESSON_COMPLETION_MESSAGES.login, { login: true });
    case 403:
      return outcome("error", LESSON_COMPLETION_MESSAGES.forbidden);
    case 404:
      return outcome("error", LESSON_COMPLETION_MESSAGES.notFound, { refresh: true });
    case 409:
      return outcome("error", serverMessage(body, LESSON_COMPLETION_MESSAGES.refused), { refresh: true });
    case 429:
      return outcome("error", LESSON_COMPLETION_MESSAGES.rateLimited, { keepRequestId: true });
    default:
      if (status >= 500) return outcome("warning", serverMessage(body, LESSON_COMPLETION_MESSAGES.retry), { keepRequestId: true });
      return outcome("error", LESSON_COMPLETION_MESSAGES.refused);
  }
}

/**
 * Sends one completion. A call while one is in flight does nothing. The state goes to pending, then to
 * the server's outcome; refresh and navigation happen only after the server answered.
 */
export async function runLessonCompletion({
  missionId, fetcher, createRequestId, requestIdRef, pendingRef, setState, refresh, navigate,
}: {
  missionId: string;
  fetcher: typeof fetch;
  createRequestId: () => string;
  requestIdRef: { current: string | null };
  pendingRef: { current: boolean };
  setState: (state: LessonCompletionViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  pendingRef.current = true;
  const requestId = requestIdRef.current ?? createRequestId();
  requestIdRef.current = requestId;
  setState({ status: "pending" });

  let result: LessonCompletionOutcome;
  try {
    const response = await fetcher(lessonCompletionUrl(missionId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildLessonCompletionBody(requestId)),
      cache: "no-store",
    });
    result = interpretLessonCompletionResponse(missionId, response.status, await readJson(response));
  } catch {
    // No answer: the completion may or may not have been recorded. Keep the ID for a safe retry.
    result = outcome("warning", LESSON_COMPLETION_MESSAGES.network, { keepRequestId: true });
  } finally {
    pendingRef.current = false;
  }

  if (!result.keepRequestId) requestIdRef.current = null;
  setState({ status: "done", tone: result.tone, message: result.message, completed: result.completed, retryable: result.keepRequestId });
  if (result.refresh) refresh();
  if (result.login) navigate(lessonLoginLocation(missionId));
}
