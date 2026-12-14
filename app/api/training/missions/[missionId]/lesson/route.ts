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
  completeLessonMission,
  normaliseTrainingId,
  trainingSubmissionErrorResponseBody,
} from "@/services/employee/training-submission.service";

/**
 * Employee Integration Phase 3: POST /api/training/missions/[missionId]/lesson.
 *
 * Marks the signed-in employee's own lesson mission complete through the migration 046/048 function
 * complete_lesson_mission, which re-verifies ownership, company, participation, publication, activity
 * type and content under row locks, awards the fixed XP once and is idempotent per request ID.
 *
 * The body is exactly { "requestId": "<uuid>" }. The employee comes only from the verified profile;
 * nothing else is accepted from the client. No mission is pre-read here. Every response is
 * Cache-Control: no-store, and every error carries a fixed message.
 */

const MAX_BODY_LENGTH = 1024;

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function invalidBody() {
  return noStore(
    NextResponse.json(
      { success: false, outcome: "invalid_request", error: "The request must contain only a valid requestId." },
      { status: 400 },
    ),
  );
}

/** The request ID from a body that is exactly { requestId: uuid }, or null. */
function parseRequestId(text: string): string | null {
  if (text.length === 0 || text.length > MAX_BODY_LENGTH) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "requestId") return null;
  return normaliseTrainingId((body as Record<string, unknown>).requestId);
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ missionId: string }> }) {
  const csrfBlocked = enforceSameOriginForMutations(request);
  if (csrfBlocked) return noStore(csrfBlocked);

  const rateLimited = enforceRateLimit({ request, key: "training-lesson-complete", maxRequests: 30, windowMs: 60_000 });
  if (rateLimited) return noStore(rateLimited);

  const auth = await requireAuthenticatedRole(["employee"]);
  if (auth.response) return noStore(auth.response);
  if (!auth.profile) return noStore(safeErrorResponse(401, "Unauthorized."));

  const missionId = normaliseTrainingId((await params).missionId);
  if (!missionId) return noStore(safeForbiddenOrNotFound());

  const text = await request.text().catch(() => "");
  const requestId = parseRequestId(text);
  if (!requestId) return invalidBody();

  try {
    const outcome = await completeLessonMission({ employeeId: auth.profile.id, missionId, requestId });
    return noStore(
      NextResponse.json(
        {
          success: true,
          result: {
            missionId: outcome.missionId,
            alreadyCompleted: outcome.alreadyCompleted,
            replayed: outcome.replayed,
            completionPercentage: outcome.completionPercentage,
          },
        },
        { status: 200 },
      ),
    );
  } catch (error) {
    if (error instanceof TrainingSubmissionError) {
      const { status, body } = trainingSubmissionErrorResponseBody(error);
      return noStore(NextResponse.json(body, { status }));
    }
    reportUnexpectedApiError(error, "training_lesson_complete");
    return noStore(safeErrorResponse(500, "Your progress could not be saved."));
  }
}
