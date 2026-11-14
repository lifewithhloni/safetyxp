// Characterises the unchanged regenerate route after the review service moved to the
// transactional function, so regeneration keeps its existing contract.
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { NextRequest } from "next/server";
import {
  enforceRateLimit,
  enforceSameOriginForMutations,
  requireAuthenticatedRole,
} from "@/lib/security/api-security";
import {
  AiReviewError,
  approveGeneratedContent,
  publishGeneratedContent,
  regenerateGeneratedContent,
  rejectGeneratedContent,
} from "@/services/ai/ai-review.service";
import { POST } from "./route";

jest.mock("@/lib/security/api-security", () => {
  const actual = jest.requireActual("@/lib/security/api-security") as Record<string, unknown>;
  return {
    ...actual,
    enforceRateLimit: jest.fn(() => null),
    enforceSameOriginForMutations: jest.fn(() => null),
    requireAuthenticatedRole: jest.fn(),
  };
});

jest.mock("@/lib/security/sentry-server", () => ({
  reportServerError: jest.fn(),
}));

jest.mock("@/services/ai/ai-review.service", () => {
  const actual = jest.requireActual("@/services/ai/ai-review.service") as Record<string, unknown>;
  return {
    ...actual,
    approveGeneratedContent: jest.fn(),
    rejectGeneratedContent: jest.fn(),
    publishGeneratedContent: jest.fn(),
    regenerateGeneratedContent: jest.fn(),
  };
});

const CONTENT_ID = "a3a20000-0000-4000-8000-000000000101";
const ADMIN_PROFILE = { id: "a3a20000-0000-4000-8000-0000000000a1", company_id: "a3a20000-0000-4000-8000-00000000c0a1", role: "admin" };

const regenerateMock = regenerateGeneratedContent as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const authMock = requireAuthenticatedRole as unknown as jest.Mock<() => Promise<unknown>>;
const sameOriginMock = enforceSameOriginForMutations as unknown as jest.Mock<() => Response | null>;
const rateLimitMock = enforceRateLimit as unknown as jest.Mock<(...args: unknown[]) => Response | null>;

function call(body: unknown = {}) {
  const request = new NextRequest(`https://example.com/api/ai/content/${CONTENT_ID}/regenerate`, {
    method: "POST",
    headers: { origin: "https://example.com", host: "example.com", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ contentId: CONTENT_ID }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  authMock.mockResolvedValue({ profile: ADMIN_PROFILE, response: null });
  sameOriginMock.mockReturnValue(null);
  rateLimitMock.mockReturnValue(null);
});

describe("regenerate route (unchanged)", () => {
  it("regenerates through the existing service function and returns its result", async () => {
    const result = { id: "a3a20000-0000-4000-8000-000000000201", status: "UNDER_REVIEW", content_type: "lessons", content: { version: 2 } };
    regenerateMock.mockResolvedValueOnce(result);

    const response = await call({ ignored: true });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, result });
    expect(regenerateMock.mock.calls).toEqual([[CONTENT_ID]]);
  });

  it("never calls the review, approval or publication functions", async () => {
    regenerateMock.mockResolvedValueOnce({ id: "x", status: "UNDER_REVIEW" });

    await call();

    expect(approveGeneratedContent).not.toHaveBeenCalled();
    expect(rejectGeneratedContent).not.toHaveBeenCalled();
    expect(publishGeneratedContent).not.toHaveBeenCalled();
  });

  it("still maps the service's forbidden error to 403", async () => {
    regenerateMock.mockRejectedValueOnce(new AiReviewError("forbidden"));

    const response = await call();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Forbidden." });
  });

  const genericFailureCodes: Array<["not_found" | "lookup_failed"]> = [["not_found"], ["lookup_failed"]];

  it.each(genericFailureCodes)("keeps the existing generic 400 for %s", async (code) => {
    regenerateMock.mockRejectedValueOnce(new AiReviewError(code));

    const response = await call();

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Regeneration failed." });
  });

  it("keeps the auth guard, same-origin check and rate limit", async () => {
    authMock.mockResolvedValueOnce({ profile: null, response: Response.json({ error: "Forbidden." }, { status: 403 }) });
    expect((await call()).status).toBe(403);

    sameOriginMock.mockReturnValueOnce(Response.json({ error: "Forbidden." }, { status: 403 }));
    expect((await call()).status).toBe(403);

    rateLimitMock.mockReturnValueOnce(Response.json({ error: "Too many requests." }, { status: 429 }));
    expect((await call()).status).toBe(429);
    expect(rateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ key: "ai-content-regenerate", maxRequests: 10, windowMs: 60_000 }));

    expect(regenerateMock).not.toHaveBeenCalled();
  });
});
