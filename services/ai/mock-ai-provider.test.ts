import { describe, expect, it } from "@jest/globals";
import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import { quizQuestionSchema, scenarioSchema } from "@/services/ai/ai-schemas";

const meta = { id: "doc-1", name: "Policy", type: "pdf" as const, size: 1, uploadedAt: "", pages: 1, source: "test", status: "AI_GENERATED" as const };

describe("MockAIProvider — production schema compliance", () => {
  it("returns quiz XP rewards accepted by quizQuestionSchema", async () => {
    const provider = new MockAIProvider();
    const analysis = (await provider.analyzePolicy(meta, "text")).data;
    const quiz = (await provider.generateQuiz(meta, analysis, "text")).data;

    expect(quiz.length).toBeGreaterThan(0);
    for (const item of quiz) {
      expect(quizQuestionSchema.shape.xpReward.safeParse(item.xpReward).success).toBe(true);
    }
  });

  it("returns scenario XP rewards accepted by scenarioSchema", async () => {
    const provider = new MockAIProvider();
    const analysis = (await provider.analyzePolicy(meta, "text")).data;
    const scenarios = (await provider.generateScenarios(meta, analysis, "text")).data;

    for (const item of scenarios) {
      expect(scenarioSchema.shape.xpReward.safeParse(item.xpReward).success).toBe(true);
    }
  });
});
