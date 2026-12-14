import { PROMPT_VERSION } from "@/services/ai/ai-schemas";
import { buildItemCountRule, buildSourceReferenceGuidance } from "@/services/ai/prompts/source-reference.guidance";
import { buildSeparatedPrompt, policyBlocks, type PromptBuildOptions, type ProviderPrompt } from "@/services/ai/prompts/untrusted-input";
import { FLASHCARD_FIDELITY_RULES, SOURCE_FIDELITY_RULES } from "@/services/ai/prompts/source-fidelity.guidance";

export function buildFlashcardPrompt(policyTitle: string, extractedText: string, documentId = "policy-document", options: PromptBuildOptions = {}): ProviderPrompt {
  return buildSeparatedPrompt((securityRules) => `PROMPT_VERSION=${PROMPT_VERSION}
${securityRules}

Generate concise policy flashcards, using ONLY the supplied policy text.

Return a JSON object with exactly one key, "flashcards", whose value is an array of flashcard objects:
{ "flashcards": [ { id, front, back, category, difficulty, sourceReference, status } ] }

Field rules:
${buildItemCountRule("flashcards")}
- front is a short question or prompt; back is the concise answer in your own words.
- difficulty is "Easy", "Medium" or "Hard".
- sourceReference is a single source reference object for the passage the card is based on.
- status must be "AI_GENERATED".

${FLASHCARD_FIDELITY_RULES.join("\n")}

${SOURCE_FIDELITY_RULES.join("\n")}

${buildSourceReferenceGuidance(documentId)}`, policyBlocks(policyTitle, extractedText), options);
}
