import type { GeneratedContentPackage } from "@/types/ai-content";

/**
 * Phase 8 Stage 2C: the approved number of items each list generation must return, inclusive.
 * The single source for the trusted prompt instructions, the per-call validation of each provider
 * response (ai-schemas.ts, PROVIDER_OUTPUT_FORMATS) and validateGeneratedContent below. Output
 * outside a range is rejected: it is never truncated to fit or padded up to the minimum.
 */
export const GENERATED_ITEM_COUNT_RANGES = {
  lessons: { min: 4, max: 6 },
  quizQuestions: { min: 8, max: 10 },
  scenarios: { min: 3, max: 5 },
  flashcards: { min: 10, max: 15 },
  keyRules: { min: 8, max: 15 },
} as const;

export type BoundedContentType = keyof typeof GENERATED_ITEM_COUNT_RANGES;

export const MINIMUM_CONTENT_COUNTS = {
  lessons: GENERATED_ITEM_COUNT_RANGES.lessons.min,
  quizQuestions: GENERATED_ITEM_COUNT_RANGES.quizQuestions.min,
  scenarios: GENERATED_ITEM_COUNT_RANGES.scenarios.min,
  flashcards: GENERATED_ITEM_COUNT_RANGES.flashcards.min,
  keyRules: GENERATED_ITEM_COUNT_RANGES.keyRules.min,
  objectives: 1,
} as const;

const ITEM_COUNT_LABELS: Record<BoundedContentType, string> = {
  lessons: "lessons",
  quizQuestions: "quiz questions",
  scenarios: "scenarios",
  flashcards: "flashcards",
  keyRules: "key rules",
};

/** A fixed, content-free error when `items` is missing or outside its approved range; otherwise null. */
export function itemCountError(type: BoundedContentType, items: unknown): string | null {
  const { min, max } = GENERATED_ITEM_COUNT_RANGES[type];
  const label = ITEM_COUNT_LABELS[type];
  if (!Array.isArray(items)) return `Generated ${label} are missing.`;
  if (items.length < min || items.length > max) {
    return `Between ${min} and ${max} ${label} are required (received ${items.length}).`;
  }
  return null;
}

// Confidence threshold matches the grounding check in ai-job.service.ts.
export const GROUNDING_CONFIDENCE_THRESHOLD = 0.70;

export function normalizeForExcerptCheck(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Fewest words a source excerpt must have to count as evidence (single words and short phrases do not). */
export const MIN_SOURCE_EXCERPT_WORDS = 8;

/**
 * The marker the removed source-clipping step inserted. It is never evidence, even if a document
 * happens to contain the same text.
 */
export const LEGACY_OMISSION_MARKER = "[... content omitted for length ...]";

/** Fewest significant words a key rule must share with its excerpt (or all of them, if it has fewer). */
export const MIN_RULE_EXCERPT_SHARED_WORDS = 2;

// Function words and modal verbs that carry no topic: a shared "the" or "must" proves nothing.
// Negations ("not", "never", "no") are deliberately kept significant.
const RELEVANCE_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for", "by", "with", "from", "into", "onto",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did",
  "must", "shall", "should", "will", "would", "may", "might", "can", "could",
  "all", "any", "every", "each", "your", "you", "our", "we", "they", "their", "them", "it", "its",
  "this", "that", "these", "those", "as", "if", "so", "than", "then", "there", "here", "who", "whom", "which", "what",
  "when", "where", "while", "only", "also", "such", "has", "have", "had", "per",
]);

/**
 * Significant words of a text, lightly stemmed so that "exits"/"exit", "reported"/"report" and
 * "doors"/"door" compare equal. Words shorter than three characters and stopwords are ignored.
 */
export function significantWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 && raw !== "no") continue;
    if (RELEVANCE_STOPWORDS.has(raw)) continue;
    let word = raw;
    if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
    else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
    else if (word.length > 4 && word.endsWith("es")) word = word.slice(0, -2);
    else if (word.length > 3 && word.endsWith("s")) word = word.slice(0, -1);
    words.add(word);
  }
  return words;
}

/** True when the excerpt shares enough significant words with the rule to plausibly state it. */
export function ruleSharesWordsWithExcerpt(rule: string, excerpt: string): boolean {
  const ruleWords = significantWords(rule);
  if (ruleWords.size === 0) return false;
  const excerptWords = significantWords(excerpt);
  let shared = 0;
  for (const word of ruleWords) if (excerptWords.has(word)) shared += 1;
  return shared >= Math.min(MIN_RULE_EXCERPT_SHARED_WORDS, ruleWords.size);
}

/**
 * A deterministic relevance check for key rules: a short rule may be worded freely, but its excerpt
 * must share at least MIN_RULE_EXCERPT_SHARED_WORDS significant words with it. This catches a real
 * but unrelated passage cited as evidence; it does not judge meaning (grounding still does that).
 * Run after validateSourceExcerpts, which proves the excerpt is a genuine passage.
 */
export function validateKeyRuleEvidenceRelevance(items: { label: string; rule: string; excerpt: string | undefined }[]): string[] {
  return findKeyRuleRelevanceFailures(items).map((index) => `${items[index].label} source excerpt does not support the rule.`);
}

/**
 * CP6 diagnostics: the same relevance rule as validateKeyRuleEvidenceRelevance, returning the indices
 * of the failing items (in input order) instead of messages. The rule itself is unchanged.
 */
export function findKeyRuleRelevanceFailures(items: readonly { rule: string; excerpt: string | undefined }[]): number[] {
  const failures: number[] = [];
  items.forEach((item, index) => {
    if (!item.excerpt || !ruleSharesWordsWithExcerpt(item.rule, item.excerpt)) failures.push(index);
  });
  return failures;
}

/** Words in an excerpt: whitespace-separated tokens that contain at least one letter or digit. */
export function countExcerptWords(text: string): number {
  return normalizeForExcerptCheck(text)
    .split(" ")
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

/**
 * Checks every excerpt against the complete original source text (policy_documents.extracted_text).
 * An excerpt is evidence only if it is a real passage of at least MIN_SOURCE_EXCERPT_WORDS words
 * and is not the legacy omission marker. Comparison ignores case and collapses whitespace only;
 * punctuation and word order must match. Excerpts are read, never modified. Error messages name the
 * item, never the excerpt or source text.
 */
export function validateSourceExcerpts(
  items: { label: string; excerpt: string | undefined }[],
  sourceText: string
): string[] {
  return sourceExcerptMessages(items, findSourceExcerptFailures(items, sourceText));
}

/** CP6 diagnostics: the four item outcomes of the excerpt rule, as stable codes. */
export type SourceExcerptFailureReason = "excerpt_empty" | "excerpt_omission_marker" | "excerpt_too_short" | "excerpt_not_found";
export type SourceExcerptCheckResult = {
  /** The source text was missing or blank: no item was checked. */
  sourceUnavailable: boolean;
  /** Failing items in input order, each with exactly one reason (the first rule it breaks). */
  failures: Array<{ index: number; reason: SourceExcerptFailureReason }>;
};

/**
 * CP6 diagnostics: the same excerpt rule as validateSourceExcerpts (same order of tests, same
 * normalisation, same minimum length), returning item indices and reason codes instead of messages.
 */
export function findSourceExcerptFailures(items: readonly { excerpt: string | undefined }[], sourceText: string): SourceExcerptCheckResult {
  if (!sourceText || sourceText.trim().length === 0) return { sourceUnavailable: true, failures: [] };
  const normalizedSource = normalizeForExcerptCheck(sourceText);
  const normalizedMarker = normalizeForExcerptCheck(LEGACY_OMISSION_MARKER);
  const failures: SourceExcerptCheckResult["failures"] = [];
  items.forEach((item, index) => {
    if (!item.excerpt || item.excerpt.trim().length === 0) {
      failures.push({ index, reason: "excerpt_empty" });
      return;
    }
    const normalizedExcerpt = normalizeForExcerptCheck(item.excerpt);
    if (normalizedExcerpt.includes(normalizedMarker)) {
      failures.push({ index, reason: "excerpt_omission_marker" });
    } else if (countExcerptWords(item.excerpt) < MIN_SOURCE_EXCERPT_WORDS) {
      failures.push({ index, reason: "excerpt_too_short" });
    } else if (!normalizedSource.includes(normalizedExcerpt)) {
      failures.push({ index, reason: "excerpt_not_found" });
    }
  });
  return { sourceUnavailable: false, failures };
}

/** The established messages for a structured excerpt result (validateSourceExcerpts' output, unchanged). */
export function sourceExcerptMessages(items: readonly { label: string }[], result: SourceExcerptCheckResult): string[] {
  if (result.sourceUnavailable) return ["Source text is unavailable for excerpt verification."];
  return result.failures.map(({ index, reason }) => {
    const label = items[index].label;
    switch (reason) {
      case "excerpt_empty": return `${label} has an empty source excerpt.`;
      case "excerpt_omission_marker": return `${label} source excerpt cites an omission marker, not policy text.`;
      case "excerpt_too_short": return `${label} source excerpt is shorter than ${MIN_SOURCE_EXCERPT_WORDS} words.`;
      case "excerpt_not_found": return `${label} source excerpt not found in source document.`;
    }
  });
}

export function validateGeneratedContent(content: GeneratedContentPackage): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!content.summary.summary.trim()) {
    errors.push("Policy summary is empty.");
  }

  if (content.objectives.length < MINIMUM_CONTENT_COUNTS.objectives) {
    errors.push("Missing learning objectives.");
  }

  // Stage 2C: each list must be within its approved range (checked before any per-item rule, and
  // a missing list stops validation here rather than failing on a property access).
  const countErrors = (Object.keys(GENERATED_ITEM_COUNT_RANGES) as BoundedContentType[])
    .map((type) => itemCountError(type, content[type]))
    .filter((error): error is string => error !== null);
  errors.push(...countErrors);
  if ((Object.keys(GENERATED_ITEM_COUNT_RANGES) as BoundedContentType[]).some((type) => !Array.isArray(content[type]))) {
    return { valid: false, errors };
  }

  content.lessons.forEach((lesson, index) => {
    if (!lesson.title.trim()) {
      errors.push(`Lesson ${index + 1} is missing a title.`);
    }
    if (!lesson.description.trim()) {
      errors.push(`Lesson ${index + 1} is missing a description.`);
    }
    if (lesson.estimatedMinutes <= 0) {
      errors.push(`Lesson ${index + 1} has invalid estimated minutes.`);
    }
    if (lesson.estimatedMinutes < 5 || lesson.estimatedMinutes > 15) {
      errors.push(`Lesson ${index + 1} estimated minutes should be between 5 and 15.`);
    }
    if (!lesson.sourceDocumentId || !lesson.sourceSection?.trim() || !lesson.sourceExcerpt?.trim()) {
      errors.push(`Lesson ${index + 1} is missing source traceability.`);
    }
  });

  const duplicateLessonTitles = new Set<string>();
  content.lessons.forEach((lesson, index) => {
    const key = lesson.title.trim().toLowerCase();
    if (duplicateLessonTitles.has(key)) {
      errors.push(`Duplicate lesson title detected at lesson ${index + 1}: ${lesson.title}`);
    }
    duplicateLessonTitles.add(key);
  });

  const quizIds = new Set<string>();
  content.quizQuestions.forEach((question, index) => {
    if (!question.question.trim()) {
      errors.push(`Quiz question ${index + 1} is missing the question text.`);
    }
    if (question.options.length < 2) {
      errors.push(`Quiz question ${index + 1} needs at least two options.`);
    }
    if (!question.correctAnswer.trim()) {
      errors.push(`Quiz question ${index + 1} is missing a correct answer.`);
    }
    if (!question.explanation.trim()) {
      errors.push(`Quiz question ${index + 1} is missing an explanation.`);
    }
    if (!question.options.includes(question.correctAnswer)) {
      errors.push(`Quiz question ${index + 1} correct answer must be one of the options.`);
    }
    if (quizIds.has(question.question)) {
      errors.push(`Duplicate quiz question detected: ${question.question}`);
    }
    quizIds.add(question.question);
    if (question.xpReward <= 0) {
      errors.push(`Quiz question ${index + 1} has invalid XP reward.`);
    }
    if (!question.sourceDocumentId || !question.sourceSection?.trim() || !question.sourceExcerpt?.trim()) {
      errors.push(`Quiz question ${index + 1} is missing source traceability.`);
    }
  });

  content.scenarios.forEach((scenario, index) => {
    if (!scenario.title.trim()) {
      errors.push(`Scenario ${index + 1} is missing a title.`);
    }
    if (!scenario.situation.trim()) {
      errors.push(`Scenario ${index + 1} is missing a situation description.`);
    }
    if (!scenario.correctResponse.trim()) {
      errors.push(`Scenario ${index + 1} is missing a correct response.`);
    }
    if (!scenario.options.includes(scenario.correctResponse)) {
      errors.push(`Scenario ${index + 1} correct response must be one of the options.`);
    }
    if (!scenario.explanation.trim()) {
      errors.push(`Scenario ${index + 1} is missing an explanation.`);
    }
    if (scenario.xpReward <= 0) {
      errors.push(`Scenario ${index + 1} has invalid XP reward.`);
    }
    if (!scenario.sourceDocumentId || !scenario.sourceSection?.trim() || !scenario.sourceExcerpt?.trim()) {
      errors.push(`Scenario ${index + 1} is missing source traceability.`);
    }
  });

  const flashcardSet = new Set<string>();
  content.flashcards.forEach((flashcard, index) => {
    if (!flashcard.front.trim()) {
      errors.push(`Flashcard ${index + 1} is missing front text.`);
    }
    if (!flashcard.back.trim()) {
      errors.push(`Flashcard ${index + 1} is missing back text.`);
    }
    if (!flashcard.sourceDocumentId || !flashcard.sourceSection?.trim() || !flashcard.sourceExcerpt?.trim()) {
      errors.push(`Flashcard ${index + 1} is missing source traceability.`);
    }
    const cardKey = `${flashcard.front.trim().toLowerCase()}::${flashcard.back.trim().toLowerCase()}`;
    if (flashcardSet.has(cardKey)) {
      errors.push(`Duplicate flashcard detected at item ${index + 1}.`);
    }
    flashcardSet.add(cardKey);
  });

  content.keyRules.forEach((rule, index) => {
    if (!rule.rule.trim()) {
      errors.push(`Key rule ${index + 1} is missing rule text.`);
    }
    if (!rule.sourceDocumentId || !rule.sourceSection?.trim() || !rule.sourceExcerpt?.trim()) {
      errors.push(`Key rule ${index + 1} is missing source traceability.`);
    }
  });

  return { valid: errors.length === 0, errors };
}
