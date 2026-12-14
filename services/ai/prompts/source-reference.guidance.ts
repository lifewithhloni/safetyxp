import {
  GENERATED_ITEM_COUNT_RANGES,
  LEGACY_OMISSION_MARKER,
  MIN_SOURCE_EXCERPT_WORDS,
  type BoundedContentType,
} from "@/services/ai/content-validation.service";

const ITEM_LABELS: Record<BoundedContentType, string> = {
  lessons: "lessons",
  quizQuestions: "quiz questions",
  scenarios: "scenarios",
  flashcards: "flashcards",
  keyRules: "key rules",
};

/**
 * Stage 2C: the approved item-count range for a list generation, as a trusted instruction. The
 * worker rejects output outside the range; it never truncates or pads it.
 */
export function buildItemCountRule(type: BoundedContentType) {
  const { min, max } = GENERATED_ITEM_COUNT_RANGES[type];
  const label = ITEM_LABELS[type];
  return `- Return between ${min} and ${max} ${label} (inclusive). Never return fewer than ${min} or more than ${max}, and never invent, pad or repeat items to reach the minimum: every item must still meet the source reference rules.`;
}

/**
 * The topical example sentence of the list-prompt example line. It is not text from any supplied policy.
 * Exported so the grounding citation diagnostics can recognise a citation that copied it; the grounding
 * prompt no longer shows it (PROMPT_VERSION 1.9).
 */
export const LIST_PROMPT_EXAMPLE_EXCERPT =
  "All employees must ensure that fire exits and emergency escape routes remain clear at all times.";

/**
 * Evidence rules for every `sourceExcerpt` a prompt asks for. They state what the worker enforces
 * (validateSourceExcerpts: verbatim in the complete policy text, at least MIN_SOURCE_EXCERPT_WORDS
 * words, never the omission marker; key rules must also share their key words with the excerpt), so
 * a short, legitimate instruction is kept and cited with its surrounding sentence instead of being
 * dropped or padded. Shared by the list-generation prompts and the grounding prompt.
 *
 * PROMPT_VERSION 1.9: `includeExamples: false` omits the two topical example lines. The grounding prompt
 * uses it and states its own labelled neutral example instead; the five list prompts keep the default,
 * so their text is unchanged.
 */
export function buildSourceExcerptRules({ includeExamples = true }: { includeExamples?: boolean } = {}) {
  const rules = [
    `- The generated text of an item (rule, question, answer, title, description) may be short and concise. Do not drop a legitimate safety instruction because it is short, and do not invent, expand or change its meaning.`,
    `- sourceExcerpt must contain at least ${MIN_SOURCE_EXCERPT_WORDS} words. When the instruction itself is shorter, copy the complete original sentence, or the surrounding passage, that contains it.`,
    "- Never add unrelated text to reach the minimum length. The excerpt must contain the words that state the item, so that it actually supports the item.",
    "- Never paraphrase, fabricate or complete an excerpt from memory: if it is not in the policy text, it is not evidence.",
    `- Never cite an omission marker such as "${LEGACY_OMISSION_MARKER}".`,
    `- If no verbatim passage of at least ${MIN_SOURCE_EXCERPT_WORDS} words in the policy text supports an item, leave that item out.`,
  ];
  if (!includeExamples) return rules;
  return [
    ...rules,
    `- Example (valid): item "Keep fire exits clear." with sourceExcerpt "${LIST_PROMPT_EXAMPLE_EXCERPT}"`,
    "- Example (invalid): the same item with an unrelated passage, e.g. one about employee attendance, or with a sentence that is not in the policy text.",
  ];
}

/**
 * Shared instructions for the `sourceReference` / `sourceReferences` objects in
 * list-generation prompts. The worker verifies every `sourceExcerpt` verbatim
 * against the stored policy text, so the excerpt must be copied, never written.
 *
 * Trusted text only (Stage 2B): the admin-entered policy title is not interpolated here; the model
 * reads it from the untrusted POLICY_TITLE block. `documentId` is the system-generated document id.
 */
export function buildSourceReferenceGuidance(documentId: string) {
  return [
    "Source reference rules:",
    `- sourceDocumentId must be "${documentId}".`,
    "- sourceSection is the heading or section label of the policy text the item is based on.",
    "- sourcePage is the page number if the policy text states it, otherwise null.",
    "- sourceExcerpt must be a single passage copied VERBATIM from the policy text in the POLICY_DOCUMENT block (same words, same order). Do not paraphrase, summarise, shorten with ellipses or combine passages.",
    "- sourceExcerpt is evidence only. Write explanations, descriptions and answers in their own fields, never in sourceExcerpt.",
    '- sourceReference is a short human-readable citation, e.g. "<policy title> - <sourceSection>", where <policy title> is the text of the POLICY_TITLE block.',
    ...buildSourceExcerptRules(),
  ].join("\n");
}
