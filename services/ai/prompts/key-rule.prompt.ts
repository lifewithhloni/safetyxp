import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { MIN_SOURCE_EXCERPT_WORDS } from "@/services/ai/content-validation.service";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { KEY_RULE_FIDELITY_EXAMPLES, KEY_RULE_SELECTION_RULES, SOURCE_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";

/**
 * PROMPT_VERSION 1.8: imperative wording only for mandatory instructions; the source-fidelity rules,
 * rule selection (the policy's own list first, no merged conflicts, fewer faithful rules) and generic
 * meaning-preservation examples. The item-count range and every validation rule are unchanged.
 */
export const KEY_RULE_WORDING_RULE =
  "- rule is a concise, meaningful instruction written in your own words (one sentence). Use imperative wording only when the policy states a mandatory instruction; when the policy says \"should\" or \"may\", keep that wording (for example \"You should …\" or \"You may …\").";

/**
 * PROMPT_VERSION 1.10: how to cite a short rule. A live run failed because one key rule cited a sentence
 * shorter than the eight-word minimum (the policy's own key rules summary is mostly such sentences, and
 * the selection rules send the model to that summary first). These rules state what the worker already
 * enforces (at least MIN_SOURCE_EXCERPT_WORDS words, counted as countExcerptWords counts them, verbatim in
 * the policy text); they relax nothing. Key-rule prompt only: the shared source reference guidance and the
 * other prompts are unchanged.
 */
export const KEY_RULE_CITATION_RULES = Object.freeze([
  "Key rule citations (sourceReference.sourceExcerpt):",
  `- Every sourceExcerpt must contain at least ${MIN_SOURCE_EXCERPT_WORDS} words. Only words count: punctuation marks and standalone dashes are not words, so a passage shorter than ${MIN_SOURCE_EXCERPT_WORDS} words is still too short however it is punctuated.`,
  "- Prefer a longer continuous passage from the body text of the policy that states the same rule, so that the excerpt also carries the rule's conditions, qualifications and exceptions.",
  `- If the sentence that states the rule (for example a sentence in the policy's own key rules summary) is shorter than ${MIN_SOURCE_EXCERPT_WORDS} words, copy it together with the sentence immediately before or after it, provided the two follow each other directly in the policy text as one continuous passage and together contain at least ${MIN_SOURCE_EXCERPT_WORDS} words.`,
  "- Adjacent sentences copied as one continuous passage are allowed: that is not joining separate passages. Never join sentences or passages that are not next to each other in the policy text.",
  "- Never paraphrase, rewrite, shorten or invent a source quotation. Copy the policy's original wording exactly, keeping its conditions and exceptions.",
  "- The excerpt must still contain the words that state the rule: it is the evidence for the rule, not unrelated text added to reach the minimum length.",
]);

/**
 * PROMPT_VERSION 1.11: exact copying of key rule citations. The v1.10 live run failed because one
 * 38-word key rule citation was not found verbatim. The citation text is not stored, so the cause is not
 * confirmed; the likely causes are in that policy's text: a page header that interrupts a sentence, and
 * curly quotation marks and en/em dashes inside rule sentences. The grounding prompt has stated these two
 * rules since 1.9 (GROUNDING_CITATION_RULES); the key-rule prompt did not.
 * They state what the worker's exact-quote check already enforces and relax nothing. Key-rule prompt only:
 * the shared source reference guidance and the other prompts are unchanged.
 */
export const KEY_RULE_EXACT_COPY_RULES = Object.freeze([
  "- Copy every character of the passage exactly as it appears in the policy text: the same punctuation, quotation marks and dash characters. Do not change curly quotation marks to straight ones or straight to curly, and do not change one dash character into another (for example an en dash or em dash into a hyphen).",
  `- Never cite across a page header or footer (a line such as a repeated document title, page number or notice that interrupts the policy text). Do not remove a header or footer from the middle of an excerpt: cite a continuous passage before or after it instead, provided that passage has at least ${MIN_SOURCE_EXCERPT_WORDS} words on its own.`,
]);

export function buildKeyRulePrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Identify the key rules employees must follow, using ONLY the supplied policy text.
Only include rules the policy actually states. If the policy text does not support a rule, leave it out.

Return a JSON object with exactly one key, "keyRules", whose value is an array of key rule objects:
{ "keyRules": [ { id, rule, category, sourceReference, status } ] }

Field rules:
${buildItemCountRule("keyRules")}
${KEY_RULE_WORDING_RULE}
- rule and sourceReference.sourceExcerpt are different fields: rule is your wording, sourceExcerpt is the policy's own words that the rule is based on.
- category is a short label for the rule's topic, e.g. "Evacuation" or "Hot Work".
- sourceReference is a single source reference object for the policy passage that states the rule; its sourceSection must be the section that contains that passage.
- status must be "AI_GENERATED".

${SOURCE_FIDELITY_RULES.join("\n")}

${KEY_RULE_SELECTION_RULES.join("\n")}

${KEY_RULE_FIDELITY_EXAMPLES.join("\n")}

${buildSourceReferenceGuidance(documentId)}

${KEY_RULE_CITATION_RULES.join("\n")}
${KEY_RULE_EXACT_COPY_RULES.join("\n")}`, policyBlocks(policyTitle, extractedText), options);
}
