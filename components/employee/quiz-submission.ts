/**
 * Employee Integration Phase 4: the quiz submission request. Pure and client-safe: its only imports are
 * the shared helpers (training-request.ts) and types. fetch, the request-ID source, refresh, navigation
 * and clearing the selections are injected so every path is testable.
 *
 * It speaks only the route's contract: POST /api/training/missions/[missionId]/quiz with exactly
 * { requestId, answers: [{ questionId, selectedOptionIndex }] }, the answers in displayed question order.
 * The browser never computes a score, a pass, XP or a status; the database grades everything.
 *
 * Request IDs and payloads: submit_quiz_attempt replays a request only for the same request ID AND the
 * same answers array (it hashes the payload), so an attempt is the pair { requestId, body }. When the
 * outcome is unknown (no answer, an unexpected success body, 429 or any 5xx) the attempt is kept and the
 * inputs stay locked; a retry re-sends the identical body. A definitive answer clears the attempt; a
 * definitive failed result also clears the selections (owner decision D6).
 */

import { field, readJson, serverMessage } from "@/components/employee/training-request";
import type { QuizPassFeedbackItem, QuizQuestionView } from "@/types/employee-training";

export type QuizAnswerPayload = Readonly<{ questionId: string; selectedOptionIndex: number }>;

export type QuizViewState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "uncertain"; message: string }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "failed"; message: string }>
  | Readonly<{ status: "passed"; message: string; feedback: readonly QuizPassFeedbackItem[] }>
  | Readonly<{ status: "completed"; message: string }>;

export const QUIZ_MESSAGES = Object.freeze({
  pending: "Checking your answers…",
  completed: "You've passed this knowledge check.",
  unconfirmed: "We could not confirm whether your answers were saved. Please try again; they will not be counted twice.",
  network: "We could not reach SafetyXP. Please check your connection and try again; your answers will not be counted twice.",
  rateLimited: "Too many attempts. Please wait a moment and try again.",
  invalid: "Please answer every question and try again.",
  forbidden: "You can't take this knowledge check.",
  notFound: "We couldn't find this knowledge check.",
  refused: "This knowledge check can't be submitted right now.",
  retry: "Your answers could not be saved. Please try again; they will not be counted twice.",
  login: "Your session has ended. Please sign in again.",
  unanswered: "Answer every question to submit.",
});

/** An attempt is the request ID together with the exact body it was sent with. */
export type QuizAttempt = Readonly<{ requestId: string; body: string }>;

export type QuizOutcome = Readonly<{
  state: Exclude<QuizViewState, { status: "idle" } | { status: "pending" }>;
  keepAttempt: boolean;
  clearSelections: boolean;
  refresh: boolean;
  login: boolean;
}>;

const percentFormat = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
const percent = (value: number) => `${percentFormat.format(value)}%`;

export function failedMessage(score: number, correctCount: number, questionCount: number, minimumScore: number) {
  return `Not passed yet. You scored ${percent(score)} (${correctCount} of ${questionCount}). You need ${percent(minimumScore)} to pass.`;
}

export function passedMessage(score: number) {
  return `Knowledge check passed. You scored ${percent(score)}.`;
}

export function quizSubmissionUrl(missionId: string) {
  return `/api/training/missions/${encodeURIComponent(missionId)}/quiz`;
}

export function quizLoginLocation(missionId: string) {
  return `/login?redirect=${encodeURIComponent(`/quick-check/${missionId}`)}`;
}

/** The answers in displayed question order, or null while any question is unanswered. */
export function buildQuizAnswers(questions: readonly QuizQuestionView[], selections: Readonly<Record<string, number>>): QuizAnswerPayload[] | null {
  const answers: QuizAnswerPayload[] = [];
  for (const question of questions) {
    const index = selections[question.id];
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= question.options.length) return null;
    answers.push({ questionId: question.id, selectedOptionIndex: index });
  }
  return answers.length > 0 ? answers : null;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isPercentage = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
const FEEDBACK_KEYS = ["correctAnswer", "correctOptionIndex", "explanation", "isCorrect", "questionId", "selectedOptionIndex"];

/** Passing feedback rebuilt from exactly the allowlisted fields and matched to the answers sent, or null. */
function readFeedback(value: unknown, sent: readonly QuizAnswerPayload[]): QuizPassFeedbackItem[] | null {
  if (!Array.isArray(value) || value.length !== sent.length) return null;
  const sentIndex = new Map(sent.map((answer) => [answer.questionId, answer.selectedOptionIndex]));
  const items: QuizPassFeedbackItem[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== FEEDBACK_KEYS.length || keys.some((key, i) => key !== FEEDBACK_KEYS[i])) return null;
    const record = item as Record<string, unknown>;
    const { questionId, selectedOptionIndex, isCorrect, correctAnswer, correctOptionIndex, explanation } = record;
    if (typeof questionId !== "string" || !sentIndex.has(questionId) || selectedOptionIndex !== sentIndex.get(questionId)) return null;
    if (typeof isCorrect !== "boolean" || typeof correctAnswer !== "string" || !isCount(correctOptionIndex)) return null;
    if (explanation !== null && typeof explanation !== "string") return null;
    items.push({ questionId, selectedOptionIndex: selectedOptionIndex as number, isCorrect, correctAnswer, correctOptionIndex, explanation });
  }
  return items;
}

const outcome = (state: QuizOutcome["state"], flags: Partial<Omit<QuizOutcome, "state">> = {}): QuizOutcome =>
  ({ state, keepAttempt: false, clearSelections: false, refresh: false, login: false, ...flags });

const uncertain = (message: string, refresh = false) => outcome({ status: "uncertain", message }, { keepAttempt: true, refresh });

/** Maps one route answer to what the form does. Only the route's documented success shape counts. */
export function interpretQuizResponse(missionId: string, status: number, body: unknown, sent: readonly QuizAnswerPayload[]): QuizOutcome {
  if (status === 200) {
    const result = field(body, "result");
    const passed = field(result, "passed");
    const score = field(result, "score");
    const minimumScore = field(result, "minimumScore");
    const correctCount = field(result, "correctCount");
    const questionCount = field(result, "questionCount");
    if (field(body, "success") !== true || field(result, "missionId") !== missionId || typeof passed !== "boolean"
      || !isPercentage(score) || !isPercentage(minimumScore) || !isCount(correctCount) || !isCount(questionCount)
      || correctCount > questionCount) {
      return uncertain(QUIZ_MESSAGES.unconfirmed, true);
    }
    if (!passed) {
      // A failed result never carries feedback; one that does is not trusted or shown.
      if (field(result, "feedback") !== undefined) return uncertain(QUIZ_MESSAGES.unconfirmed, true);
      return outcome({ status: "failed", message: failedMessage(score, correctCount, questionCount, minimumScore) }, { clearSelections: true });
    }
    const feedback = readFeedback(field(result, "feedback"), sent);
    if (!feedback) return uncertain(QUIZ_MESSAGES.unconfirmed, true);
    return outcome({ status: "passed", message: passedMessage(score), feedback }, { refresh: true });
  }
  switch (status) {
    case 400:
      return outcome({ status: "error", message: serverMessage(body, QUIZ_MESSAGES.invalid) }, { refresh: true });
    case 401:
      return outcome({ status: "error", message: QUIZ_MESSAGES.login }, { login: true });
    case 403:
      return outcome({ status: "error", message: QUIZ_MESSAGES.forbidden });
    case 404:
      return outcome({ status: "error", message: QUIZ_MESSAGES.notFound }, { refresh: true });
    case 409:
      if (field(body, "outcome") === "already_completed") return outcome({ status: "completed", message: QUIZ_MESSAGES.completed }, { refresh: true });
      return outcome({ status: "error", message: serverMessage(body, QUIZ_MESSAGES.refused) }, { refresh: true });
    case 429:
      return uncertain(QUIZ_MESSAGES.rateLimited);
    default:
      if (status >= 500) return uncertain(serverMessage(body, QUIZ_MESSAGES.retry));
      return outcome({ status: "error", message: QUIZ_MESSAGES.refused });
  }
}

/**
 * Sends one attempt, or re-sends the kept one. A call while one is in flight, or a new attempt with an
 * unanswered question, does nothing. The state goes to pending, then to the server's outcome.
 */
export async function runQuizSubmission({
  missionId, questions, selections, fetcher, createRequestId, attemptRef, pendingRef, setState, clearSelections, refresh, navigate,
}: {
  missionId: string;
  questions: readonly QuizQuestionView[];
  selections: Readonly<Record<string, number>>;
  fetcher: typeof fetch;
  createRequestId: () => string;
  attemptRef: { current: QuizAttempt | null };
  pendingRef: { current: boolean };
  setState: (state: QuizViewState) => void;
  clearSelections: () => void;
  refresh: () => void;
  navigate: (location: string) => void;
}): Promise<void> {
  if (pendingRef.current) return;
  let attempt = attemptRef.current;
  if (!attempt) {
    const answers = buildQuizAnswers(questions, selections);
    if (!answers) return;
    const requestId = createRequestId();
    attempt = { requestId, body: JSON.stringify({ requestId, answers }) };
  }
  attemptRef.current = attempt;
  pendingRef.current = true;
  setState({ status: "pending" });
  const sent = (JSON.parse(attempt.body) as { answers: QuizAnswerPayload[] }).answers;

  let result: QuizOutcome;
  try {
    const response = await fetcher(quizSubmissionUrl(missionId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: attempt.body,
      cache: "no-store",
    });
    result = interpretQuizResponse(missionId, response.status, await readJson(response), sent);
  } catch {
    // No answer: the attempt may or may not have been recorded. Keep it, unchanged, for a safe retry.
    result = uncertain(QUIZ_MESSAGES.network);
  } finally {
    pendingRef.current = false;
  }

  if (!result.keepAttempt) attemptRef.current = null;
  if (result.clearSelections) clearSelections();
  setState(result.state);
  if (result.refresh) refresh();
  if (result.login) navigate(quizLoginLocation(missionId));
}
