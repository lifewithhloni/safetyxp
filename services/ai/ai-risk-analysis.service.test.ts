import { describe, expect, it, jest, beforeEach } from "@jest/globals";

jest.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

// Phase 8 Stage 1: the risk report must never create an AI provider. The factory is mocked only to
// prove that it is not called.
jest.mock("@/services/ai/ai-provider-factory", () => ({
  getAIProvider: jest.fn(),
}));

import { supabaseAdmin } from "@/lib/supabase/admin";
import { getAIProvider } from "@/services/ai/ai-provider-factory";
import { calculateRiskScore, determineRiskLevel } from "@/services/risk-analysis.service";
import { getAiEnrichedRiskReport } from "./ai-risk-analysis.service";

const mockHighRiskParticipant = {
  employee_id: "emp-001",
  progress: 15,
  status: "in_progress",
  campaigns: { id: "camp-001", company_id: "co-001", name: "Fire Safety", learning_deadline: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) },
  profiles: { id: "emp-001", first_name: "Jane", last_name: "Doe", email: "jane@example.com" },
};

const mockLowRiskParticipant = {
  employee_id: "emp-002",
  progress: 90,
  status: "in_progress",
  campaigns: { id: "camp-001", company_id: "co-001", name: "Fire Safety", learning_deadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) },
  profiles: { id: "emp-002", first_name: "Bob", last_name: "Smith", email: "bob@example.com" },
};

type DbRow = { data: unknown; error: null } | { data: null; error: { message: string } };

function makeDbChain(rows: unknown[]) {
  return {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    neq: jest.fn<() => Promise<DbRow>>().mockResolvedValue({ data: rows as unknown, error: null }),
  };
}

describe("getAiEnrichedRiskReport", () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it("returns results sorted by risk score descending", async () => {
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(makeDbChain([mockLowRiskParticipant, mockHighRiskParticipant]));

    const results = await getAiEnrichedRiskReport("co-001");

    expect(results.length).toBe(2);
    expect(results[0].riskScore).toBeGreaterThanOrEqual(results[1].riskScore);
    expect(results[0].employeeId).toBe("emp-001");
  });

  it("never creates an AI provider, even for HIGH/CRITICAL employees", async () => {
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(makeDbChain([mockHighRiskParticipant, mockLowRiskParticipant]));

    const results = await getAiEnrichedRiskReport("co-001");

    expect(results.some((r) => r.riskLevel === "HIGH" || r.riskLevel === "CRITICAL")).toBe(true);
    expect(getAIProvider).not.toHaveBeenCalled();
  });

  it("returns no AI insight for any employee", async () => {
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(makeDbChain([mockHighRiskParticipant, mockLowRiskParticipant]));

    const results = await getAiEnrichedRiskReport("co-001");

    for (const result of results) expect(result).not.toHaveProperty("aiInsight");
  });

  it("keeps the deterministic risk score and level", async () => {
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(makeDbChain([mockHighRiskParticipant]));

    const [result] = await getAiEnrichedRiskReport("co-001");

    expect(result.riskLevel).toBe(determineRiskLevel(result.riskScore));
    expect(result.riskScore).toBe(calculateRiskScore({
      employeeId: "emp-001",
      employeeName: "Jane Doe",
      campaignName: "Fire Safety",
      currentProgress: 15,
      status: "in_progress",
      lastActivity: "unknown",
      timeRemaining: `${result.daysRemaining} days`,
      lessonsCompleted: 0,
      totalLessons: 0,
      daysRemaining: result.daysRemaining,
      missedMissions: 0,
      completionVelocity: result.daysRemaining > 0 ? Math.round(15 / Math.max(1, 30 - result.daysRemaining)) : 0,
      requiredDailyLearning: result.daysRemaining > 0 ? Math.round(85 / result.daysRemaining) : 100,
    }));
  });

  it("throws when database query fails", async () => {
    const errNeqFn = jest.fn<() => Promise<DbRow>>().mockResolvedValue({ data: null, error: { message: "DB error" } });
    const errChain = {
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      neq: errNeqFn,
    };
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(errChain);

    await expect(getAiEnrichedRiskReport("co-001")).rejects.toThrow("Failed to fetch campaign participants");
  });

  it("skips rows missing campaign or profile data", async () => {
    const incomplete = { ...mockHighRiskParticipant, campaigns: null };
    (supabaseAdmin.from as ReturnType<typeof jest.fn>).mockReturnValue(makeDbChain([incomplete]));

    const results = await getAiEnrichedRiskReport("co-001");
    expect(results.length).toBe(0);
  });
});
