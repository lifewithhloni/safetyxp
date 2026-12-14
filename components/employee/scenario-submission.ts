/**
 * Employee Integration Phase 5: the scenario submission request. Pure and client-safe (owner decision
 * D6): its only imports are the shared helpers (training-request.ts) and types; the accepted quiz module
 * is not reused or changed. fetch, the request-ID source, refresh and navigation are injected.
 *
 * It speaks only the route's contract: POST /api/training/missions/[missionId]/scenario with exactly
 * { requestId, responses: [{ scenarioId, selectedOptionIndex }] }, the responses in displayed order. The
 * browser never computes correctness, XP or a status; the database records the responses and completes
 * the mission whatever their correctness.
 *
 * The submission is final, so it needs an explicit confirmation (D7): openConfirmation and
 * cancelConfirmation only change the view state; nothing is sent until confirmScenarioSubmission.
 *
 * Request IDs and payloads, as for the quiz: submit_scenario_responses replays a request only for the same
 * request ID AND the same responses array, so an attempt is the pair { requestId, body }. When the outcome
 * is unknown (no answer, an unexpected success body, 429 or any 5xx) the attempt is kept and the inputs
 * stay locked; a retry re-sends the identical body. A definitive answer clears it.
 */

import { field, readJson, serverMessage } from "@/components/employee/training-request";
import type { ScenarioFeedbackItem, ScenarioItemView } from "@/types/employee-training";

export type ScenarioResponsePayload = Readonly<{ scenarioId: string; selectedOptionIndex: number }>;

export type ScenarioViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "confirming" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "uncertain"; message: string }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "submitted"; message: string; feedback: readonly ScenarioFeedbackItem[] }>
  | Readonly<{ status: "completed"; message: string }>;

export const SCENARIO_MESSAGES = Object.freeze({
  pending: "Submitting your responses…",
  submitted: "Scenario complete.",
  completed: "You've completed this scenario.",
  unconfirmed: "We could not confirm whether your responses were saved. Please try again; they will not be counted twice.",
  network: "We could not reach SafetyXP. Please check your connection and try again; your responses will not be counted twice.",
  rateLimited: "Too many attempts. Please wait a moment and try again.",
  invalid: "Please choose a response for every situation and try again.",
  forbidden: "You can't submit this scenario.",
  notFound: "We couldn't find this scenario.",
  refused: "This scenario can't be submitted right now.",
  retry: "Your responses could not be saved. Please try again; they will not be counted twice.",
  login: "Your session has ended. Please sign in again.",
  unanswered: "Choose a response for every situation to submit.",
  chosenRecommended: "You chose the recommended response.",
  differentRecommended: "The recommended response was different.",
});

/** An attempt is the request ID together with the exact body it was sent with. */
export type ScenarioAttempt = Readonly<{ requestId: string; body: string }>;

export type ScenarioOutcome = Readonly<{
  state: Exclude<ScenarioViewState, { status: "idle" } | { status: "confirming" } | { status: "pending" }>;
  keepAttempt: boolean;
  refresh: boolean;
  login: boolean;
}>;

export function scenarioSubmissionUrl(missionId: string) {
  return `/api/training/missions/${encodeURIComponent(missionId)}/scenario`;
}

export function scenarioLoginLocation(missionId: string) {
  return `/login?redirect=${encodeURIComponent(`/scenario/${missionId}`)}`;
}

/** The responses in displayed scenario order, or null while any scenario is unanswered. */
export function buildScenarioResponses(
  scenarios: readonly ScenarioItemView[],
  selections: Readonly<Record<string, number>>,
): ScenarioResponsePayload[] | null {
  const responses: ScenarioResponsePayload[] = [];
  for (const scenario of scenarios) {
    const index = selections[scenario.id];
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= scenario.options.length) return null;
    responses.push({ scenarioId: scenario.id, selectedOptionIndex: index });
  }
  return responses.length > 0 ? responses : null;
}

// ---------------------------------------------------------------------------
// Confirmation (D7): view-state changes only; nothing is sent here.
// ---------------------------------------------------------------------------

const LOCKED: readonly ScenarioViewState["status"][] = ["confirming", "pending", "uncertain", "submitted", "completed"];

/** Opens the confirmation when every scenario is answered and nothing is in progress; otherwise no change. */
export function openConfirmation(
  state: ScenarioViewState,
  scenarios: readonly ScenarioItemView[],
  selections: Readonly<Record<string, number>>,
): ScenarioViewState {
  if (LOCKED.includes(state.status)) return state;
  return buildScenarioResponses(scenarios, selections) ? { status: "confirming" } : state;
}

/** "Go back and review answers": closes the confirmation; the selections are untouched. */
export function cancelConfirmation(state: ScenarioViewState): ScenarioViewState {
  return state.status === "confirming" ? { status: "idle" } : state;
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const FEEDBACK_KEYS = ["correctOptionIndex", "correctResponse", "explanation", "isCorrect", "scenarioId", "selectedOptionIndex"];

/** Feedback rebuilt from exactly the allowlisted fields and matched to the responses sent, or null. */
function readFeedback(value: unknown, sent: readonly ScenarioResponsePayload[]): ScenarioFeedbackItem[] | null {
  if (!Array.isArray(value) || value.length !== sent.length) return null;
  const sentIndex = new Map(sent.map((response) => [response.scenarioId, response.selectedOptionIndex]));
  const seen = new Set<string>();
  const items: ScenarioFeedbackItem[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== FEEDBACK_KEYS.length || keys.some((key, i) => key !== FEEDBACK_KEYS[i])) return null;
    const record = item as Record<string, unknown>;
    const { scenarioId, selectedOptionIndex, isCorrect, correctResponse, correctOptionIndex, explanation } = record;
    if (typeof scenarioId !== "string" || seen.has(scenarioId) || !sentIndex.has(scenarioId) || selectedOptionIndex !== sentIndex.get(scenarioId)) return null;
    if (typeof isCorrect !== "boolean" || typeof correctResponse !== "string" || !isCount(correctOptionIndex)) return null;
    if (explanation !== null && typeof explanation !== "string") return null;
    seen.add(scenarioId);
    items.push({ scenarioId, selectedOptionIndex: selectedOptionIndex as number, isCorrect, correctResponse, correctOptionIndex, explanation });
  }
  return items;
}

const outcome = (state: ScenarioOutcome["state"], flags: Partial<Omit<ScenarioOutcome, "state">> = {}): ScenarioOutcome =>
  ({ state, keepAttempt: false, refresh: false, login: false, ...flags });

const uncertain = (message: string, refresh = false) => outcome({ status: "uncertain", message }, { keepAttempt: true, refresh });

/** Maps one route answer to what the form does. Only the route's documented success shape counts. */
export function interpretScenarioResponse(missionId: string, status: number, body: unknown, sent: readonly ScenarioResponsePayload[]): ScenarioOutcome {
  if (status === 200) {
    const result = field(body, "result");
    if (field(body, "success") !== true || field(result, "missionId") !== missionId || typeof field(result, "replayed") !== "boolean") {
      return uncertain(SCENARIO_MESSAGES.unconfirmed, true);
    }
    const feedback = readFeedback(field(result, "feedback"), sent);
    if (!feedback) return uncertain(SCENARIO_MESSAGES.unconfirmed, true);
    return outcome({ status: "submitted", message: SCENARIO_MESSAGES.submitted, feedback }, { refresh: true });
  }
  switch (status) {
    case 400:
      return outcome({ status: "error", message: serverMessage(body, SCENARIO_MESSAGES.invalid) }, { refresh: true });
    case 401:
      return outcome({ status: "error", message: SCENARIO_MESSAGES.login }, { login: true });
    case 403:
      return outcome({ status: "error", message: SCENARIO_MESSAGES.forbidden });
    case 404:
      return outcome({ status: "error", message: SCENARIO_MESSAGES.notFound }, { refresh: true });
    case 409:
      if (field(body, "outcome") === "already_completed") return outcome({ status: "completed", message: SCENARIO_MESSAGES.completed }, { refresh: true });
      return outcome({ status: "error", message: serverMessage(body, SCENARIO_MESSAGES.refused) }, { refresh: true });
    case 429:
      return uncertain(SCENARIO_MESSAGES.rateLimited);
    default:
      if (status >= 500) return uncertain(serverMessage(body, SCENARIO_MESSAGES.retry));
      return outcome({ status: "error", message: SCENARIO_MESSAGES.refused });
  }
}

type RunArguments = {
  missionId: string;
  scenarios: readonly ScenarioItemView[];
  selections: Readonly<Record<string, number>>;
  fetcher: typeof fetch;
  createRequestId: () => string;
  attemptRef: { current: ScenarioAttempt | null };
  pendingRef: { current: boolean };
  setState: (state: ScenarioViewState) => void;
  refresh: () => void;
  navigate: (location: string) => void;
};

/**
 * Sends the attempt, or re-sends the kept one. A call while one is in flight, or a new attempt with an
 * unanswered scenario, does nothing. The state goes to pending, then to the server's outcome.
 */
export async function runScenarioSubmission({
  missionId, scenarios, selections, fetcher, createRequestId, attemptRef, pendingRef, setState, refresh, navigate,
}: RunArguments): Promise<void> {
  if (pendingRef.current) return;
  let attempt = attemptRef.current;
  if (!attempt) {
    const responses = buildScenarioResponses(scenarios, selections);
    if (!responses) return;
    const requestId = createRequestId();
    attempt = { requestId, body: JSON.stringify({ requestId, responses }) };
  }
  attemptRef.current = attempt;
  pendingRef.current = true;
  setState({ status: "pending" });
  const sent = (JSON.parse(attempt.body) as { responses: ScenarioResponsePayload[] }).responses;

  let result: ScenarioOutcome;
  try {
    const response = await fetcher(scenarioSubmissionUrl(missionId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: attempt.body,
      cache: "no-store",
    });
    result = interpretScenarioResponse(missionId, response.status, await readJson(response), sent);
  } catch {
    // No answer: the submission may or may not have been recorded. Keep it, unchanged, for a safe retry.
    result = uncertain(SCENARIO_MESSAGES.network);
  } finally {
    pendingRef.current = false;
  }

  if (!result.keepAttempt) attemptRef.current = null;
  setState(result.state);
  if (result.refresh) refresh();
  if (result.login) navigate(scenarioLoginLocation(missionId));
}

/**
 * "Confirm submission": the only path that sends a new submission. It does nothing unless the
 * confirmation is open, so a second confirmation (or one after the first started) sends nothing.
 */
export function confirmScenarioSubmission(state: ScenarioViewState, args: RunArguments): Promise<void> {
  if (state.status !== "confirming" || args.pendingRef.current) return Promise.resolve();
  return runScenarioSubmission(args);
}

/** "Try again" after an uncertain outcome: re-sends the kept, already-confirmed attempt unchanged. */
export function retryScenarioSubmission(state: ScenarioViewState, args: RunArguments): Promise<void> {
  if (state.status !== "uncertain" || !args.attemptRef.current) return Promise.resolve();
  return runScenarioSubmission(args);
}
