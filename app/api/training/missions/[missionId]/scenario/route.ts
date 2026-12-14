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
  normaliseScenarioResponses,
  normaliseTrainingId,
  submitScenarioResponses,
  trainingSubmissionErrorResponseBody,
  type ScenarioResponse,
} from "@/services/employee/training-submission.service";
import type { ScenarioSubmissionResult } from "@/types/employee-training";

/**
 * Employee Integration Phase 5: POST /api/training/missions/[missionId]/scenario.
 *
 * The signed-in employee's one submission for their own scenario mission, through the migration 046/048
 * function submit_scenario_responses (ownership, company, participation, publication, activity type, the
 * exact active scenario set, option range, completion whatever the correctness, XP once, idempotency per
 * request ID and payload).
 *
 * The body is exactly { requestId, responses: [{ scenarioId, selectedOptionIndex }] }. The employee comes
 * only from the verified profile; no correctness, XP, status, employee or company is accepted. No mission
 * is pre-read here. The response carries the per-scenario feedback, but no XP figure and no overall
 * count or score (owner decisions D2, D3). Every response is no-store with fixed error messages.
 */

const MAX_BODY_LENGTH = 16 * 1024;

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function invalidBody() {
  return noStore(
    NextResponse.json(
      { success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId and responses." },
      { status: 400 },
    ),
  );
}

/** { requestId, responses } from a body with exactly those two keys and valid shapes, or null. */
function parseBody(text: string): { requestId: string; responses: ScenarioResponse[] } | null {
  if (text.length === 0 || text.length > MAX_BODY_LENGTH) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "requestId" || keys[1] !== "responses") return null;
  const record = body as Record<string, unknown>;
  const requestId = normaliseTrainingId(record.requestId);
  const responses = normaliseScenarioResponses(record.responses);
  return requestId && responses ? { requestId, responses } : null;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ missionId: string }> }) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return noStore(csrfBlocked);

  const rateLimited = enforceRateLimit({ request, key: "training-scenario-submit", maxRequests: 30, windowMs: 60_000 });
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
    const outcome = await submitScenarioResponses({
      employeeId: auth.profile.id,
      missionId,
      requestId: parsed.requestId,
      responses: parsed.responses,
    });
    const result: ScenarioSubmissionResult = {
      missionId: outcome.missionId,
      attempt: outcome.attempt,
      replayed: outcome.replayed,
      completionPercentage: outcome.completionPercentage,
      feedback: outcome.feedback,
    };
    return noStore(NextResponse.json({ success: true, result }, { status: 200 }));
  } catch (error) {
    if (error instanceof TrainingSubmissionError) {
      const { status, body } = trainingSubmissionErrorResponseBody(error);
      return noStore(NextResponse.json(body, { status }));
    }
    reportUnexpectedApiError(error, "training_scenario_submit");
    return noStore(safeErrorResponse(500, "Your responses could not be saved."));
  }
}
