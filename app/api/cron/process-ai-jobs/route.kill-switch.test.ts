import { afterEach, describe, expect, it, jest } from "@jest/globals";

/**
 * Phase 8 Stage S1: the AI worker cron route with the switch off. The real worker runs (no claim,
 * no provider, no database access); only the cron lock and secret check are stubbed.
 */

const mockReportCronJobFailure = jest.fn();
const mockRpc = jest.fn();
const mockFrom = jest.fn();

jest.mock("@/services/automation/scheduler.service", () => ({
  requireCronSecret: jest.fn(),
  isCronAuthError: () => false,
  executeCronJob: (_name: string, task: () => Promise<unknown>) => task(),
  reportCronJobFailure: (...args: unknown[]) => mockReportCronJobFailure(...args),
}));
jest.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { rpc: (...a: unknown[]) => mockRpc(...a), from: (...a: unknown[]) => mockFrom(...a) } }));

import { POST } from "./route";

const ORIGINAL = process.env.AI_GENERATION_ENABLED;
afterEach(() => {
  process.env.AI_GENERATION_ENABLED = ORIGINAL;
});

describe("process-ai-jobs cron route with AI generation disabled", () => {
  it("returns 200 with a skipped result, claims nothing and reports no failure", async () => {
    delete process.env.AI_GENERATION_ENABLED;

    const response = await POST(new Request("https://example.com/api/cron/process-ai-jobs", { method: "POST", headers: { authorization: "Bearer x" } }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: expect.objectContaining({ claimed: 0, skipped: "ai_generation_disabled" }) });
    expect(mockRpc).not.toHaveBeenCalled();
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockReportCronJobFailure).not.toHaveBeenCalled();
  });
});
