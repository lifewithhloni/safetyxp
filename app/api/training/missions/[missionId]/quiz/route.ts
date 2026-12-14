import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  reportUnexpectedApiError,
  requireAuthenticatedRole,
  safeErrorResponse,
  safeForbiddenOrNotFound,
} from "@/lib/security/api-security";
import {
  TrainingSubmissionError,
  normaliseQuizAnswers,
  normaliseTrainingId,
  submitQuizAttempt,
  trainingSubmissionErrorResponseBody,
  type QuizAnswer,
} from "@/services/employee/training-submission.service";
import type { QuizSubmissionResult } from "@/types/employee-training";

/**
 * Employee Integration Phase 4: POST /api/training/missions/[missionId]/quiz.
 *
 * One attempt at the signed-in employee's own quiz mission, graded entirely by the migration 046/048
 * function submit_quiz_attempt (ownership, company, participation, publication, activity type, the exact
 * active question set, option range, pass mark, XP once, idempotency per request ID and payload).
 *
 * The body is exactly { requestId, answers: [{ questionId, selectedOptionIndex }] }. The employee comes
 * only from the verified profile; no score, pass, XP, status, employee or company is accepted. No mission
 * is pre-read here. The response carries no XP figure, and per-question feedback only after a pass.
 * Every response is Cache-Control: no-store, and every error carries a fixed message.
 */

const MAX_BODY_LENGTH = 16 * 1024;

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function invalidBody() {
  return noStore(
    NextResponse.json(
      { success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId and answers." },
      { status: 400 },
    ),
  );
}

/** { requestId, answers } from a body with exactly those two keys and valid shapes, or null. */
function parseBody(text: string): { requestId: string; answers: QuizAnswer[] } | null {
  if (text.length === 0 || text.length > MAX_BODY_LENGTH) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "answers" || keys[1] !== "requestId") return null;
  const record = body as Record<string, unknown>;
  const requestId = normaliseTrainingId(record.requestId);
  const answers = normaliseQuizAnswers(record.answers);
  return requestId && answers ? { requestId, answers } : null;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ missionId: string }> }) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return noStore(csrfBlocked);

  const rateLimited = enforceRateLimit({ request, key: "training-quiz-submit", maxRequests: 30, windowMs: 60_000 });
  if (rateLimited) return noStore(rateLimited);

  const auth = await requireAuthenticatedRole(["employee"]);
  if (auth.response) return noStore(auth.response);
  if (!auth.profile) return noStore(safeErrorResponse(401, "Unauthorized."));

  const missionId = normaliseTrainingId((await params).missionId);
  if (!missionId) return noStore(safeForbiddenOrNotFound());

  const text = await request.text().catch(() => "");
  const parsed = parseBody(text);
  if (!parsed) return invalidBody();

  try {
    const outcome = await submitQuizAttempt({ employeeId: auth.profile.id, missionId, requestId: parsed.requestId, answers: parsed.answers });
    const result: QuizSubmissionResult = {
      missionId: outcome.missionId,
      passed: outcome.passed,
      score: outcome.score,
      minimumScore: outcome.minimumScore,
      correctCount: outcome.correctCount,
      questionCount: outcome.questionCount,
      attempt: outcome.attempt,
      replayed: outcome.replayed,
      completionPercentage: outcome.completionPercentage,
      ...(outcome.passed && outcome.feedback ? { feedback: outcome.feedback } : {}),
    };
    return noStore(NextResponse.json({ success: true, result }, { status: 200 }));
  } catch (error) {
    if (error instanceof TrainingSubmissionError) {
      const { status, body } = trainingSubmissionErrorResponseBody(error);
      return noStore(NextResponse.json(body, { status }));
    }
    reportUnexpectedApiError(error, "training_quiz_submit");
    return noStore(safeErrorResponse(500, "Your answers could not be saved."));
  }
}
