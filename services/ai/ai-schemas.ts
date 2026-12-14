import { z } from "zod";
import { GENERATED_ITEM_COUNT_RANGES, type BoundedContentType } from "@/services/ai/content-validation.service";

// 1.1: list prompts return a keyed JSON object (strict JSON Schema output) and
// separate verbatim source excerpts from generated explanations.
// 1.3: trusted instructions are sent separately from the untrusted policy title, policy text and
// (for grounding) generated content, which are delimited input blocks (Phase 8 Stage 2B).
// 1.4: lessons also return workplace examples and key takeaways, scenarios a consequence per option,
// and the analysis fields for learning objectives and hazards are described (Phase 8 Task 2).
// 1.5: the grounding prompt defines grounded, illustrative content, issue severities and confidence
// (confidence in the assessment, independent of the verdict), and its input no longer contains the
// pending grounding placeholder (CP6 remediation). The other seven prompts change only in this number.
// 1.6: the grounding result lists its issues and references before the verdict and confidence, a
// false verdict must be explained by an error-severity issue, one standard ("supported by, or
// consistent with") applies, the trusted document id is supplied, and every issue carries an
// allowlisted category. The other seven prompts change only in this number.
// 1.7: every grounding issue also carries a structured location (package section, server item id and
// content field, codes only) so a rejection can be traced to an item. The verdict, severity and
// confidence rules are unchanged. The other seven prompts change only in this number.
// 1.8: source fidelity. The key-rule, analysis and summary prompts keep the policy's conditions,
// exceptions and must/should/may wording and add no absolutes, deadlines, frequencies, roles,
// consequences or procedures (key rules: the policy's own list first, no merged conflicts, fewer
// faithful rules; analysis: conflicts go to ambiguities). The grounding definitions name these
// overstatements as unsupported-claim errors and limit illustrative_content to illustrative material.
// The lesson, quiz and flashcard prompts also receive the source fidelity rules (lesson workplace
// examples stay allowed as clearly illustrative). No schema, count range, validation rule, threshold
// or decision rule changes. The scenario prompt changes only in this number.
// 1.9: grounding citation instructions. The grounding prompt states its own sourceExcerpt rules: one
// continuous passage copied character for character from the POLICY_DOCUMENT block (same punctuation,
// quotation marks and dash characters), no paraphrase, ellipsis, omission marker or joined passages,
// nothing copied from GENERATED_CONTENT_JSON, and never a passage that runs across a page header or
// footer. Its former topical example sentence, which is not in any supplied policy, is replaced by a
// labelled neutral example. Acceptance is unchanged: the worker still accepts only an exact quote. No
// schema, threshold or decision rule changes. The other seven prompts change only in this number.
// 1.10: key-rule citation instructions. The key-rule prompt states how to cite a short rule (for
// example one from the policy's own key rules summary): prefer the longer body-text passage that keeps
// the conditions, otherwise copy the short sentence together with the sentence directly before or after
// it as one continuous passage; never join non-adjacent passages; punctuation and standalone dashes are
// not words. The eight-word minimum and the exact-quote check are unchanged. No schema, threshold or
// decision rule changes. The other seven prompts change only in this number.
// 1.11: key-rule exact copying. The key-rule prompt also states the two citation rules the grounding
// prompt has had since 1.9: keep punctuation, quotation marks and dash characters exactly as in the policy
// text, and never cite across (or remove) a page header or footer. Acceptance is unchanged: the worker
// still accepts only an exact quote of at least eight words. No schema, threshold or decision rule
// changes. The other seven prompts change only in this number.
export const PROMPT_VERSION = "1.11";

export const sourceReferenceSchema = z.object({
  sourceDocumentId: z.string().min(1),
  sourceSection: z.string().min(1),
  sourcePage: z.number().int().nonnegative().nullable().optional(),
  sourceExcerpt: z.string().min(1),
  sourceReference: z.string().min(1),
});

export const policyAnalysisSchema = z.object({
  title: z.string().min(1),
  summary: z.string().min(1),
  topics: z.array(z.string().min(1)).min(1),
  learningObjectives: z.array(z.string().min(1)).min(1),
  keyRules: z.array(z.string().min(1)).min(1),
  riskAreas: z.array(z.string().min(1)).default([]),
  importantWarnings: z.array(z.string().min(1)).default([]),
  sections: z.array(z.string().min(1)).default([]),
  ambiguities: z.array(z.string().min(1)).default([]),
});

export const summarySchema = z.object({
  shortSummary: z.string().min(1),
  keyTakeaways: z.array(z.string().min(1)).min(1),
  importantWarnings: z.array(z.string().min(1)).default([]),
});

export const lessonSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  content: z.string().min(1),
  estimatedMinutes: z.number().int().min(5).max(15),
  learningObjectives: z.array(z.string().min(1)).min(1),
  order: z.number().int().min(1),
  sourceReferences: z.array(sourceReferenceSchema).min(1),
  status: z.enum(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "NEEDS_REVIEW"]),
  // Optional here so packages stored before prompt version 1.4 stay readable. The provider must return
  // both (generatedLessonSchema) and a new package is refused without them (generated-package-rules.ts).
  workplaceExamples: z.array(z.string().min(1)).optional(),
  keyTakeaways: z.array(z.string().min(1)).optional(),
});

export const quizQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  correctAnswer: z.string().min(1),
  explanation: z.string().min(1),
  difficulty: z.enum(["Easy", "Medium", "Hard"]),
  xpReward: z.number().int().min(1).max(100),
  sourceReference: sourceReferenceSchema,
  status: z.enum(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "NEEDS_REVIEW"]),
});

export const scenarioConsequenceSchema = z.object({
  option: z.string().min(1),
  consequence: z.string().min(1),
});

export const scenarioSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  situation: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  correctResponse: z.string().min(1),
  explanation: z.string().min(1),
  learningObjective: z.string().min(1),
  sourceReference: sourceReferenceSchema,
  xpReward: z.number().int().min(1).max(200),
  status: z.enum(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "NEEDS_REVIEW"]),
  // Optional for stored packages only, as in lessonSchema.
  consequences: z.array(scenarioConsequenceSchema).optional(),
});

export const flashcardSchema = z.object({
  id: z.string().min(1),
  front: z.string().min(1),
  back: z.string().min(1),
  category: z.string().min(1),
  difficulty: z.enum(["Easy", "Medium", "Hard"]),
  sourceReference: sourceReferenceSchema,
  status: z.enum(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "NEEDS_REVIEW"]),
});

export const keyRuleSchema = z.object({
  id: z.string().min(1),
  rule: z.string().min(1),
  category: z.string().min(1),
  sourceReference: sourceReferenceSchema,
  status: z.enum(["AI_GENERATED", "VALIDATING", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "NEEDS_REVIEW"]),
});

/**
 * PROMPT_VERSION 1.6: the allowlisted kinds of grounding issue. Diagnostics count issues by these codes
 * (grounding-diagnostics.ts); the message text is never stored with them.
 */
export const GROUNDING_ISSUE_CATEGORIES = Object.freeze([
  "contradiction",
  "unsupported_claim",
  "ambiguity",
  "illustrative_content",
  "unverifiable_metadata",
] as const);
export type GroundingIssueCategory = (typeof GROUNDING_ISSUE_CATEGORIES)[number];

/**
 * PROMPT_VERSION 1.7: the package sections a grounding issue can be located in (the generated package's
 * content sections, plus "package" for an issue about the package as a whole or no single section).
 */
export const GROUNDING_LOCATION_SECTIONS = Object.freeze([
  "analysis",
  "summary",
  "learningObjectives",
  "lessons",
  "quizQuestions",
  "scenarios",
  "flashcards",
  "keyRules",
  "package",
] as const);
export type GroundingLocationSection = (typeof GROUNDING_LOCATION_SECTIONS)[number];

/** The sections whose items carry a server-assigned id ("lesson-1", "quiz-2", ...; serverItemId). */
export const GROUNDING_ITEM_SECTIONS = Object.freeze(["lessons", "quizQuestions", "scenarios", "flashcards", "keyRules"] as const);
export type GroundingItemSection = (typeof GROUNDING_ITEM_SECTIONS)[number];

/**
 * PROMPT_VERSION 1.7: the content fields of each section, exactly as they appear in the generated
 * package the grounding model receives (aiGeneratedPayloadSchema without `grounding`). "other" is
 * always allowed: the issue concerns no single listed field.
 */
export const GROUNDING_SECTION_FIELDS = Object.freeze({
  analysis: ["title", "summary", "topics", "learningObjectives", "keyRules", "riskAreas", "importantWarnings", "sections", "ambiguities"],
  summary: ["shortSummary", "keyTakeaways", "importantWarnings"],
  learningObjectives: [],
  lessons: ["id", "title", "description", "content", "workplaceExamples", "keyTakeaways", "estimatedMinutes", "learningObjectives", "order", "sourceReferences", "status"],
  quizQuestions: ["id", "question", "options", "correctAnswer", "explanation", "difficulty", "xpReward", "sourceReference", "status"],
  scenarios: ["id", "title", "situation", "options", "correctResponse", "explanation", "consequences", "learningObjective", "sourceReference", "xpReward", "status"],
  flashcards: ["id", "front", "back", "category", "difficulty", "sourceReference", "status"],
  keyRules: ["id", "rule", "category", "sourceReference", "status"],
  package: [],
} as const satisfies Record<GroundingLocationSection, readonly GroundingLocationField[]>);

/** Every allowlisted location field: exactly the union of the section fields above, plus "other" (tested). */
export const GROUNDING_LOCATION_FIELDS = Object.freeze([
  "title", "summary", "topics", "learningObjectives", "keyRules", "riskAreas", "importantWarnings", "sections", "ambiguities",
  "shortSummary", "keyTakeaways",
  "id", "description", "content", "workplaceExamples", "estimatedMinutes", "order", "sourceReferences", "status",
  "question", "options", "correctAnswer", "explanation", "difficulty", "xpReward", "sourceReference",
  "situation", "correctResponse", "consequences", "learningObjective",
  "front", "back", "category", "rule",
  "other",
] as const);
export type GroundingLocationField = (typeof GROUNDING_LOCATION_FIELDS)[number];

/**
 * PROMPT_VERSION 1.7: where a grounding issue is, as codes. `itemId` is what the model says; it is never
 * trusted or stored in diagnostics: the worker resolves it against the server's own item ids.
 * `field` is null only for a learning objective itself or the package as a whole.
 */
export const groundingIssueLocationSchema = z.object({
  section: z.enum(GROUNDING_LOCATION_SECTIONS),
  itemId: z.string().nullable(),
  field: z.enum(GROUNDING_LOCATION_FIELDS).nullable(),
});
export type GroundingIssueLocation = z.infer<typeof groundingIssueLocationSchema>;

export const groundingIssueSchema = z.object({
  message: z.string().min(1),
  severity: z.enum(["warning", "error"]),
  // Optional here so packages stored before 1.6 still parse; the provider output requires it
  // (groundingProviderOutputSchema).
  category: z.enum(GROUNDING_ISSUE_CATEGORIES).optional(),
  // PROMPT_VERSION 1.7: optional here so packages stored before 1.7 still parse; the provider output
  // requires it (groundingProviderOutputSchema).
  location: groundingIssueLocationSchema.optional(),
});

// PROMPT_VERSION 1.6: issues and references come first, so the model lists what it found before it
// states the verdict and its confidence (strict structured output follows this key order).
export const contentGroundingResultSchema = z.object({
  issues: z.array(groundingIssueSchema),
  sourceReferences: z.array(sourceReferenceSchema),
  grounded: z.boolean(),
  confidence: z.number().min(0).max(1),
});

/** What the grounding request must return: the result above with a required category and location per issue. */
export const groundingProviderOutputSchema = contentGroundingResultSchema.extend({
  issues: z.array(groundingIssueSchema.extend({ category: z.enum(GROUNDING_ISSUE_CATEGORIES), location: groundingIssueLocationSchema })),
});

export const aiGeneratedPayloadSchema = z.object({
  analysis: policyAnalysisSchema,
  summary: summarySchema,
  learningObjectives: z.array(z.string().min(1)).min(1),
  lessons: z.array(lessonSchema).min(1),
  quizQuestions: z.array(quizQuestionSchema).min(1),
  scenarios: z.array(scenarioSchema).min(1),
  flashcards: z.array(flashcardSchema).min(1),
  keyRules: z.array(keyRuleSchema).min(1),
  grounding: contentGroundingResultSchema,
});

// ---------------------------------------------------------------------------
// Provider output contract
//
// The exact response shapes requested from the model. Each one is sent as a
// strict JSON Schema (see providers/openai.provider.ts) and re-validated with
// Zod on receipt. Strict structured output requires an object at the root, so
// list generations are wrapped in a single keyed property, and every property
// must be required, so the `.default([])` fields are plain required arrays here.
// ---------------------------------------------------------------------------

export const policyAnalysisProviderOutputSchema = policyAnalysisSchema.extend({
  riskAreas: z.array(z.string().min(1)),
  importantWarnings: z.array(z.string().min(1)),
  sections: z.array(z.string().min(1)),
  ambiguities: z.array(z.string().min(1)),
});

export const summaryProviderOutputSchema = summarySchema.extend({
  importantWarnings: z.array(z.string().min(1)),
});

/** Phase 8 Task 2: what the model must return for a lesson and a scenario (strict mode: all required). */
export const generatedLessonSchema = lessonSchema.extend({
  workplaceExamples: z.array(z.string().min(1)).min(1),
  keyTakeaways: z.array(z.string().min(1)).min(1),
});
export const generatedScenarioSchema = scenarioSchema.extend({
  consequences: z.array(scenarioConsequenceSchema).min(1),
});

export const lessonListProviderOutputSchema = z.object({ lessons: z.array(generatedLessonSchema).min(1) });
export const quizListProviderOutputSchema = z.object({ quizQuestions: z.array(quizQuestionSchema).min(1) });
export const scenarioListProviderOutputSchema = z.object({ scenarios: z.array(generatedScenarioSchema).min(1) });
export const flashcardListProviderOutputSchema = z.object({ flashcards: z.array(flashcardSchema).min(1) });
export const keyRuleListProviderOutputSchema = z.object({ keyRules: z.array(keyRuleSchema).min(1) });

// Stage 2C: the approved item-count ranges, checked on receipt of each list response. The schemas
// above are still the ones sent to the API (unchanged); these add only the inclusive count range,
// so an out-of-range list fails that provider step instead of being truncated or padded.
const boundedList = <T extends z.ZodTypeAny>(item: T, type: BoundedContentType) =>
  z.array(item).min(GENERATED_ITEM_COUNT_RANGES[type].min).max(GENERATED_ITEM_COUNT_RANGES[type].max);

export const lessonListReceivedOutputSchema = z.object({ lessons: boundedList(generatedLessonSchema, "lessons") });
export const quizListReceivedOutputSchema = z.object({ quizQuestions: boundedList(quizQuestionSchema, "quizQuestions") });
export const scenarioListReceivedOutputSchema = z.object({ scenarios: boundedList(generatedScenarioSchema, "scenarios") });
export const flashcardListReceivedOutputSchema = z.object({ flashcards: boundedList(flashcardSchema, "flashcards") });
export const keyRuleListReceivedOutputSchema = z.object({ keyRules: boundedList(keyRuleSchema, "keyRules") });

export type PolicyAnalysisV2 = z.infer<typeof policyAnalysisSchema>;
export type AiGeneratedPayload = z.infer<typeof aiGeneratedPayloadSchema>;
export type ContentGroundingResult = z.infer<typeof contentGroundingResultSchema>;

export const riskInsightSchema = z.object({
  narrative: z.string().min(1),
  topRecommendation: z.string().min(1),
  urgencyReason: z.string().min(1),
  confidence: z.number().min(0).max(1),
});

export type RiskInsightValidated = z.infer<typeof riskInsightSchema>;
