import { AsyncLocalStorage } from "node:async_hooks";
import OpenAI from "openai";
import { assertAiGenerationEnabled, isAiGenerationDisabledError, AiGenerationDisabledError } from "@/services/ai/ai-generation-switch";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import { learningObjectivesFromAnalysis, type AIProvider, type AiRequestBudget, type EmployeeRiskContext, type RiskInsight } from "@/services/ai/ai-provider";
import {
  AiProviderBudgetError,
  AiProviderOutputError,
  AiProviderOutputLimitError,
  classifyProviderError,
  failureCodeFromError,
  isBillingExhaustedIndicator,
  markRequestSentWithoutUsage,
  outputDiagnosticsFromError,
  usageFromError,
} from "@/services/ai/ai-provider-errors";
import { buildProviderOutputDiagnostics } from "@/services/ai/provider-output-diagnostics";
import { buildProviderFailureDiagnostics } from "@/services/ai/provider-failure-diagnostics";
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
  groundingProviderOutputSchema,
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
  // PROMPT_VERSION 1.6: issues and references before the verdict, and a required category per issue.
  grounding: { name: "content_grounding_result", schema: groundingProviderOutputSchema, received: groundingProviderOutputSchema },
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
 *
 * PROMPT_VERSION 1.8 correction: flashcard_list and key_rule_list were raised from 3,500 to 6,000
 * after a live flashcard response spent its budget on a commentary-phase message before the final
 * answer and was cut off. They are ceilings, not targets: a complete list needs far less, and nothing
 * asks the model to use the extra room. Every other limit is unchanged.
 */
export const PROVIDER_MAX_OUTPUT_TOKENS: Readonly<Record<GenerationOutputFormatName, number>> = {
  policy_analysis: 2_000,
  policy_summary: 1_500,
  lesson_list: 8_000,
  quiz_question_list: 4_000,
  scenario_list: 4_000,
  flashcard_list: 6_000,
  key_rule_list: 6_000,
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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Which text of a (non-incomplete) response is the answer to parse.
 *
 * The SDK builds `output_text` by joining the text of EVERY message, with no separator (openai 7.4.0,
 * lib/ResponsesParser.js addOutputText). Newer models can label each output message with `phase`:
 * "commentary" (intermediate text) or "final_answer". A response with a commentary message therefore
 * yields commentary and answer run together, which is never valid JSON.
 *
 * - No message carries a phase label: `output_text`, exactly as before (unlabelled responses are unchanged).
 * - Any message carries one: ONLY the single message labelled "final_answer" is used, found by its
 *   label, never by its position. Every other message (commentary, unknown phases, unlabelled) is
 *   ignored: never joined to the answer, parsed, returned or stored. Fails closed when there is no
 *   final answer, more than one, or a final answer that is not itself complete.
 *
 * Returns codes only; the failure messages and diagnostics never contain any of the text.
 */
export type ResponseTextSelection =
  | { readonly kind: "unlabelled"; readonly text: string | undefined }
  | { readonly kind: "final_answer"; readonly text: string; readonly message: Record<string, unknown> }
  | { readonly kind: "rejected"; readonly code: AiProviderOutputFailureCode };

export function selectResponseOutputText(response: { output?: unknown; output_text?: unknown }): ResponseTextSelection {
  const messages = Array.isArray(response.output) ? response.output.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "message") : [];
  const labelled = messages.some((message) => message.phase !== undefined && message.phase !== null);
  if (!labelled) {
    return { kind: "unlabelled", text: typeof response.output_text === "string" ? response.output_text : undefined };
  }
  const finalAnswers = messages.filter((message) => message.phase === "final_answer");
  // No answer to use: only commentary (or other phases) came back.
  if (finalAnswers.length === 0) return { kind: "rejected", code: "empty_output" };
  // Ambiguous: which one is the answer cannot be decided safely.
  if (finalAnswers.length > 1) return { kind: "rejected", code: "schema_validation_failed" };
  const [finalAnswer] = finalAnswers;
  // A final answer that is not itself complete is never parsed (no partial-JSON recovery).
  if (finalAnswer.status !== undefined && finalAnswer.status !== null && finalAnswer.status !== "completed") {
    return { kind: "rejected", code: "unknown_incomplete_reason" };
  }
  // The parts of the one final message, joined as the SDK joins them; refusal parts are not text.
  const text = (Array.isArray(finalAnswer.content) ? finalAnswer.content : [])
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
  return { kind: "final_answer", text, message: finalAnswer };
}

export function buildStrictTextFormat(format: ProviderOutputFormat) {
  return zodTextFormat(format.schema as z.ZodType, format.name);
}

/**
 * JSON Schema keywords removed from the schema SENT to OpenAI: Structured Outputs does not list them
 * among its supported keywords (strings support only `pattern` and `format`). This changes only the
 * outbound request. Every response is still validated against the full Zod schemas (format.received),
 * which keep their non-empty-string checks, so nothing the model returns is accepted more loosely.
 */
const UNSUPPORTED_OUTBOUND_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(["minLength"]);
/** Keywords whose value maps names to subschemas: the names are kept, the subschemas are walked. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set(["properties", "$defs", "definitions", "patternProperties"]);
/** Keywords whose value is data, not a subschema (copied unchanged, never walked). */
const SCHEMA_DATA_KEYWORDS: ReadonlySet<string> = new Set(["enum", "const", "required", "default", "examples"]);

/** A deep copy of `schema` without the unsupported keywords. The input is never modified. */
export function toOutboundJsonSchema<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map((item) => toOutboundJsonSchema(item)) as T;
  if (schema === null || typeof schema !== "object") return schema;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_OUTBOUND_SCHEMA_KEYWORDS.has(key)) continue;
    if (SCHEMA_DATA_KEYWORDS.has(key)) {
      copy[key] = structuredClone(value);
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      copy[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, toOutboundJsonSchema(child)]));
    } else {
      copy[key] = toOutboundJsonSchema(value);
    }
  }
  return copy as T;
}

/**
 * GPT-6 Luna (`gpt-6-luna`) defaults to medium reasoning effort, and reasoning tokens count toward
 * max_output_tokens, so the per-format output limits could be used up by reasoning. Requests for
 * exactly this model therefore set reasoning effort "none" explicitly. Every other model name keeps
 * its previous request unchanged (no reasoning parameter is sent).
 */
export const GPT_6_LUNA_MODEL = "gpt-6-luna";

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
  /** Read only by the structural diagnostics; its shape is not trusted. */
  output?: unknown;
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

/**
 * Phase 8 Stage S2.2D: HTTP sends of ONE logical request (one requestJson call), counted by the
 * guarded fetch. Each requestJson call runs the SDK inside its own context, which stays active
 * through the SDK's retry delays and retried fetches, so concurrent requests never share a count.
 * A send is counted only after the kill switch allowed it, immediately before the real fetch: it may
 * have reached the provider. Used only to tell a request whose retry the switch refused after an
 * earlier send (R6) from one that was refused before anything was sent.
 */
type DispatchContext = { sends: number };
const dispatchContext = new AsyncLocalStorage<DispatchContext>();

/**
 * Stage R7.1: the SDK retries every HTTP 429 once by itself, unless the response carries
 * `x-should-retry: false`, which its retry check obeys before any status rule (openai 7.4.0,
 * client.js shouldRetry). A billing-exhaustion 429 cannot succeed on retry (Stage R7 classifies it as
 * provider_rejected), so only such a CONFIRMED response (status 429 and a JSON error body whose
 * `type` or `code` is a Stage R7 billing indicator) is returned as an identical Response (same status,
 * status text, headers and body text) with that header added. Every other response, including
 * ordinary rate-limit 429s, is returned untouched, so their retry behaviour is unchanged. The body is
 * read from a clone, before the SDK's request timeout is cleared; the error text is never logged.
 */
async function withoutSdkRetryForBillingExhaustion(response: Response): Promise<Response> {
  if (response.status !== 429) return response;
  let text: string;
  let error: { type?: unknown; code?: unknown } | undefined;
  try {
    text = await response.clone().text();
    error = (JSON.parse(text) as { error?: { type?: unknown; code?: unknown } } | null)?.error;
  } catch {
    return response; // unreadable or not JSON: not a confirmed billing response
  }
  if (!error || typeof error !== "object" || !isBillingExhaustedIndicator(error.type, error.code)) return response;
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  // The body is re-created from its decoded text: encoding and length headers would no longer describe it.
  headers.delete("content-encoding");
  headers.delete("content-length");
  await response.body?.cancel().catch(() => undefined);
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

export class OpenAIProvider implements AIProvider {
  private readonly client: OpenAI;
  private readonly model: string;
  private budget: AiRequestBudget | null = null;

  constructor(
    apiKey = process.env.OPENAI_API_KEY,
    // Fallback for direct construction only; the factory always passes the required OPENAI_MODEL.
    model = process.env.OPENAI_MODEL || GPT_6_LUNA_MODEL,
    /** Test seam only: lets tests drive the real SDK without network access. */
    options: { fetch?: typeof fetch } = {},
  ) {
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is not configured.");
    }

    // Phase 8 Stage S1: the SDK sends every HTTP attempt, its own retries included, through this
    // fetch, which refuses while the central AI generation switch is off. Nothing reaches the network
    // then. The injected test seam (options.fetch) is wrapped the same way; there is no unguarded path.
    const send = options.fetch ?? ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init));
    const guardedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      assertAiGenerationEnabled();
      // Stage S2.2D: allowed by the switch, so this send may reach the provider.
      const dispatch = dispatchContext.getStore();
      if (dispatch) dispatch.sends += 1;
      // Stage R7.1: a confirmed billing-exhaustion 429 is never retried by the SDK.
      return send(input, init).then(withoutSdkRetryForBillingExhaustion);
    }) as typeof fetch;

    this.client = new OpenAI({
      apiKey,
      timeout: OPENAI_REQUEST_TIMEOUT_MS,
      maxRetries: OPENAI_MAX_SDK_RETRIES,
      fetch: guardedFetch,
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
    // Phase 8 Stage S1: refused before anything is built or sent while AI generation is disabled.
    assertAiGenerationEnabled();
    // Resolved before the request: a budget refusal here means nothing was sent (Stage 2D.2).
    const requestOptions = this.requestOptions();
    // Stage S2.2D: this logical request's own send count (see dispatchContext).
    const dispatch: DispatchContext = { sends: 0 };
    const response = (await dispatchContext.run(dispatch, () => this.client.responses.create({
      model: this.model,
      ...promptFields,
      text: {
        format: {
          type: "json_schema",
          name: textFormat.name,
          // Without keywords Structured Outputs does not support; responses are still fully validated.
          schema: toOutboundJsonSchema(textFormat.schema),
          strict: true,
        },
      },
      // Stage 2C: the format's approved output limit, after the prompt fields (not overridable).
      max_output_tokens: maxOutputTokens,
      // GPT-6 Luna only: explicit reasoning effort "none" (see GPT_6_LUNA_MODEL). Other models: unchanged.
      ...(this.model === GPT_6_LUNA_MODEL ? { reasoning: { effort: "none" as const } } : {}),
      // Stage 2A: never ask OpenAI to keep the response (policy text in, generated content out) for
      // later retrieval. A literal on the one shared request body, written after the prompt fields
      // so nothing can override it, and requestOptions() only supplies timeout, maxRetries and signal.
      store: false,
    }, requestOptions)).catch((error: unknown) => {
      // Phase 8 Stage S1: the guarded fetch refused a send (the SDK reports that as a connection
      // error, possibly after retrying, every retry refused too).
      if (isAiGenerationDisabledError(error)) {
        // Nothing was sent in this logical request: not marked as sent.
        if (dispatch.sends === 0) throw new AiGenerationDisabledError();
        // Stage S2.2D (R6): an earlier send of this request may have reached the provider before the
        // switch refused the SDK's retry. Kept as a request sent without reported usage (no tokens
        // are invented), so the attempt can never look completely reported.
        const refusedAfterSend = new AiGenerationDisabledError();
        markRequestSentWithoutUsage(refusedAfterSend, this.model);
        throw refusedAfterSend;
      }
      // Stage 2D.2: the request was sent (or may have been) but returned no usage: record that, so
      // the attempt can never look completely reported. Nothing about the amount billed is known.
      markRequestSentWithoutUsage(error, this.model);
      throw error;
    })) as ResponseLike;

    const usage = usageFromResponse(response);
    // Invalid-JSON investigation (2026-12-11): every unusable response carries its structural
    // diagnostics (counts, codes and booleans; never text). `parseError` only for invalid JSON.
    const unusable = (code: AiProviderOutputFailureCode, cause?: unknown, parseError?: unknown, diagnostics = buildProviderOutputDiagnostics(response, parseError)) =>
      new AiProviderOutputError(
        OUTPUT_FAILURE_MESSAGES[code],
        usage,
        cause === undefined ? undefined : { cause },
        code,
        diagnostics,
      );

    // An incomplete response (e.g. the output limit was reached) is never parsed, even if its
    // partial text happens to be valid JSON. Checked before any message is selected.
    if (response.status === "incomplete") {
      throw unusable(incompleteReasonCode(response.incomplete_details?.reason));
    }
    // PROMPT_VERSION 1.8 correction: with phase-labelled messages, only the final answer is parsed.
    const selection = selectResponseOutputText(response);
    if (selection.kind === "rejected") {
      throw unusable(selection.code);
    }
    const outputText = selection.text;
    if (!outputText) {
      throw unusable("empty_output");
    }
    let parsed: unknown;
    try {
      parsed = safeJsonParse<unknown>(outputText);
    } catch (error) {
      if (selection.kind === "unlabelled") throw unusable("invalid_json", error, error);
      // The whole response's structure, plus the parse failure located within the final answer's own
      // parts (the text that was parsed), so its position and part boundaries stay accurate.
      const answerParse = buildProviderOutputDiagnostics({ status: response.status, output: [selection.message], output_text: outputText }, error).jsonParse;
      throw unusable("invalid_json", error, error, { ...buildProviderOutputDiagnostics(response), ...(answerParse ? { jsonParse: answerParse } : {}) });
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
    const outputDiagnostics = outputDiagnosticsFromError(error);
    const failureKind = classifyProviderError(error);
    // Which failure it was, from a fixed vocabulary only (never the message). Never throws. Not for a
    // content failure: that already carries its own failureCode and outputDiagnostics.
    const failureDiagnostics = failureKind === "content" ? undefined : buildProviderFailureDiagnostics(error, failureKind);
    return {
      success: false,
      data,
      errors: [error instanceof Error ? error.message : fallbackMessage],
      failureKind,
      ...(failureCode ? { failureCode } : {}),
      ...(outputDiagnostics ? { outputDiagnostics } : {}),
      ...(failureDiagnostics ? { failureDiagnostics } : {}),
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
          learningObjectives: parsed.learningObjectives,
          hazards: parsed.riskAreas,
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
    // A local step: the objectives were generated (and paid for) by analyzePolicy.
    return learningObjectivesFromAnalysis(analysis);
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
          workplaceExamples: lesson.workplaceExamples,
          keyTakeaways: lesson.keyTakeaways,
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
          consequences: scenario.consequences,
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
      // CP6 remediation: the grounding result is what this request produces, so the worker's pending
      // placeholder (grounded: false, confidence 0, preliminary issues) is never shown to the model.
      // Every content field is still validated as before; the unknown `grounding` key is stripped.
      const contentUnderCheck = aiGeneratedPayloadSchema.omit({ grounding: true }).parse(generatedPayload);
      // PROMPT_VERSION 1.6: the trusted document id (the worker's pinned policy_document_id, as for the
      // five list prompts) is supplied so the model does not invent one. The worker still replaces
      // every reference's id with the trusted id after the gate; a model-supplied id is never kept.
      const { payload, usage } = await this.requestJson(
        buildGroundingPrompt(document.name, text, JSON.stringify(contentUnderCheck), document.id),
        PROVIDER_OUTPUT_FORMATS.grounding,
      );
      const parsed = groundingProviderOutputSchema.parse(payload);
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
