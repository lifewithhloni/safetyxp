import type { ProviderOutputDiagnostics } from "@/services/ai/provider-output-diagnostics";
import type { ProviderFailureDiagnostics } from "@/services/ai/provider-failure-diagnostics";

export type ContentStatus = "DRAFT" | "QUEUED" | "ANALYZING" | "GENERATING" | "VALIDATING" | "AI_GENERATED" | "NEEDS_REVIEW" | "UNDER_REVIEW" | "READY_FOR_REVIEW" | "APPROVED" | "REJECTED" | "FAILED" | "PUBLISHED";

export interface PolicyDocumentMetadata {
  id: string;
  name: string;
  type: "pdf" | "docx" | "pptx";
  size: number;
  uploadedAt: string;
  pages: number;
  source: string;
  status: ContentStatus;
}

export interface PolicyAnalysis {
  documentId: string;
  pagesAnalyzed: number;
  topics: string[];
  estimatedReadingTimeMinutes: number;
  majorSections: string[];
  sentiment?: string;
  potentialAmbiguities: string[];
  potentialSafetySensitiveStatements: string[];
  /** The learning objectives the provider generated for this policy. */
  learningObjectives?: string[];
  /** Workplace hazards identified in the policy; separate from its warnings. */
  hazards?: string[];
  status: ContentStatus;
}

export interface PolicySummary {
  id: string;
  sourceDocumentId: string;
  title: string;
  summary: string;
  keyPoints: string[];
  warnings: string[];
  status: ContentStatus;
  sourceSection?: string;
}

export interface LearningObjective {
  id: string;
  text: string;
  sourceDocumentId: string;
  sourceSection?: string;
  status: ContentStatus;
}

export interface LearningModule {
  id: string;
  title: string;
  /** Short generated summary of the lesson. */
  description: string;
  /** Full generated lesson body. Required by the AI job pipeline; never derived from `description`. */
  content?: string;
  /** Short illustrations of the lesson in everyday work. */
  workplaceExamples?: string[];
  keyTakeaways?: string[];
  estimatedMinutes: number;
  objectives: string[];
  order: number;
  status: ContentStatus;
  sourceDocumentId: string;
  sourceSection?: string;
  sourceExcerpt?: string;
}

export interface QuizQuestion {
  id: string;
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
  difficulty: "Easy" | "Medium" | "Hard";
  xpReward: number;
  status: ContentStatus;
  sourceDocumentId: string;
  sourceSection?: string;
  sourceExcerpt?: string;
}

export interface ScenarioChallenge {
  id: string;
  title: string;
  situation: string;
  options: string[];
  correctResponse: string;
  explanation: string;
  /** What each option could lead to, one entry per option. */
  consequences?: { option: string; consequence: string }[];
  learningObjective: string;
  xpReward: number;
  status: ContentStatus;
  sourceDocumentId: string;
  sourceSection?: string;
  sourceExcerpt?: string;
}

export interface FlashcardItem {
  id: string;
  front: string;
  back: string;
  category: string;
  difficulty: "Easy" | "Medium" | "Hard";
  status: ContentStatus;
  sourceDocumentId: string;
  sourceSection?: string;
  sourceExcerpt?: string;
}

export interface KeyRule {
  id: string;
  rule: string;
  category: string;
  status: ContentStatus;
  sourceDocumentId: string;
  sourceSection?: string;
  sourceExcerpt?: string;
}

export interface GeneratedContentPackage {
  policyDocumentId: string;
  summary: PolicySummary;
  objectives: LearningObjective[];
  lessons: LearningModule[];
  quizQuestions: QuizQuestion[];
  scenarios: ScenarioChallenge[];
  flashcards: FlashcardItem[];
  keyRules: KeyRule[];
  warnings: string[];
  status: ContentStatus;
  createdAt: string;
  updatedAt: string;
}

/** Why a provider call failed; only "transient" justifies another job attempt. See ai-provider-errors.ts. */
export type AiProviderFailureKind = "transient" | "content" | "provider_rejected" | "deadline" | "unknown";

/**
 * Token usage for one provider request that received a response. Absent when no
 * request was made (or none completed). `reported: false` means the provider
 * answered without usage data; no numbers are invented in that case.
 */
export type AiProviderUsage =
  | {
      reported: true;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number | null;
      /**
       * Stage 2D: input tokens served from the provider's prompt cache (part of inputTokens), and
       * output tokens spent on reasoning (part of outputTokens). Null when the response did not
       * report a valid value; never assumed to be zero.
       */
      cachedInputTokens: number | null;
      /**
       * Stage 2D.2: input tokens written to the provider's prompt cache (a different quantity from
       * cached reads). Null when not reported: never taken as proof that no cache writes occurred.
       */
      cacheWriteTokens: number | null;
      reasoningTokens: number | null;
      model: string | null;
    }
  | { reported: false; model: string | null };

export interface AiProviderResponse<T> {
  success: boolean;
  data: T;
  errors?: string[];
  /** Set by providers that classify their failures. Unclassified failures keep the legacy retryable behaviour. */
  failureKind?: AiProviderFailureKind;
  /** A fixed, content-free code for an unusable response (Stage 2C), e.g. "max_output_tokens". */
  failureCode?: AiProviderOutputFailureCode;
  /** Structural diagnostics of an unusable response (counts, codes and booleans only; never output text). */
  outputDiagnostics?: ProviderOutputDiagnostics;
  /** Which kind of failure it was (fixed vocabulary, HTTP status, allowlisted provider error type/code; never text). */
  failureDiagnostics?: ProviderFailureDiagnostics;
  usage?: AiProviderUsage;
}

/** Why a response that arrived could not be used. Fixed values only; never model output. */
export type AiProviderOutputFailureCode =
  | "max_output_tokens"
  | "content_filter"
  | "unknown_incomplete_reason"
  | "empty_output"
  | "invalid_json"
  | "schema_validation_failed";
