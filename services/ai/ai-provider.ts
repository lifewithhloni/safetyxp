import type {
  PolicySummary,
  LearningModule,
  QuizQuestion,
  ScenarioChallenge,
  FlashcardItem,
  KeyRule,
  AiProviderResponse,
  PolicyDocumentMetadata,
  PolicyAnalysis,
} from "@/types/ai-content";
import type { ContentGroundingResult } from "@/services/ai/ai-schemas";

export interface EmployeeRiskContext {
  employeeName: string;
  campaignName: string;
  currentProgress: number;
  daysRemaining: number;
  missedMissions: number;
  completionVelocity: number;
  riskScore: number;
  riskLevel: string;
}

export interface RiskInsight {
  narrative: string;
  topRecommendation: string;
  urgencyReason: string;
  confidence: number;
}

/** Wall-clock budget for the provider requests of one job attempt. */
export interface AiRequestBudget {
  /** Epoch ms after which no provider request may still be running. */
  deadline: number;
  now: () => number;
}

export interface AIProvider {
  /** Optional: bound every subsequent request (timeout, SDK retries, abort) by the job's deadline. */
  setRequestBudget?(budget: AiRequestBudget): void;
  analyzePolicy(document: PolicyDocumentMetadata, text: string): Promise<AiProviderResponse<PolicyAnalysis>>;
  generateSummary(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<PolicySummary>>;
  generateLearningObjectives(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<string[]>>;
  generateLessons(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<LearningModule[]>>;
  generateQuiz(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<QuizQuestion[]>>;
  generateScenarios(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<ScenarioChallenge[]>>;
  generateFlashcards(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<FlashcardItem[]>>;
  generateKeyRules(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<KeyRule[]>>;
  validateContentGrounding(document: PolicyDocumentMetadata, text: string, generatedPayload: unknown): Promise<AiProviderResponse<ContentGroundingResult>>;
  generateRiskInsight(context: EmployeeRiskContext): Promise<AiProviderResponse<RiskInsight>>;
}

/**
 * The learning objectives of a policy are the ones its analysis generated. Shared by every provider, so
 * the mock and OpenAI behave the same: blank and repeated entries are dropped, and when nothing usable
 * remains the step fails as unusable content. There is no generic substitute.
 */
export function learningObjectivesFromAnalysis(analysis: PolicyAnalysis): AiProviderResponse<string[]> {
  const objectives = [...new Set((analysis.learningObjectives ?? []).map((item) => item.trim()).filter((item) => item.length > 0))];
  if (objectives.length > 0) return { success: true, data: objectives };
  return {
    success: false,
    data: [],
    errors: ["The policy analysis returned no usable learning objectives."],
    failureKind: "content",
    failureCode: "schema_validation_failed",
  };
}

export type AIProviderConfig = {
  provider: "mock" | "openai";
  apiKey?: string;
  model?: string;
};

export type { AiProviderResponse };
