import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import type { AIProvider, AiRequestBudget, EmployeeRiskContext, RiskInsight } from "@/services/ai/ai-provider";
import {
  AiProviderBudgetError,
  AiProviderOutputError,
  AiProviderOutputLimitError,
  classifyProviderError,
  failureCodeFromError,
  markRequestSentWithoutUsage,
  usageFromError,
} from "@/services/ai/ai-provider-errors";
import type {
  AiProviderOutputFailureCode,
  AiProviderResponse,
  AiProviderUsage,
  FlashcardItem,
  KeyRule,
  LearningModule,
  PolicyAnalysis,
  PolicyDocumentMetadata,
  PolicySummary,
  QuizQuestion,
  ScenarioChallenge,
} from "@/types/ai-content";
import {
  aiGeneratedPayloadSchema,
  policyAnalysisProviderOutputSchema,
  summaryProviderOutputSchema,
  lessonListProviderOutputSchema,
  quizListProviderOutputSchema,
  scenarioListProviderOutputSchema,
  flashcardListProviderOutputSchema,
  keyRuleListProviderOutputSchema,
  lessonListReceivedOutputSchema,
  quizListReceivedOutputSchema,
  scenarioListReceivedOutputSchema,
  flashcardListReceivedOutputSchema,
  keyRuleListReceivedOutputSchema,
  contentGroundingResultSchema,
  riskInsightSchema,
  type ContentGroundingResult,
} from "@/services/ai/ai-schemas";
import { buildPolicyAnalysisPrompt } from "@/services/ai/prompts/policy-analysis.prompt";
import { buildSummaryPrompt } from "@/services/ai/prompts/summary.prompt";
import { buildLessonPrompt } from "@/services/ai/prompts/lesson.prompt";
import { buildQuizPrompt } from "@/services/ai/prompts/quiz.prompt";
import { buildScenarioPrompt } from "@/services/ai/prompts/scenario.prompt";
import { buildFlashcardPrompt } from "@/services/ai/prompts/flashcard.prompt";
import { buildKeyRulePrompt } from "@/services/ai/prompts/key-rule.prompt";
import { buildGroundingPrompt } from "@/services/ai/prompts/grounding.prompt";
import { buildRiskInsightPrompt } from "@/services/ai/prompts/risk-analysis.prompt";
import type { ProviderPrompt } from "@/services/ai/prompts/untrusted-input";

function safeJsonParse<T>(value: string): T {
  return JSON.parse(value) as T;
}

/**
 * Strict JSON Schema output formats, one per provider call, generated from the
 * Zod schemas in ai-schemas.ts. The model is constrained to `schema` (sent as the
 * strict JSON Schema) and the parsed payload is validated on receipt with
 * `received`: the same schema, plus (Stage 2C) the approved item-count range for
 * the five list generations.
 */
export const PROVIDER_OUTPUT_FORMATS = {
  policyAnalysis: { name: "policy_analysis", schema: policyAnalysisProviderOutputSchema, received: policyAnalysisProviderOutputSchema },
  summary: { name: "policy_summary", schema: summaryProviderOutputSchema, received: summaryProviderOutputSchema },
  lessons: { name: "lesson_list", schema: lessonListProviderOutputSchema, received: lessonListReceivedOutputSchema },
  quizQuestions: { name: "quiz_question_list", schema: quizListProviderOutputSchema, received: quizListReceivedOutputSchema },
  scenarios: { name: "scenario_list", schema: scenarioListProviderOutputSchema, received: scenarioListReceivedOutputSchema },
  flashcards: { name: "flashcard_list", schema: flashcardListProviderOutputSchema, received: flashcardListReceivedOutputSchema },
  keyRules: { name: "key_rule_list", schema: keyRuleListProviderOutputSchema, received: keyRuleListReceivedOutputSchema },
  grounding: { name: "content_grounding_result", schema: contentGroundingResultSchema, received: contentGroundingResultSchema },
  riskInsight: { name: "risk_insight", schema: riskInsightSchema, received: riskInsightSchema },
} as const;

export type ProviderOutputFormat = (typeof PROVIDER_OUTPUT_FORMATS)[keyof typeof PROVIDER_OUTPUT_FORMATS];
export type ProviderOutputFormatName = ProviderOutputFormat["name"];
/** The eight generation formats; each must have an approved output limit. */
export type GenerationOutputFormatName = Exclude<ProviderOutputFormatName, "risk_insight">;

/**
 * Stage 2C: the approved, provisional `max_output_tokens` per generation format (to be reviewed
 * after the separately approved live smoke test). Typed so a generation format cannot be left out.
 * There is no default: a format without an entry (including the dormant risk_insight) is refused.
 */
export const PROVIDER_MAX_OUTPUT_TOKENS: Readonly<Record<GenerationOutputFormatName, number>> = {
  policy_analysis: 2_000,
  policy_summary: 1_500,
  lesson_list: 8_000,
  quiz_question_list: 4_000,
  scenario_list: 4_000,
  flashcard_list: 3_500,
  key_rule_list: 3_500,
  content_grounding_result: 2_500,
};

/** The approved limit for `formatName`; throws (fails closed) when there is none. */
export function maxOutputTokensFor(formatName: string): number {
  const limit = Object.prototype.hasOwnProperty.call(PROVIDER_MAX_OUTPUT_TOKENS, formatName)
    ? (PROVIDER_MAX_OUTPUT_TOKENS as Record<string, number>)[formatName]
    : undefined;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
    throw new AiProviderOutputLimitError(formatName);
  }
  return limit;
}

/** Fixed messages for unusable responses: never the model's output or the API's free text. */
const OUTPUT_FAILURE_MESSAGES: Record<AiProviderOutputFailureCode, string> = {
  max_output_tokens: "OpenAI response was incomplete (max_output_tokens).",
  content_filter: "OpenAI response was incomplete (content_filter).",
  unknown_incomplete_reason: "OpenAI response was incomplete (unknown_incomplete_reason).",
  empty_output: "OpenAI response was empty.",
  invalid_json: "OpenAI response was not valid JSON.",
  schema_validation_failed: "OpenAI response did not match the expected structure.",
};

function incompleteReasonCode(reason: unknown): AiProviderOutputFailureCode {
  return reason === "max_output_tokens" || reason === "content_filter" ? reason : "unknown_incomplete_reason";
}

export function buildStrictTextFormat(format: ProviderOutputFormat) {
  return zodTextFormat(format.schema as z.ZodType, format.name);
}

// Request policy. One job makes up to eight paid requests (analysis, summary,
// lessons, quiz, scenarios, flashcards, key rules, grounding) inside a 240 s job
// budget, so each attempt is capped at 60 s and the SDK may retry a transient
// failure at most once. When a job budget is set, every request is additionally
// bounded by it (see requestOptions); job-level retries are the worker's decision.
export const OPENAI_REQUEST_TIMEOUT_MS = 60_000;
export const OPENAI_MAX_SDK_RETRIES = 1;
/** The SDK honours Retry-After values below 60 s, and that sleep cannot be aborted. */
export const OPENAI_MAX_RETRY_DELAY_MS = 60_000;
/** A request is not started with less budget than this: it would almost certainly be cut off. */
export const OPENAI_MIN_REQUEST_BUDGET_MS = 20_000;
/** Budget needed before the SDK retry is allowed: two full attempts plus the longest retry sleep. */
export const OPENAI_RETRY_BUDGET_MS = OPENAI_REQUEST_TIMEOUT_MS * (OPENAI_MAX_SDK_RETRIES + 1) + OPENAI_MAX_RETRY_DELAY_MS;

type ResponseLike = {
  status?: string | null;
  model?: string | null;
  output_text?: string;
  incomplete_details?: { reason?: string | null } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
    output_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
};

/** A reported token sub-count, only if it is a whole number between 0 and its parent count. */
function subCount(value: unknown, parent: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= parent ? value : null;
}

/** Reads the usage the API returned. Missing or malformed usage is reported as such, never as zero. */
export function usageFromResponse(response: ResponseLike): AiProviderUsage {
  const model = typeof response.model === "string" && response.model ? response.model : null;
  const usage = response.usage;
  if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") {
    return { reported: false, model };
  }
  return {
    reported: true,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: typeof usage.total_tokens === "number" ? usage.total_tokens : null,
    // Stage 2D: only what the response states; a missing or invalid detail is null, not zero.
    cachedInputTokens: subCount(usage.input_tokens_details?.cached_tokens, usage.input_tokens),
    // Stage 2D.2: cache writes, kept apart from cached reads.
    cacheWriteTokens: subCount(usage.input_tokens_details?.cache_write_tokens, usage.input_tokens),
    reasoningTokens: subCount(usage.output_tokens_details?.reasoning_tokens, usage.output_tokens),
    model,
  };
}

export class OpenAIProvider implements AIProvider {
  private readonly client: OpenAI;
  private readonly model: string;
  private budget: AiRequestBudget | null = null;

  constructor(
    apiKey = process.env.OPENAI_API_KEY,
    model = process.env.OPENAI_MODEL || "gpt-4.1-mini",
    /** Test seam only: lets tests drive the real SDK without network access. */
    options: { fetch?: typeof fetch } = {},
  ) {
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is not configured.");
    }

    this.client = new OpenAI({
      apiKey,
      timeout: OPENAI_REQUEST_TIMEOUT_MS,
      maxRetries: OPENAI_MAX_SDK_RETRIES,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.model = model;
  }

  setRequestBudget(budget: AiRequestBudget) {
    this.budget = budget;
  }

  /**
   * Per-request limits derived from the job budget: never start a request that
   * cannot finish, never let timeouts plus an SDK retry run past the deadline,
   * and abort whatever is still running when the deadline passes.
   */
  private requestOptions() {
    if (!this.budget) return {};
    const remainingMs = this.budget.deadline - this.budget.now();
    if (remainingMs < OPENAI_MIN_REQUEST_BUDGET_MS) {
      throw new AiProviderBudgetError(remainingMs);
    }
    return {
      timeout: Math.min(OPENAI_REQUEST_TIMEOUT_MS, remainingMs),
      maxRetries: remainingMs >= OPENAI_RETRY_BUDGET_MS ? OPENAI_MAX_SDK_RETRIES : 0,
      signal: AbortSignal.timeout(remainingMs),
    };
  }

  /**
   * Sends one strict-schema request and validates the reply on receipt (`format.received`). Once a
   * response has arrived its usage is kept, including when the content turns out to be unusable,
   * because that request was still billed. An unusable response fails with a fixed reason code.
   */
  private async requestJson<F extends ProviderOutputFormat>(prompt: ProviderPrompt | string, format: F): Promise<{ payload: z.infer<F["schema"]>; usage: AiProviderUsage }> {
    // Stage 2C: resolved before anything is sent; a format without an approved limit is refused.
    const maxOutputTokens = maxOutputTokensFor(format.name);
    const textFormat = buildStrictTextFormat(format);
    // Stage 2B: the eight generation calls send trusted `instructions` separately from the untrusted
    // role-based `input` (see prompts/untrusted-input.ts). Only the dormant risk-insight method,
    // which has no caller, still passes a plain string as `input`.
    const promptFields = typeof prompt === "string"
      ? { input: prompt }
      : { instructions: prompt.instructions, input: prompt.input };
    // Resolved before the request: a budget refusal here means nothing was sent (Stage 2D.2).
    const requestOptions = this.requestOptions();
    const response = (await this.client.responses.create({
      model: this.model,
      ...promptFields,
      text: {
        format: {
          type: "json_schema",
          name: textFormat.name,
          schema: textFormat.schema,
          strict: true,
        },
      },
      // Stage 2C: the format's approved output limit, after the prompt fields (not overridable).
      max_output_tokens: maxOutputTokens,
      // Stage 2A: never ask OpenAI to keep the response (policy text in, generated content out) for
      // later retrieval. A literal on the one shared request body, written after the prompt fields
      // so nothing can override it, and requestOptions() only supplies timeout, maxRetries and signal.
      store: false,
    }, requestOptions).catch((error: unknown) => {
      // Stage 2D.2: the request was sent (or may have been) but returned no usage: record that, so
      // the attempt can never look completely reported. Nothing about the amount billed is known.
      markRequestSentWithoutUsage(error, this.model);
      throw error;
    })) as ResponseLike;

    const usage = usageFromResponse(response);
    const unusable = (code: AiProviderOutputFailureCode, cause?: unknown) =>
      new AiProviderOutputError(OUTPUT_FAILURE_MESSAGES[code], usage, cause === undefined ? undefined : { cause }, code);

    // An incomplete response (e.g. the output limit was reached) is never parsed, even if its
    // partial text happens to be valid JSON.
    if (response.status === "incomplete") {
      throw unusable(incompleteReasonCode(response.incomplete_details?.reason));
    }
    const outputText = response.output_text;
    if (!outputText) {
      throw unusable("empty_output");
    }
    let parsed: unknown;
    try {
      parsed = safeJsonParse<unknown>(outputText);
    } catch (error) {
      throw unusable("invalid_json", error);
    }
    const result = format.received.safeParse(parsed);
    if (!result.success) {
      throw unusable("schema_validation_failed", result.error);
    }
    return { payload: result.data as z.infer<F["schema"]>, usage };
  }

  /** A failed step: never throws, and says whether retrying could help and what the call cost. */
  private failed<T>(error: unknown, data: T, fallbackMessage: string): AiProviderResponse<T> {
    const usage = usageFromError(error);
    const failureCode = failureCodeFromError(error);
    return {
      success: false,
      data,
      errors: [error instanceof Error ? error.message : fallbackMessage],
      failureKind: classifyProviderError(error),
      ...(failureCode ? { failureCode } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  async analyzePolicy(document: PolicyDocumentMetadata, text: string): Promise<AiProviderResponse<PolicyAnalysis>> {
    try {
      const { payload, usage } = await this.requestJson(buildPolicyAnalysisPrompt(document.name, text), PROVIDER_OUTPUT_FORMATS.policyAnalysis);
      const parsed = policyAnalysisProviderOutputSchema.parse(payload);

      return {
        success: true,
        usage,
        data: {
          documentId: document.id,
          pagesAnalyzed: document.pages,
          topics: parsed.topics,
          estimatedReadingTimeMinutes: Math.max(5, Math.ceil(text.split(/\s+/).length / 220)),
          majorSections: parsed.sections,
          potentialAmbiguities: parsed.ambiguities,
          potentialSafetySensitiveStatements: parsed.importantWarnings,
          status: "AI_GENERATED",
        },
      };
    } catch (error) {
      return this.failed(error, {
        documentId: document.id,
        pagesAnalyzed: 0,
        topics: [],
        estimatedReadingTimeMinutes: 0,
        majorSections: [],
        potentialAmbiguities: [],
        potentialSafetySensitiveStatements: [],
        status: "DRAFT",
      }, "Policy analysis failed.");
    }
  }

  async generateSummary(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<PolicySummary>> {
    try {
      const { payload, usage } = await this.requestJson(buildSummaryPrompt(document.name, text), PROVIDER_OUTPUT_FORMATS.summary);
      const parsed = summaryProviderOutputSchema.parse(payload);
      return {
        success: true,
        usage,
        data: {
          id: `summary-${document.id}`,
          sourceDocumentId: document.id,
          title: `${document.name} summary`,
          summary: parsed.shortSummary,
          keyPoints: parsed.keyTakeaways,
          warnings: parsed.importantWarnings,
          status: "AI_GENERATED",
        },
      };
    } catch (error) {
      return this.failed(error, {} as PolicySummary, "Summary generation failed.");
    }
  }

  async generateLearningObjectives(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, _text: string): Promise<AiProviderResponse<string[]>> {
    return {
      success: true,
      data: analysis.topics.map((topic) => `Apply ${topic.toLowerCase()} requirements according to policy guidance.`),
    };
  }

  async generateLessons(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<LearningModule[]>> {
    try {
      const { payload, usage } = await this.requestJson(buildLessonPrompt(document.name, text, document.id), PROVIDER_OUTPUT_FORMATS.lessons);
      const parsed = lessonListProviderOutputSchema.parse(payload).lessons;
      return {
        success: true,
        usage,
        data: parsed.map((lesson) => ({
          id: lesson.id,
          title: lesson.title,
          description: lesson.description,
          content: lesson.content,
          estimatedMinutes: lesson.estimatedMinutes,
          objectives: lesson.learningObjectives,
          order: lesson.order,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: lesson.sourceReferences[0].sourceSection,
          sourceExcerpt: lesson.sourceReferences[0].sourceExcerpt,
        })),
      };
    } catch (error) {
      return this.failed(error, [], "Lesson generation failed.");
    }
  }

  async generateQuiz(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<QuizQuestion[]>> {
    try {
      const { payload, usage } = await this.requestJson(buildQuizPrompt(document.name, text, document.id), PROVIDER_OUTPUT_FORMATS.quizQuestions);
      const parsed = quizListProviderOutputSchema.parse(payload).quizQuestions;

      return {
        success: true,
        usage,
        data: parsed.map((question) => ({
          id: question.id,
          question: question.question,
          options: question.options,
          correctAnswer: question.correctAnswer,
          explanation: question.explanation,
          difficulty: question.difficulty,
          xpReward: question.xpReward,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: question.sourceReference.sourceSection,
          sourceExcerpt: question.sourceReference.sourceExcerpt,
        })),
      };
    } catch (error) {
      return this.failed(error, [], "Quiz generation failed.");
    }
  }

  async generateScenarios(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<ScenarioChallenge[]>> {
    try {
      const { payload, usage } = await this.requestJson(buildScenarioPrompt(document.name, text, document.id), PROVIDER_OUTPUT_FORMATS.scenarios);
      const parsed = scenarioListProviderOutputSchema.parse(payload).scenarios;
      return {
        success: true,
        usage,
        data: parsed.map((scenario) => ({
          id: scenario.id,
          title: scenario.title,
          situation: scenario.situation,
          options: scenario.options,
          correctResponse: scenario.correctResponse,
          explanation: scenario.explanation,
          learningObjective: scenario.learningObjective,
          xpReward: scenario.xpReward,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: scenario.sourceReference.sourceSection,
          sourceExcerpt: scenario.sourceReference.sourceExcerpt,
        })),
      };
    } catch (error) {
      return this.failed(error, [], "Scenario generation failed.");
    }
  }

  async generateFlashcards(document: PolicyDocumentMetadata, analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<FlashcardItem[]>> {
    try {
      const { payload, usage } = await this.requestJson(buildFlashcardPrompt(document.name, text, document.id), PROVIDER_OUTPUT_FORMATS.flashcards);
      const parsed = flashcardListProviderOutputSchema.parse(payload).flashcards;
      return {
        success: true,
        usage,
        data: parsed.map((card) => ({
          id: card.id,
          front: card.front,
          back: card.back,
          category: card.category,
          difficulty: card.difficulty,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: card.sourceReference.sourceSection,
          sourceExcerpt: card.sourceReference.sourceExcerpt,
        })),
      };
    } catch (error) {
      return this.failed(error, [], "Flashcard generation failed.");
    }
  }

  async generateKeyRules(document: PolicyDocumentMetadata, _analysis: PolicyAnalysis, text: string): Promise<AiProviderResponse<KeyRule[]>> {
    // The rule is the model's own wording; the excerpt is the separate verbatim
    // evidence it returned for it. The excerpt is never derived from the rule,
    // and there is no fallback rule: a failed call fails the step.
    try {
      const { payload, usage } = await this.requestJson(buildKeyRulePrompt(document.name, text, document.id), PROVIDER_OUTPUT_FORMATS.keyRules);
      const parsed = keyRuleListProviderOutputSchema.parse(payload).keyRules;
      return {
        success: true,
        usage,
        data: parsed.map((item) => ({
          id: item.id,
          rule: item.rule,
          category: item.category,
          status: "AI_GENERATED",
          sourceDocumentId: document.id,
          sourceSection: item.sourceReference.sourceSection,
          sourceExcerpt: item.sourceReference.sourceExcerpt,
        })),
      };
    } catch (error) {
      return this.failed(error, [], "Key rule generation failed.");
    }
  }

  async validateContentGrounding(document: PolicyDocumentMetadata, text: string, generatedPayload: unknown): Promise<AiProviderResponse<ContentGroundingResult>> {
    try {
      const generation = aiGeneratedPayloadSchema.parse(generatedPayload);
      const { payload, usage } = await this.requestJson(buildGroundingPrompt(document.name, text, JSON.stringify(generation)), PROVIDER_OUTPUT_FORMATS.grounding);
      const parsed = contentGroundingResultSchema.parse(payload);
      return { success: true, data: parsed, usage };
    } catch (error) {
      return this.failed(error, {
        grounded: false,
        confidence: 0,
        issues: [{ message: "Grounding validation failed.", severity: "error" as const }],
        sourceReferences: [],
      }, "Grounding validation failed.");
    }
  }

  async generateRiskInsight(context: EmployeeRiskContext): Promise<AiProviderResponse<RiskInsight>> {
    try {
      const { payload, usage } = await this.requestJson(buildRiskInsightPrompt(context), PROVIDER_OUTPUT_FORMATS.riskInsight);
      const parsed = riskInsightSchema.parse(payload);
      return { success: true, data: parsed, usage };
    } catch (error) {
      return this.failed(error, { narrative: "", topRecommendation: "", urgencyReason: "", confidence: 0 }, "Risk insight generation failed.");
    }
  }
}
